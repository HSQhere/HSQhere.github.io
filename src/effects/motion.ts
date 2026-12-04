/**
 * motion.ts — the only place animation lives.
 *
 * House rules:
 *   1. continuous effects share the paint-aligned loop in frame.ts
 *   2. every loop stops when it is invisible, idle, or reduced motion is set
 *   3. the site navigates client-side, so page-scoped bindings go through
 *      `listen` / `onTeardown` and are undone before the next swap
 */

import { addCleanup, bootPage, isNav, register } from './page';
import { addFrameTask, frameLerp } from './frame';
import { joinAudioBus } from './audio-bus';

const REDUCE = '(prefers-reduced-motion: reduce)';
const motionPreference = window.matchMedia(REDUCE);

const prefersReduced = () => motionPreference.matches;

const clamp = (v: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));

const motionMs = (name: string, fallback: number) => {
  const raw = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  if (!raw) return fallback;
  const value = Number.parseFloat(raw);
  if (!Number.isFinite(value)) return fallback;
  return raw.endsWith('ms') ? value : value * 1000;
};

const lerp = (a: number, b: number, k: number) => {
  const v = a + (b - a) * k;
  return Math.abs(b - v) < 0.0005 ? b : v;
};

const easeOutCubic = (p: number) => 1 - Math.pow(1 - p, 3);
const easeInOutQuad = (p: number) =>
  p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;

type Timer = ReturnType<typeof setInterval>;
const timers: Timer[] = [];
const clearTimers = () => {
  while (timers.length) clearTimeout(timers.pop()! as unknown as number);
};

/** `later` queues a one-shot; a navigation must not let one fire into a DOM
 *  that no longer exists, so the queue is emptied before every swap. The
 *  cleanup arms itself on the first use of each page. */
let timerCleanupArmed = false;

const later = (fn: () => void, ms: number) => {
  if (!timerCleanupArmed) {
    timerCleanupArmed = true;
    addCleanup(() => {
      timerCleanupArmed = false;
      clearTimers();
    });
  }
  const t = setTimeout(fn, ms);
  timers.push(t as unknown as Timer);
  return t;
};

/* ------------------------------------------------------------------ *
 * page lifetime — with the ClientRouter on, a navigation swaps the body
 * but keeps the document. Anything bound to window/document, or left
 * ticking, therefore outlives the nodes it was written for. Every such
 * binding registers its own undo with page.ts, which runs them before
 * each swap.
 * ------------------------------------------------------------------ */

/** addEventListener that remembers how to unbind itself */
const listen = <E extends Event = Event>(
  target: EventTarget,
  type: string,
  fn: (e: E) => void,
  opts?: AddEventListenerOptions | boolean
) => {
  const h = fn as unknown as EventListener;
  target.addEventListener(type, h, opts);
  addCleanup(() => target.removeEventListener(type, h, opts));
};

/** register an undo for something that cannot unbind itself (a timer) */
const onTeardown = (fn: () => void) => addCleanup(fn);

/** One cleanup per feature, however often its animation stops and restarts. */
const createFrameLoop = (update: (dt: number, now: number) => boolean | void) => {
  let running = false;
  let stopFrame: (() => void) | null = null;

  const stop = () => {
    running = false;
    stopFrame?.();
    stopFrame = null;
  };

  const kick = () => {
    if (running) return;
    running = true;
    stopFrame = addFrameTask((dt, now) => {
      if (!running) return false;
      const keepGoing = update(dt, now);
      if (keepGoing === false) {
        running = false;
        stopFrame = null;
        return false;
      }
      return true;
    });
  };

  onTeardown(stop);
  return { kick, stop };
};

/* ------------------------------------------------------------------ *
 * 0. shared aim — one -1..1 vector, written by the pointer or by the
 *    gyroscope. Everything that used to listen for `pointermove` now
 *    reads this instead, so a phone can drive the same motion.
 * ------------------------------------------------------------------ */

type AimSource = 'pointer' | 'gyro' | 'touch';

const aim = { x: 0, y: 0, source: 'pointer' as AimSource, gyro: false };
const aimHooks = new Set<() => void>();

const writeAim = (x: number, y: number, source: AimSource) => {
  if (prefersReduced()) return;
  aim.x = x;
  aim.y = y;
  aim.source = source;
  aimHooks.forEach((fn) => fn());
};

/** the desktop path: mouse position, normalised to -1..1 */
function initPointerAim() {
  listen<PointerEvent>(
    window,
    'pointermove',
    (e) => {
      /* once the gyro is running on a phone, a stray tap should not fight it */
      if (aim.gyro || prefersReduced()) return;
      writeAim(
        (e.clientX / window.innerWidth) * 2 - 1,
        (e.clientY / window.innerHeight) * 2 - 1,
        'pointer'
      );
    },
    { passive: true }
  );
}

/** the finger path: a touch device has no mouse, and an iOS Simulator has no
 *  motion sensors at all, so without this the scene would be dead to the hand
 *  in both places. Dragging a finger steers the very same aim vector, which
 *  means the parallax and the card tilt can be driven — and demonstrated —
 *  before any permission is granted. */
function initTouchAim() {
  if (!(navigator.maxTouchPoints > 0 || 'ontouchstart' in window)) return;

  const steer = (t: Touch) => {
    if (aim.gyro || prefersReduced()) return;
    writeAim(
      clamp((t.clientX / window.innerWidth) * 2 - 1, -1, 1),
      clamp((t.clientY / window.innerHeight) * 2 - 1, -1, 1),
      'touch'
    );
  };

  listen<TouchEvent>(
    window,
    'touchstart',
    (e) => {
      const t = e.touches[0];
      if (t) steer(t);
    },
    { passive: true }
  );

  listen<TouchEvent>(
    window,
    'touchmove',
    (e) => {
      const t = e.touches[0];
      if (t) steer(t);
    },
    { passive: true }
  );
}

/* ------------------------------------------------------------------ *
 * 1. parallax — pointer + scroll driven by the shared frame loop
 * ------------------------------------------------------------------ */

type Layer = { el: HTMLElement; fx: number; fy: number; fz: number; spin?: number };

function initParallax() {
  const root = document.querySelector<HTMLElement>('[data-parallax]');
  if (!root) return;

  const pick = (sel: string, fx: number, fy: number, fz: number) => {
    const el = root.querySelector<HTMLElement>(sel);
    return el ? ({ el, fx, fy, fz } as Layer) : null;
  };

  const layers = [
    pick('[data-pl="photo"]', -42, -30, 0.3),
    pick('[data-pl="aura1"]', -110, -86, 0.14),
    pick('[data-pl="aura2"]', 86, 64, 0.08),
    pick('[data-pl="aura3"]', 34, -26, 0.11),
    pick('[data-pl="grid"]', -46, -30, 0.22),
    pick('[data-pl="beam"]', -64, 52, 0.26),
    pick('[data-pl="copy"]', 24, 18, -0.16),
    pick('[data-pl="pet"]', -22, -16, -0.1),
  ].filter(Boolean) as Layer[];

  if (!layers.length) return;

  let cx = 0, cy = 0, tx = 0, ty = 0, sc = window.scrollY, tsc = window.scrollY;
  let visible = true;
  const photo = layers.find((l) => l.el.dataset.pl === 'photo');

  const reset = () => {
    layers.forEach((l) => {
      l.el.style.setProperty('--plx', '0px');
      l.el.style.setProperty('--ply', '0px');
    });
    photo?.el.style.setProperty('--pls', '1.05');
  };

  /* CSS owns the composed transform; the shared frame loop only feeds it. */
  const loop = createFrameLoop((dt) => {
    cx = lerp(cx, tx, frameLerp(0.08, dt));
    cy = lerp(cy, ty, frameLerp(0.08, dt));
    sc = lerp(sc, tsc, frameLerp(0.1, dt));

    for (const l of layers) {
      l.el.style.setProperty('--plx', `${(cx * l.fx).toFixed(2)}px`);
      l.el.style.setProperty('--ply', `${(cy * l.fy + sc * l.fz).toFixed(2)}px`);
    }
    photo?.el.style.setProperty('--pls', String(1.05 + Math.abs(cx) * 0.02));

    return !(
      Math.abs(tx - cx) < 0.0005 &&
      Math.abs(ty - cy) < 0.0005 &&
      Math.abs(tsc - sc) < 0.0005
    );
  });

  const sync = () => {
    tx = aim.x;
    ty = aim.y;
    if (visible && !prefersReduced()) loop.kick();
  };
  aimHooks.add(sync);
  onTeardown(() => aimHooks.delete(sync));

  listen(window, 'scroll', () => {
    tsc = window.scrollY;
    if (visible && !prefersReduced()) loop.kick();
  }, { passive: true });

  listen(motionPreference, 'change', () => {
    if (prefersReduced()) {
      loop.stop();
      reset();
    } else if (visible) {
      loop.kick();
    }
  });

  if ('IntersectionObserver' in window) {
    const io = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      if (!visible) loop.stop();
      else if (!prefersReduced()) loop.kick();
    }, { rootMargin: '100px' });
    io.observe(root);
    onTeardown(() => io.disconnect());
  }

  if (prefersReduced()) reset();
  else loop.kick();
}

/* ------------------------------------------------------------------ *
 * 2. pet-card tilt
 * ------------------------------------------------------------------ */

function initTilt() {
  const card = document.querySelector<HTMLElement>('[data-tilt]');
  if (!card) return;

  const host = card.parentElement ?? card;
  let rx = 0, ry = 0, sxs = 0, sys = 0;
  let trx = 0, try_ = 0, tsx = 0, tsy = 0;
  let rect: DOMRect | null = null;

  const paint = () => {
    card.style.setProperty('--rx', `${rx.toFixed(2)}deg`);
    card.style.setProperty('--ry', `${ry.toFixed(2)}deg`);
    card.style.setProperty('--sx', sxs.toFixed(3));
    card.style.setProperty('--sy', sys.toFixed(3));
  };

  const loop = createFrameLoop((dt) => {
    const ease = frameLerp(0.12, dt);
    rx = lerp(rx, trx, ease);
    ry = lerp(ry, try_, ease);
    sxs = lerp(sxs, tsx, ease);
    sys = lerp(sys, tsy, ease);
    paint();

    return !(
      Math.abs(trx - rx) < 0.01 &&
      Math.abs(try_ - ry) < 0.01 &&
      Math.abs(tsx - sxs) < 0.001 &&
      Math.abs(tsy - sys) < 0.001
    );
  });

  const sync = () => {
    if (aim.source === 'pointer' || prefersReduced()) return;
    try_ = aim.x * 12;
    trx = -aim.y * 12;
    tsx = aim.x * 2;
    tsy = aim.y * 1.8;
    loop.kick();
  };
  aimHooks.add(sync);
  onTeardown(() => aimHooks.delete(sync));

  listen(host, 'pointerenter', () => { rect = host.getBoundingClientRect(); });
  listen<PointerEvent>(host, 'pointermove', (e) => {
    if (aim.source !== 'pointer' || prefersReduced()) return;
    rect ??= host.getBoundingClientRect();
    const nx = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    const ny = ((e.clientY - rect.top) / rect.height) * 2 - 1;
    try_ = nx * 12;
    trx = -ny * 12;
    tsx = nx * 2;
    tsy = ny * 1.8;
    loop.kick();
  }, { passive: true });

  listen(host, 'pointerleave', () => {
    rect = null;
    if (aim.source === 'gyro' || prefersReduced()) return;
    trx = 0;
    try_ = 0;
    tsx = 0;
    tsy = 0;
    loop.kick();
  });
  listen(window, 'resize', () => { rect = null; }, { passive: true });
  listen(window, 'scroll', () => { rect = null; }, { passive: true });
  listen(motionPreference, 'change', () => {
    if (!prefersReduced()) return;
    loop.stop();
    rx = ry = sxs = sys = trx = try_ = tsx = tsy = 0;
    paint();
  });
}

/* ------------------------------------------------------------------ *
 * 2b. gyroscope — the phone's answer to the pointer
 *
 * A phone never fires `pointermove` until you touch it, so on mobile the
 * hero would sit perfectly still. Device orientation gives us the same
 * -1..1 aim vector from the physical tilt of the handset: turn the phone
 * left/right to swing the layers, tip it forward/back to raise them.
 * ------------------------------------------------------------------ */

/** degrees of tilt that equal a full swing — parallax.js calls this MAGIC_NUMBER.
    30° is a big hand movement; 22 keeps a small, natural wrist tilt visible. */
const GYRO_RANGE = 22;
/** a jump this large means the handset was re-gripped, so take a new baseline */
const GYRO_DRIFT = 45;

type PermResult = 'granted' | 'denied' | 'default';

/** the gyro is a property of the DEVICE, not of the page: its permission, its
 *  calibrated baseline and its listeners all have to survive a navigation, so
 *  it wires itself once per session and never tears down. */
let gyroBooted = false;
let gyroBindUi: (() => void) | null = null;

function initGyro() {
  if (gyroBooted) {
    gyroBindUi?.();
    return;
  }
  if (typeof window.DeviceOrientationEvent === 'undefined') return;
  /* desktop browsers expose the constructor but never emit readings */
  if (!(navigator.maxTouchPoints > 0 || 'ontouchstart' in window)) return;
  gyroBooted = true;

  let btn: HTMLElement | null = null;
  let label: HTMLElement | null = null;

  const DOE = window.DeviceOrientationEvent as unknown as {
    requestPermission?: (absolute?: boolean) => Promise<PermResult>;
  };
  const DME = (window as unknown as {
    DeviceMotionEvent?: { requestPermission?: () => Promise<PermResult> };
  }).DeviceMotionEvent;

  let listening = false;
  let reading = false;
  let asked = false;
  let source: 'orient' | 'motion' | null = null;
  let base: { x: number; y: number } | null = null;
  let watchdog = 0;
  let dbg: ((s: string) => void) | null = null;

  const say = (msg: string) => {
    if (label) label.textContent = msg;
    if (btn) btn.hidden = false;
  };

  /* both axes arrive in degrees; the aim vector wants a calibrated -1..1.
     Callers hand over device-frame roll (x) and pitch (y), so the portrait /
     landscape swap happens at the source and this stays a pure calibrator. */
  const push = (x: number, y: number) => {
    if (prefersReduced() || aimHooks.size === 0) return;
    if (!base) base = { x, y };

    let dx = x - base.x;
    let dy = y - base.y;

    /* a re-grip reads as a huge jump — rebase instead of slamming the aim
       to an extreme and leaving it stuck there */
    if (Math.abs(dx) > GYRO_DRIFT || Math.abs(dy) > GYRO_DRIFT) {
      base = { x, y };
      dx = 0;
      dy = 0;
    }

    writeAim(clamp(dx / GYRO_RANGE, -1, 1), clamp(dy / GYRO_RANGE, -1, 1), 'gyro');
  };

  const markOn = () => {
    if (reading || prefersReduced()) return;
    reading = true;
    aim.gyro = true;
    document.documentElement.dataset.aim = 'gyro';
    clearTimeout(watchdog);
    if (btn) btn.hidden = true;
  };

  const onOrient = (e: DeviceOrientationEvent) => {
    if (e.beta === null || e.gamma === null) {
      dbg?.('deviceorientation · readings are null');
      return;
    }
    if (source !== 'orient') {
      source = 'orient';
      base = null;
    }
    markOn();
    dbg?.(`deviceorientation\nbeta  ${e.beta.toFixed(1)}\ngamma ${e.gamma.toFixed(1)}`);

    /* beta is the front/back tip measured from lying flat, so a handset held
       upright reads ~90 — subtract it to get a pitch around the grip. gamma
       is already the left/right roll. Swapped when held sideways. */
    const pitch = e.beta - 90;
    const roll = e.gamma;
    const upright = window.innerHeight >= window.innerWidth;
    push(upright ? roll : pitch, upright ? pitch : roll);
  };

  /* fallback for handsets that hand over motion but not orientation: the
     gravity vector still describes the tilt, so decompose it into the same
     roll/pitch pair the orientation path produces. A portrait handset held
     upright reads (0, +9.8, 0) — the accelerometer reports the normal force,
     which points up the screen — so +g.y is "up" and the two off-axis
     components give the lean.
     Signs are matched to the orientation path so the same physical tilt
     moves the scene the same way on either device: gamma and beta-90 are
     both positive for a right lean / a tip away from you. */
  const onMotion = (e: DeviceMotionEvent) => {
    if (source === 'orient') return;
    const g = e.accelerationIncludingGravity;
    if (!g || g.x === null || g.y === null || g.z === null) return;
    /* lying flat on a table: no meaningful roll/pitch to read */
    if (Math.abs(g.y) < 1.5) return;
    const rad = 180 / Math.PI;
    const roll = Math.atan2(g.x, g.y) * rad;
    const pitch = Math.atan2(-g.z, g.y) * rad;
    if (source !== 'motion') {
      source = 'motion';
      base = null;
    }
    markOn();
    dbg?.(`devicemotion · gravity\npitch ${pitch.toFixed(1)}\nroll  ${roll.toFixed(1)}`);
    const upright = window.innerHeight >= window.innerWidth;
    push(upright ? roll : pitch, upright ? pitch : roll);
  };

  const armWatchdog = (delay = 1500) => {
    clearTimeout(watchdog);
    watchdog = window.setTimeout(() => {
      if (reading) return;
      /* granted but silent — on iOS this is the per-site denial or the
         Settings switch, and it otherwise fails without a word */
      say(
        asked
          ? '没读到手机姿态 · 设置 → Safari → 动作与方向访问'
          : '轻晃手机，画面会跟着动'
      );
    }, delay);
  };

  const attach = () => {
    window.addEventListener('deviceorientation', onOrient, { passive: true });
    window.addEventListener('deviceorientationabsolute', onOrient as EventListener, {
      passive: true,
    });
    window.addEventListener('devicemotion', onMotion, { passive: true });
  };

  const detach = () => {
    window.removeEventListener('deviceorientation', onOrient);
    window.removeEventListener('deviceorientationabsolute', onOrient as EventListener);
    window.removeEventListener('devicemotion', onMotion);
    listening = false;
  };

  const listen = () => {
    if (listening || prefersReduced()) return;
    listening = true;
    attach();
  };

  /* iOS 13+ has a long-standing quirk: listeners registered before the grant
     can stay silent forever, so drop and re-add them once permission lands.
     Costs nothing and it is the difference between "works" and "never fires"
     on some point releases. */
  const relisten = () => {
    detach();
    listen();
    armWatchdog();
  };

  const grant = async (): Promise<PermResult> => {
    /* iOS shows ONE permission sheet at a time. Asking for orientation and
       motion concurrently makes the second request hang forever on several
       iOS versions, so they are asked strictly one after the other. */
    let ok = false;
    try {
      if (DOE.requestPermission) {
        const r = await DOE.requestPermission();
        ok = r === 'granted';
      } else {
        ok = true;
      }
    } catch {
      /* older iOS throws instead of rejecting */
      ok = false;
    }
    try {
      if (DME?.requestPermission) {
        const r = await DME.requestPermission();
        ok = ok || r === 'granted';
      }
    } catch {
      /* motion is only the fallback channel — its refusal is not fatal */
    }
    return ok ? 'granted' : 'denied';
  };

  let detachAuto = () => {};

  const onTap = () => {
    if (prefersReduced()) return;
    asked = true;
    detachAuto();
    listen();
    /* only start complaining AFTER the promise settles — a slow permission
       dialog would otherwise trip the watchdog and show a denial that never
       happened */
    grant().then((res) => {
      if (res === 'granted') {
        relisten();
        return;
      }
      say('动作权限被拒绝 · 在设置里允许后点这里重试');
    });
  };

  /* A floating pill is easy to miss, and iOS only accepts requestPermission()
     from inside a real gesture — so the FIRST tap or scroll anywhere on the
     page also asks. Once per session: a returning visitor who denied it gets
     no dialog (iOS answers instantly) and no repeated nagging. */
  const AUTO_KEY = 'gyro-asked';
  let autoDone = false;
  try {
    autoDone = sessionStorage.getItem(AUTO_KEY) === '1';
  } catch {
    /* private mode can throw on storage access — treat as "not asked" */
  }

  const onFirstGesture = (e?: Event) => {
    if (asked || autoDone || prefersReduced()) return;
    /* never steal a tap that belongs to a link or a control — the iOS sheet
       would swallow the navigation the visitor actually intended */
    const t = e?.target;
    if (t instanceof Element && t.closest('a, button, input, textarea, select, label')) return;
    autoDone = true;
    detachAuto();
    try {
      sessionStorage.setItem(AUTO_KEY, '1');
    } catch {
      /* ditto */
    }
    onTap();
  };

  const onAutoScroll = () => {
    if (window.scrollY > 40) onFirstGesture();
  };
  if (!autoDone) {
    window.addEventListener('pointerdown', onFirstGesture, { passive: true });
    window.addEventListener('touchstart', onFirstGesture, { passive: true });
    window.addEventListener('scroll', onAutoScroll, { passive: true });
    detachAuto = () => {
      window.removeEventListener('pointerdown', onFirstGesture);
      window.removeEventListener('touchstart', onFirstGesture);
      window.removeEventListener('scroll', onAutoScroll);
      detachAuto = () => {};
    };
  }

  /* ?motion=debug — a live readout, so a handset that stays silent can be
     diagnosed without attaching a cable to it */
  if (location.search.includes('motion=debug')) {
    const pre = document.createElement('pre');
    pre.style.cssText =
      'position:fixed;left:8px;bottom:8px;z-index:9999;margin:0;padding:8px 10px;' +
      'border-radius:10px;background:rgba(20,20,24,.86);color:#fff;' +
      'font:11px/1.55 ui-monospace,SFMono-Regular,monospace;pointer-events:none;' +
      'white-space:pre;max-width:80vw';
    pre.textContent = 'waiting for motion …';
    document.body.appendChild(pre);
    dbg = (s) => {
      pre.textContent = s;
    };
  }

  gyroBindUi = () => {
    btn = document.querySelector<HTMLElement>('[data-gyro]');
    label = document.querySelector<HTMLElement>('[data-gyro-label]');
    btn?.addEventListener('click', onTap);
    addCleanup(() => {
      btn?.removeEventListener('click', onTap);
      btn = null;
      label = null;
    });
  };
  gyroBindUi();

  motionPreference.addEventListener('change', () => {
    if (prefersReduced()) {
      detach();
      reading = false;
      aim.gyro = false;
      base = null;
      delete document.documentElement.dataset.aim;
      clearTimeout(watchdog);
      if (btn) btn.hidden = true;
    } else {
      listen();
      armWatchdog();
    }
  });

  /* Permission and calibration survive navigation; only the prompt is rebound. */
  listen();
  if (!prefersReduced()) armWatchdog();
}

/* ------------------------------------------------------------------ *
 * 3. hero entrance + section reveal
 * ------------------------------------------------------------------ */

let heroPlayed = false;

function initHeroIn() {
  if (heroPlayed || isNav() || prefersReduced()) return;
  heroPlayed = true;

  const animations: Animation[] = [];
  const copy = document.querySelector<HTMLElement>('[data-hero-copy]');
  const pet = document.querySelector<HTMLElement>('[data-hero-pet]');
  const duration = motionMs('--dur-slow', 520);
  const easing = 'cubic-bezier(.22,1,.36,1)';

  if (copy) {
    animations.push(...Array.from(copy.children).map((el, i) =>
      el.animate(
        [{ opacity: 0, transform: 'translateY(14px)' }, { opacity: 1, transform: 'none' }],
        { duration, delay: 40 + i * 60, easing, fill: 'backwards' }
      )
    ));
  }
  if (pet) {
    animations.push(pet.animate(
      [{ opacity: 0 }, { opacity: 1 }],
      { duration, delay: 180, easing, fill: 'backwards' }
    ));
  }

  onTeardown(() => animations.forEach((animation) => animation.cancel()));
  listen(motionPreference, 'change', () => {
    if (prefersReduced()) animations.forEach((animation) => animation.cancel());
  });
}

function initReveal() {
  const items = Array.from(document.querySelectorAll<HTMLElement>('[data-reveal]'));
  if (!items.length) return;

  const showAll = () => items.forEach((el) => el.classList.add('is-in'));
  if (prefersReduced() || !('IntersectionObserver' in window)) {
    showAll();
    return;
  }

  const io = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const el = entry.target as HTMLElement;
        const idx = Number(el.dataset.reveal || 0);
        later(() => el.classList.add('is-in'), idx * 60);
        io.unobserve(el);
      }
    },
    { rootMargin: '0px 0px -12% 0px' }
  );

  items.forEach((el) => io.observe(el));
  onTeardown(() => io.disconnect());
  listen(motionPreference, 'change', () => {
    if (prefersReduced()) {
      io.disconnect();
      showAll();
    }
  });
}

/* ------------------------------------------------------------------ *
 * 5. LED clock — seven-segment digits, never a clock face
 * ------------------------------------------------------------------ */

const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const pad = (n: number) => String(n).padStart(2, '0');

/** which of the seven segments each glyph lights up */
const SEG_MAP: Record<string, string> = {
  '0': 'abcdef',
  '1': 'bc',
  '2': 'abdeg',
  '3': 'abcdg',
  '4': 'bcfg',
  '5': 'acdfg',
  '6': 'acdefg',
  '7': 'abc',
  '8': 'abcdefg',
  '9': 'abcdfg',
  '-': 'g',
  ' ': '',
};

function paintDigit(el: HTMLElement, ch: string) {
  const lit = SEG_MAP[ch] ?? '';
  el.querySelectorAll<HTMLElement>('[data-sg]').forEach((seg) => {
    seg.classList.toggle('on', lit.includes(seg.dataset.sg || ''));
  });
}

function paintColon(el: HTMLElement, on: boolean) {
  el.classList.toggle('is-on', on);
}

function initClock() {
  const digitsEls = Array.from(document.querySelectorAll<HTMLElement>('[data-led]'));
  const colonEls = Array.from(document.querySelectorAll<HTMLElement>('[data-colon]'));
  const timeEls = Array.from(document.querySelectorAll<HTMLElement>('[data-clock-time]'));
  const secEls = Array.from(document.querySelectorAll<HTMLElement>('[data-clock-sec]'));
  const dateEls = Array.from(document.querySelectorAll<HTMLElement>('[data-clock-date]'));
  const greetEls = Array.from(document.querySelectorAll<HTMLElement>('[data-clock-greet]'));
  if (!timeEls.length && !digitsEls.length) return;

  let previousDigits = '';
  let previousBlink: boolean | null = null;
  const tick = () => {
    const now = new Date();
    const hh = pad(now.getHours());
    const mm = pad(now.getMinutes());
    const ss = pad(now.getSeconds());
    const stamp = `${hh}:${mm}`;
    const digits = hh + mm + ss;

    digitsEls.forEach((el, i) => {
      if (digits[i] !== previousDigits[i]) paintDigit(el, digits[i] ?? ' ');
    });
    previousDigits = digits;

    const blink = now.getSeconds() % 2 === 0;
    if (blink !== previousBlink) {
      colonEls.forEach((el, i) => paintColon(el, i === 1 ? true : blink));
      previousBlink = blink;
    }
    timeEls.forEach((el) => { if (el.textContent !== stamp) el.textContent = stamp; });
    secEls.forEach((el) => { if (el.textContent !== ss) el.textContent = ss; });

    const date = `${now.getFullYear()}.${pad(now.getMonth() + 1)}.${pad(now.getDate())} ${WEEK[now.getDay()]}`;
    dateEls.forEach((el) => { if (el.textContent !== date) el.textContent = date; });
    const h = now.getHours();
    const greeting = h < 5 ? '夜深了' : h < 11 ? '早安' : h < 14 ? '午安' : h < 19 ? '下午好' : '晚安';
    greetEls.forEach((el) => { if (el.textContent !== greeting) el.textContent = greeting; });
  };

  let id = 0;
  const stop = () => { clearInterval(id); id = 0; };
  const start = () => {
    tick();
    if (!id && !document.hidden) id = window.setInterval(tick, 1000);
  };
  listen(document, 'visibilitychange', () => document.hidden ? stop() : start());
  onTeardown(stop);
  start();
}
/* ------------------------------------------------------------------ *
 * 6. 一言 — local fallback paints first, network never blocks
 * ------------------------------------------------------------------ */

function initQuote() {
  const textEl = document.querySelector<HTMLElement>('[data-quote-text]');
  const fromEl = document.querySelector<HTMLElement>('[data-quote-from]');
  const box = document.querySelector<HTMLElement>('[data-quote]');
  if (!textEl) return;

  const local = (box?.dataset.quoteFallback || '').split('|||').filter(Boolean);

  const paint = (text: string, from: string) => {
    textEl.textContent = text;
    if (fromEl) fromEl.textContent = from;
  };

  if (local.length) {
    const [t, f = ''] = local[Math.floor(Math.random() * local.length)].split('##');
    paint(t, f);
  }

  let reqId = 0;
  let controller: AbortController | null = null;
  const load = async () => {
    const mine = ++reqId;
    controller?.abort();
    controller = new AbortController();
    try {
      const res = await fetch('https://v1.hitokoto.cn/?encode=json', {
        mode: 'cors',
        cache: 'no-store',
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(String(res.status));
      const data = (await res.json()) as { hitokoto?: string; from?: string };
      if (mine !== reqId) return;
      if (data.hitokoto) paint(data.hitokoto, data.from || '');
    } catch {
      /* offline is fine — the local quote is already on screen */
    }
  };

  later(load, 2600);
  if (box) listen(box, 'click', load);
  onTeardown(() => {
    reqId += 1;
    controller?.abort();
  });
}

/* ------------------------------------------------------------------ *
 * 7. intro overlay — 晚安 ✦ 欢迎回来
 * ------------------------------------------------------------------ */

function initIntro() {
  const intro = document.querySelector<HTMLElement>('[data-intro]');
  if (!intro) return;

  const letters = Array.from(intro.querySelectorAll<HTMLElement>('[data-intro-letter]'));
  const head = intro.querySelector<HTMLElement>('[data-intro-head]');
  const veilL = intro.querySelector<HTMLElement>('[data-veil="left"]');
  const veilR = intro.querySelector<HTMLElement>('[data-veil="right"]');
  const skip = intro.querySelector<HTMLButtonElement>('[data-intro-skip]');
  const inner = intro.querySelector<HTMLElement>('.intro__inner');
  const fadeEls = Array.from(intro.querySelectorAll<HTMLElement>('[data-intro-fade]'));
  const progress = intro.querySelector<HTMLElement>('[data-intro-progress]');
  const background = [
    ...Array.from(document.querySelectorAll<HTMLElement>('.u-skip, .header, footer, [data-dock]')),
    ...Array.from(document.querySelectorAll<HTMLElement>('#main > :not([data-intro])')),
  ];
  const previousInert = background.map((el) => el.inert);

  let finished = false;
  let startTimer = 0;
  let started = 0;
  let loop: ReturnType<typeof createFrameLoop> | null = null;

  const finish = (restoreFocus = true) => {
    if (finished) return;
    finished = true;
    clearTimeout(startTimer);
    loop?.stop();
    intro.classList.add('is-off');
    intro.setAttribute('aria-hidden', 'true');
    document.body.classList.remove('is-locked');
    background.forEach((el, i) => { el.inert = previousInert[i]; });

    if (restoreFocus && intro.contains(document.activeElement)) {
      const main = document.querySelector<HTMLElement>('#main');
      if (main) {
        main.tabIndex = -1;
        main.focus({ preventScroll: true });
      }
    }
  };

  try {
    if (sessionStorage.getItem('hsq-intro') === 'done' || prefersReduced()) {
      finish(false);
      return;
    }
    sessionStorage.setItem('hsq-intro', 'done');
  } catch {
    /* Storage can be denied in privacy contexts; never leave a blocking veil. */
    finish(false);
    return;
  }

  document.body.classList.add('is-locked');
  background.forEach((el) => { el.inert = true; });
  onTeardown(() => finish(false));

  loop = createFrameLoop((_dt, now) => {
    const elapsed = now - started;
    if (head) {
      const p = clamp(elapsed / 760);
      head.style.opacity = String(p);
      head.style.transform = `translateY(${10 * (1 - p)}px) scale(${0.9 + 0.1 * p})`;
    }

    fadeEls.forEach((el, idx) => {
      const p = clamp((elapsed - (420 + idx * 90)) / 520);
      el.style.opacity = String(p);
      el.style.transform = `translateY(${7 * (1 - p)}px)`;
    });

    /* entering: each letter pops in on a stagger. The exit is handled by the
       whole `.intro__inner` block fading in step with the opening doors below,
       so the avatar and 跳过 never linger until the doors finish. */
    letters.forEach((el, idx) => {
      const enter = clamp((elapsed - (220 + idx * 90)) / 600);
      const e = easeOutCubic(enter);
      const pop = Math.sin(enter * Math.PI) * 0.025;
      el.style.opacity = String(enter);
      el.style.transform = `translateY(${14 * (1 - e)}px) scale(${0.94 + 0.06 * e + pop}) rotate(${-1.2 * (1 - e)}deg)`;
    });

    if (progress) progress.style.transform = `scaleX(${clamp(elapsed / 3200)})`;
    /* the doors start at 3200; the whole intro content — avatar, text, skip —
       fades out in step with the opening, so nothing lingers past the doors. */
    if (inner) inner.style.opacity = String(1 - clamp((elapsed - 3200) / 560));
    const veilProgress = clamp((elapsed - 3200) / 850);
    if (veilL) veilL.style.transform = `translateX(${-103 * easeInOutQuad(veilProgress)}%)`;
    if (veilR) veilR.style.transform = `translateX(${103 * easeInOutQuad(veilProgress)}%)`;

    if (elapsed >= 4150) {
      finish();
      return false;
    }
    return true;
  });

  const run = () => {
    started = performance.now();
    loop?.kick();
  };

  if (skip) listen(skip, 'click', () => finish());
  intro.tabIndex = -1;
  (skip ?? intro).focus({ preventScroll: true });
  startTimer = window.setTimeout(run, 200);
}

/* ------------------------------------------------------------------ *
 * 8. cassette — three local tracks, spinning reels, prev / next
 * ------------------------------------------------------------------ */

type Track = { title: string; artist: string; src: string; cover: string };

function initTape() {
  const shell = document.querySelector<HTMLElement>('[data-tape]');
  const audio = document.querySelector<HTMLAudioElement>('[data-tape-audio]');
  const listEl = document.querySelector<HTMLElement>('[data-tape-list]');
  const btn = document.querySelector<HTMLButtonElement>('[data-tape-toggle]');
  const prevBtn = document.querySelector<HTMLButtonElement>('[data-tape-prev]');
  const nextBtn = document.querySelector<HTMLButtonElement>('[data-tape-next]');
  if (!shell || !audio || !btn) return;

  let tracks: Track[] = [];
  try {
    tracks = JSON.parse(listEl?.textContent || '[]') as Track[];
  } catch {
    tracks = [];
  }
  if (!tracks.length) return;

  /* the cassette and the page-edge CD dock must never sing together */
  const leaveBus = joinAudioBus(audio);
  onTeardown(leaveBus);

  const titleEl = shell.querySelector<HTMLElement>('[data-tape-title]');
  const artistEl = shell.querySelector<HTMLElement>('[data-tape-artist]');
  const idxEl = shell.querySelector<HTMLElement>('[data-tape-idx]');
  const reels = Array.from(shell.querySelectorAll<HTMLElement>('[data-reel]'));

  let index = 0;
  let spin = 0;
  let spinCenter = 0;
  let spinRight = 0;
  let tapeFlow = 0;
  let visible = true;
  let colonTimer = 0;

  const paintTrack = () => {
    const t = tracks[index];
    if (titleEl) titleEl.textContent = t.title;
    if (artistEl) artistEl.textContent = t.artist;
    if (idxEl) idxEl.textContent = `${index + 1} / ${tracks.length}`;
    audio.src = t.src;
    shell.dataset.tapeIndex = String(index);
  };

  /* All three wheels share the tape's angular direction; the larger centre
     wheel turns more slowly and each one wraps only at its own full turn. */
  const reelLoop = createFrameLoop((dt) => {
    if (audio.paused || audio.ended || prefersReduced() || !visible) return false;
    const step = 156 * dt / 1000;
    spin = (spin + step) % 360;
    spinCenter = (spinCenter + step * 0.68) % 360;
    spinRight = (spinRight + step * 0.86) % 360;
    const angles = [spin, spinCenter, spinRight];
    reels.forEach((r, i) => {
      r.style.setProperty('--spin', `${(angles[i] ?? spin).toFixed(1)}deg`);
    });
    tapeFlow = (tapeFlow + step * 0.12) % 13;
    shell.style.setProperty('--tape-flow', `${(-tapeFlow).toFixed(2)}px`);
    shell.style.setProperty('--tape-flow-reverse', `${tapeFlow.toFixed(2)}px`);
    return true;
  });
  const spinReels = () => {
    if (!visible || document.hidden || prefersReduced()) return;
    reelLoop.kick();
  };
  const stopReels = () => reelLoop.stop();

  /* the cassette lives on the homepage only, so a navigation removes its
     nodes while these two loops would keep ticking against them */
  onTeardown(() => {
    stopReels();
    clearInterval(colonTimer);
    audio.pause();
  });

  const sync = () => {
    const playing = !audio.paused && !audio.ended;
    const animate = playing && visible && !document.hidden && !prefersReduced();
    btn.setAttribute('aria-pressed', String(playing));
    btn.setAttribute('aria-label', playing ? '暂停音乐' : '播放音乐');
    shell.classList.toggle('is-playing', playing);
    if (animate) {
      spinReels();
      /* the LED-ish "REC" dot next to the counter blinks while playing */
      if (!colonTimer) {
        let on = true;
        colonTimer = window.setInterval(() => {
          on = !on;
          shell.style.setProperty('--rec', on ? '1' : '.25');
        }, 620);
      }
    } else {
      stopReels();
      clearInterval(colonTimer);
      colonTimer = 0;
      shell.style.setProperty('--rec', '1');
    }
  };

  const play = () => {
    void audio.play().catch(() => {
      /* autoplay policies — the user can try again */
    });
  };

  const step = (dir: number) => {
    const wasPlaying = !audio.paused && !audio.ended;
    index = (index + dir + tracks.length) % tracks.length;
    paintTrack();
    if (wasPlaying) play();
  };

  listen(btn, 'click', () => {
    if (audio.paused) play();
    else audio.pause();
  });
  if (prevBtn) listen(prevBtn, 'click', () => step(-1));
  if (nextBtn) listen(nextBtn, 'click', () => step(1));

  listen(audio, 'play', sync);
  listen(audio, 'pause', sync);
  listen(audio, 'ended', () => {
    /* a cassette auto-reverses: roll on to the next track */
    index = (index + 1) % tracks.length;
    paintTrack();
    play();
  });
  listen(document, 'visibilitychange', sync);
  listen(motionPreference, 'change', sync);

  if ('IntersectionObserver' in window) {
    const io = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      sync();
    });
    io.observe(shell);
    onTeardown(() => io.disconnect());
  }

  paintTrack();
  sync();
}

/* ------------------------------------------------------------------ *
 * 8b. sticky note — the TODO list drifts down, holds, drifts back up
 * ------------------------------------------------------------------ */

function initNoteScroll() {
  const view = document.querySelector<HTMLElement>('[data-note-view]');
  const list = document.querySelector<HTMLElement>('[data-note-list]');
  if (!view || !list || list.children.length < 2) return;

  const SPEED = 31;     /* px per second */
  const HOLD = 1400;    /* ms parked at each end */

  let offset = 0;
  let dir = 1;
  let hold = HOLD;
  let hovering = false;
  let visible = true;
  let limit = 0;

  const measure = () => {
    limit = Math.max(0, list.scrollHeight - view.clientHeight);
    offset = Math.min(view.scrollTop, limit);
  };

  const loop = createFrameLoop((dt) => {
    if (limit <= 0 || hovering || !visible || prefersReduced()) return false;
    if (hold > 0) {
      hold -= dt;
      return true;
    }

    offset += dir * SPEED * dt / 1000;
    if (offset >= limit) {
      offset = limit;
      dir = -1;
      hold = HOLD;
    } else if (offset <= 0) {
      offset = 0;
      dir = 1;
      hold = HOLD;
    }
    view.scrollTop = offset;
    return true;
  });

  const kick = () => {
    if (hovering || !visible || document.hidden || prefersReduced()) return;
    measure();
    if (limit > 0) loop.kick();
  };
  const stop = () => loop.stop();
  const syncFromScroll = () => { offset = view.scrollTop; };

  listen(view, 'pointerenter', () => { hovering = true; stop(); });
  listen(view, 'pointerleave', () => {
    hovering = false;
    syncFromScroll();
    kick();
  });
  listen(view, 'focusin', () => { hovering = true; stop(); });
  listen(view, 'focusout', () => {
    hovering = false;
    syncFromScroll();
    kick();
  });
  listen(view, 'touchstart', () => { hovering = true; stop(); }, { passive: true });
  listen(view, 'touchend', () => {
    hovering = false;
    syncFromScroll();
    kick();
  }, { passive: true });
  listen(document, 'visibilitychange', () => document.hidden ? stop() : kick());
  listen(motionPreference, 'change', () => prefersReduced() ? stop() : kick());

  if ('IntersectionObserver' in window) {
    const io = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      if (visible) kick();
      else stop();
    });
    io.observe(view);
    onTeardown(() => io.disconnect());
  }

  if ('ResizeObserver' in window) {
    const ro = new ResizeObserver(() => { measure(); kick(); });
    ro.observe(view);
    ro.observe(list);
    onTeardown(() => ro.disconnect());
  } else {
    listen(window, 'resize', kick, { passive: true });
  }

  /* Reduced motion leaves a normal, manually scrollable list. */
  measure();
  later(kick, 1200);
}
/* ------------------------------------------------------------------ *
 * 9. progress bars — width written from data-value
 * ------------------------------------------------------------------ */

function initBars() {
  const bars = Array.from(document.querySelectorAll<HTMLElement>('[data-bar]'));
  if (!bars.length) return;

  const animations: Animation[] = [];
  bars.forEach((el) => {
    const target = `scaleX(${clamp(Number(el.dataset.bar || 0) / 100)})`;
    el.style.transform = target;
    if (prefersReduced() || isNav()) return;
    animations.push(el.animate(
      [{ transform: 'scaleX(0)' }, { transform: target }],
      {
        duration: motionMs('--dur-slow', 520),
        delay: 120,
        easing: 'cubic-bezier(.22,1,.36,1)',
        fill: 'backwards',
      }
    ));
  });
  onTeardown(() => animations.forEach((animation) => animation.cancel()));
  listen(motionPreference, 'change', () => {
    if (prefersReduced()) animations.forEach((animation) => animation.cancel());
  });
}

/* ------------------------------------------------------------------ */

/**
 * Every initialiser is registered rather than called, because a client-side
 * navigation swaps the DOM under a live document: the ones whose target is
 * absent on the new page simply return, and the ones that do bind are undone
 * before the next swap. `bootPage()` runs them for the first page and again
 * after every navigation.
 *
 * The three that are device- or document-scoped rather than page-scoped —
 * the pointer, the finger and the gyroscope — guard themselves and keep
 * running across navigations, so the aim vector never resets mid-session.
 */
register('motion:pointer', initPointerAim);
register('motion:touch', initTouchAim);
register('motion:gyro', initGyro);
register('motion:parallax', initParallax);
register('motion:tilt', initTilt);
register('motion:hero', initHeroIn);
register('motion:reveal', initReveal);
register('motion:clock', initClock);
register('motion:quote', initQuote);
register('motion:intro', initIntro);
register('motion:tape', initTape);
register('motion:note', initNoteScroll);
register('motion:bars', initBars);

bootPage();