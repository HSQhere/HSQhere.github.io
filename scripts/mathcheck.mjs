// scripts/mathcheck.mjs — static HTML checks plus optional browser geometry.
// Build first, then: node scripts/mathcheck.mjs [base-url]
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const base = process.argv[2];
const results = [];
const check = (name, ok, details) => {
  results.push({ name, ok: Boolean(ok), ...(details === undefined ? {} : { details }) });
};
const read = (route) => readFileSync(path.join('dist', route, 'index.html'), 'utf8');
const escapeHtml = (value) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const routes = {
  foc: '2026/07/02/有感FOC(SVPWM)',
  lqr: '2026/07/20/LQR的simulink仿真与在平衡车的应用实战',
  pid: '2026/06/04/PID控制详解：原理、调参、代码实现与常见问题',
  ppo: '2026/08/20/Proximal-Policy-Optimization-PPO-算法理解：从策略梯度开始',
  spwm: '2026/04/20/有感FOC启动(SPWM)',
  path: '2026/09/01/机器人路径规划的主流算法',
};
const html = Object.fromEntries(Object.entries(routes).map(([key, route]) => [key, read(route)]));

for (const [key, source] of Object.entries(html)) {
  check(`${key}: no KaTeX errors`, !source.includes('class="katex-error"'));
}
for (const key of ['foc', 'lqr', 'pid', 'ppo', 'spwm']) {
  const count = (html[key].match(/class="katex-display"/g) || []).length;
  check(`${key}: standalone formulas become display math`, count > 0, count);
}

const spwmCodeWithMath = [...html.spwm.matchAll(/<pre[\s\S]*?<\/pre>/g)]
  .filter((match) => match[0].includes('$'));
check('SPWM code fences no longer swallow formulas', spwmCodeWithMath.length === 0, spwmCodeWithMath.length);
check('FOC heading uses clean TOC text', html.foc.includes('第一步：输入值 (V_α, V_β) 是生成|V⃗_ref|'));
check('FOC heading has no downgraded TeX code', !/<h[1-6][^>]*>[\s\S]*?<code>[^<]*(?:V_\\alpha|\\vec\{V\})/.test(html.foc));

for (const key of ['pid', 'path']) {
  const source = readFileSync(path.join('src/content/posts', key === 'pid' ? 'PID控制详解：原理、调参、代码实现与常见问题' : '机器人路径规划的主流算法', 'index.md'), 'utf8');
  const formulas = [...source.matchAll(/\\\((.+?)\\\)/gs)].map((match) => match[1]);
  const missing = formulas.filter((formula) => !html[key].includes(`<annotation encoding="application/x-tex">${escapeHtml(formula)}</annotation>`));
  check(`${key}: all parenthesized formulas render`, missing.length === 0, { total: formulas.length, missing });
}

if (base) {
  const chrome = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ].find((candidate) => existsSync(candidate));
  if (!chrome) throw new Error('Chrome or Edge is required for browser checks');

  const port = 9400 + Math.floor(Math.random() * 400);
  const child = spawn(chrome, [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--hide-scrollbars',
    '--force-device-scale-factor=1', '--window-size=1200,900',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${path.resolve(`.shots/prof-math-${process.pid}`)}`,
    'about:blank',
  ], { stdio: 'ignore' });
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const errors = [];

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

  try {
    for (const key of ['foc', 'pid', 'ppo']) {
      await send('Page.navigate', { url: `${base}/${routes[key]}/` });
      await sleep(1100);
      for (const width of [320, 390, 620, 768, 1200]) {
        await send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
        await sleep(100);
        const geometry = await evaluate(`(() => {
          const displays = [...document.querySelectorAll('.katex-display')];
          const overflow = displays.map((el) => ({
            client: el.clientWidth,
            scroll: el.scrollWidth,
            mask: getComputedStyle(el).maskImage,
            margin: Number.parseFloat(getComputedStyle(el).marginTop),
            font: el.querySelector('.katex') ? Number.parseFloat(getComputedStyle(el.querySelector('.katex')).fontSize) : 0,
          }));
          const scrollable = displays.filter((el) => el.scrollWidth > el.clientWidth).every((el) => {
            el.scrollLeft = el.scrollWidth;
            const moved = el.scrollLeft > 0;
            el.scrollLeft = 0;
            return moved;
          });
          const sizes = ['h2', 'h3', 'h4', 'h5'].map((tag) => document.querySelector('.prose ' + tag))
            .map((el) => el ? Number.parseFloat(getComputedStyle(el).fontSize) : null);
          return {
            pageWidth: document.documentElement.scrollWidth,
            viewport: innerWidth,
            count: displays.length,
            scrollable,
            overflow,
            sizes,
          };
        })()`);
        const masks = geometry.overflow.some((item) => item.mask !== 'none');
        const spacing = geometry.overflow.every((item) => item.margin >= 20);
        const readable = geometry.overflow.every((item) => item.font >= 15);
        const descending = geometry.sizes.every((size, index, sizes) => index === 0 || size == null || sizes[index - 1] == null || sizes[index - 1] >= size);
        check(`${key} @${width}: formulas fit, scroll and remain readable`,
          geometry.pageWidth <= width + 1 && geometry.scrollable && !masks && spacing && readable && descending,
          geometry);
      }
    }

    await send('Page.navigate', { url: `${base}/${routes.foc}/` });
    await sleep(900);
    const heading = await evaluate(`(() => {
      const link = [...document.querySelectorAll('[data-toc-link]')].find((el) => el.textContent.includes('第一步：输入值'));
      if (!link) return { missing: true };
      const heading = document.getElementById(link.dataset.tocLink);
      link.click();
      return {
        id: link.dataset.tocLink,
        text: link.textContent,
        hash: location.hash,
        formulas: heading?.querySelectorAll('.katex').length || 0,
        visibleText: heading?.innerText || '',
        hiddenLabels: heading?.querySelectorAll('.heading__math-label[hidden]').length || 0,
      };
    })()`);
    check('FOC formula heading renders and anchors cleanly',
      !heading.missing && heading.formulas === 2 && heading.hiddenLabels === 2 && !heading.visibleText.includes('\\alpha') && !heading.visibleText.includes('\\vec') && decodeURIComponent(heading.hash) === `#${heading.id}`,
      heading);
    check('no browser exceptions during math checks', errors.length === 0, errors);
  } catch (error) {
    check('browser math checks completed', false, String(error.stack || error));
  } finally {
    ws.close();
    child.kill();
  }
}

const failed = results.filter((result) => !result.ok);
console.log(JSON.stringify({ passed: results.length - failed.length, failed: failed.length, failures: failed }, null, 2));
if (failed.length) process.exitCode = 1;
