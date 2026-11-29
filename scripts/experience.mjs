// scripts/experience.mjs — browser assertions for navigation, responsive UI,
// lightbox lifetime, stale search responses, and reduced-motion changes.
// Usage: node scripts/experience.mjs [base-url]
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

const base = process.argv[2] || 'http://127.0.0.1:4321';
const chrome = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].find((p) => existsSync(p));
if (!chrome) throw new Error('Chrome or Edge is required');

const port = 9400 + Math.floor(Math.random() * 400);
const child = spawn(chrome, [
  '--headless=new', '--disable-gpu', '--no-sandbox', '--hide-scrollbars',
  '--force-device-scale-factor=1', '--window-size=1440,900',
  `--remote-debugging-port=${port}`,
  `--user-data-dir=${path.resolve(`.shots/prof-experience-${process.pid}`)}`,
  'about:blank',
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];
const errors = [];
const check = (name, ok, details) => {
  results.push({ name, ok: Boolean(ok), ...(details === undefined ? {} : { details }) });
};

async function targetWs() {
  for (let i = 0; i < 80; i++) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`);
      const page = (await response.json()).find((target) => target.type === 'page');
      if (page) return page.webSocketDebuggerUrl;
    } catch {}
    await sleep(250);
  }
  throw new Error('No DevTools target');
}

const ws = new WebSocket(await targetWs());
let id = 0;
const pending = new Map();
const send = (method, params = {}) => new Promise((resolve) => {
  const mid = ++id;
  pending.set(mid, resolve);
  ws.send(JSON.stringify({ id: mid, method, params }));
});
ws.addEventListener('message', (event) => {
  const msg = JSON.parse(event.data);
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg.result);
    pending.delete(msg.id);
  }
  if (msg.method === 'Runtime.exceptionThrown') {
    errors.push(String(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text));
  }
});
await new Promise((resolve) => ws.addEventListener('open', resolve, { once: true }));
await send('Page.enable');
await send('Runtime.enable');

const evaluate = async (expression) => {
  const out = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (out.exceptionDetails) throw new Error(out.exceptionDetails.exception?.description || out.exceptionDetails.text);
  return out.result.value;
};
const viewport = (width, height = 900) => send('Emulation.setDeviceMetricsOverride', {
  width, height, deviceScaleFactor: 1, mobile: width < 700,
});
const navigate = async (href) => {
  await evaluate(`(() => {
    const a = document.createElement('a');
    a.href = ${JSON.stringify(href)};
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    return true;
  })()`);
  await sleep(800);
};

try {
  await viewport(1440);
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.__indexRequests = 0;
    const originalFetch = window.fetch;
    window.fetch = (...args) => {
      if (String(args[0]).includes('/search-index.json')) window.__indexRequests += 1;
      return originalFetch(...args);
    };
  ` });
  await send('Page.navigate', { url: `${base}/` });
  await sleep(3100);

  const hero = await evaluate(`(() => {
    const hero = document.querySelector('[data-hero]').getBoundingClientRect();
    const hint = document.querySelector('.hero__hint').getBoundingClientRect();
    return { heroBottom: hero.bottom, hintBottom: hint.bottom, viewport: innerHeight };
  })()`);
  check('desktop hero fits the first viewport', hero.heroBottom <= hero.viewport + 1 && hero.hintBottom <= hero.viewport + 1, hero);

  await navigate('/gallery/');
  const album = await evaluate(`(() => {
    const a = [...document.querySelectorAll('a[href]')].find((el) => {
      const href = el.getAttribute('href');
      return href?.startsWith('/gallery/') && href !== '/gallery/';
    });
    return a?.getAttribute('href') || null;
  })()`);
  check('gallery has an album link', Boolean(album), album);
  if (album) {
    await navigate(album);
    await evaluate(`document.querySelector('[data-photo]')?.click()`);
    check('lightbox opens on first album visit', await evaluate(`document.querySelector('[data-lb]')?.open === true`));
    await evaluate(`document.querySelector('[data-lb-close]')?.click()`);
    const next = await evaluate(`document.querySelector('.alb__next')?.getAttribute('href') || null`);
    if (next) await navigate(next);
    await evaluate(`document.querySelector('[data-photo]')?.click()`);
    check('lightbox rebinds between album routes', await evaluate(`document.querySelector('[data-lb]')?.open === true`));
    await evaluate(`document.querySelector('[data-lb-close]')?.click()`);
  }

  await navigate('/search/');
  await sleep(500);
  check('search page loads its index exactly once', await evaluate(`window.__indexRequests === 1`), await evaluate(`window.__indexRequests`));

  await navigate('/');
  await evaluate(`(() => {
    const original = window.fetch;
    window.fetch = (...args) => String(args[0]).includes('/search-index.json')
      ? new Promise((resolve, reject) => setTimeout(() => original(...args).then(resolve, reject), 450))
      : original(...args);
    const input = document.querySelector('[data-search-input]');
    input.value = 'linux';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.value = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(900);
  check('cleared homepage query cannot reopen stale results', await evaluate(`document.querySelector('[data-search-hits]')?.hidden === true`));

  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await sleep(250);
  const reduced = await evaluate(`(() => ({
    hiddenReveals: [...document.querySelectorAll('[data-reveal]')].filter((el) => getComputedStyle(el).opacity === '0').length,
    duration: getComputedStyle(document.documentElement).getPropertyValue('--dur-slow').trim(),
    parallax: document.querySelector('[data-pl="photo"]')?.style.getPropertyValue('--plx') || '0px',
  }))()`);
  check('reduced-motion reveals content and stops parallax', reduced.hiddenReveals === 0 && reduced.duration === '0ms' && Number.parseFloat(reduced.parallax) === 0, reduced);
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });

  await viewport(390, 844);
  await sleep(150);
  const menuOpen = await evaluate(`(() => {
    const button = document.querySelector('[data-menu-toggle]');
    const nav = document.querySelector('[data-menu-nav]');
    const closedInert = nav.inert;
    button.click();
    return { closedInert, expanded: button.getAttribute('aria-expanded'), openInert: nav.inert, label: button.getAttribute('aria-label') };
  })()`);
  check('mobile menu exposes and hides focus correctly', menuOpen.closedInert && menuOpen.expanded === 'true' && !menuOpen.openInert && menuOpen.label === '关闭导航', menuOpen);
  await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  check('Escape closes mobile menu and restores focus', await evaluate(`document.querySelector('[data-menu-nav]').inert && document.activeElement === document.querySelector('[data-menu-toggle]')`));

  await navigate('/categories/');
  const category = await evaluate(`(() => {
    const a = [...document.querySelectorAll('a[href]')].find((el) => {
      const href = el.getAttribute('href');
      return href?.startsWith('/categories/') && href !== '/categories/';
    });
    return a?.getAttribute('href') || null;
  })()`);
  if (category) {
    await navigate(category);
    for (const width of [280, 320, 390, 620, 860, 1180, 1440]) {
      await viewport(width, 900);
      await sleep(100);
      const overflow = await evaluate(`(() => {
        const grid = document.querySelector('.catpage__grid, .tagpage__grid');
        if (!grid) return { missing: true };
        const rect = grid.getBoundingClientRect();
        return { left: rect.left, right: rect.right, viewport: innerWidth };
      })()`);
      check(`category grid fits ${width}px`, overflow.right <= overflow.viewport + 1 && overflow.left >= -1, overflow);
    }
  }

  await navigate('/archive/');
  const post = await evaluate(`document.querySelector('a[href^="/20"]')?.getAttribute('href') || null`);
  if (post) {
    await navigate(post);
    await viewport(390, 844);
    const mobileClosed = await evaluate(`document.querySelector('[data-tocwrap]')?.open === false`);
    await viewport(1200, 900);
    await sleep(120);
    const desktopOpen = await evaluate(`document.querySelector('[data-tocwrap]')?.open === true`);
    await viewport(390, 844);
    await sleep(120);
    const mobileRemembered = await evaluate(`document.querySelector('[data-tocwrap]')?.open === false`);
    check('TOC survives mobile/desktop breakpoint changes', mobileClosed && desktopOpen && mobileRemembered, { mobileClosed, desktopOpen, mobileRemembered });
  }

  await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    Storage.prototype.getItem = function () { throw new DOMException('blocked', 'SecurityError'); };
    Storage.prototype.setItem = function () { throw new DOMException('blocked', 'SecurityError'); };
  ` });
  await send('Page.navigate', { url: `${base}/` });
  await sleep(700);
  check('storage denial never leaves the intro blocking the page', await evaluate(`document.querySelector('[data-intro]')?.classList.contains('is-off') && !document.body.classList.contains('is-locked')`));

  const unexpectedErrors = errors.filter((error) => !error.includes('SecurityError: blocked'));
  check('no unexpected browser exceptions', unexpectedErrors.length === 0, unexpectedErrors);
} catch (error) {
  errors.push(String(error.stack || error));
  check('browser script completed', false, String(error));
} finally {
  console.log(JSON.stringify({ results, errors }, null, 2));
  ws.close();
  child.kill();
}

if (results.some((result) => !result.ok)) process.exitCode = 1;
