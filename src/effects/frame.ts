/**
 * frame.ts — one paint-aligned loop for every continuous visual effect.
 * Tasks stay registered only while they have visible work to do.
 */

export type FrameTask = (dt: number, now: number) => boolean | void;

const tasks = new Set<FrameTask>();
let frame = 0;
let previous = 0;

const sync = () => {
  if (document.hidden || tasks.size === 0) {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    previous = 0;
    return;
  }
  if (!frame) frame = requestAnimationFrame(run);
};

const run = (now: number) => {
  frame = 0;
  const dt = previous ? Math.min(50, now - previous) : 1000 / 60;
  previous = now;

  for (const task of [...tasks]) {
    if (task(dt, now) === false) tasks.delete(task);
  }
  sync();
};

/** Add a task and return its idempotent stop function. */
export function addFrameTask(task: FrameTask) {
  tasks.add(task);
  sync();
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    tasks.delete(task);
    sync();
  };
}

/** Frame-rate independent equivalent of a per-60fps lerp factor. */
export const frameLerp = (factor: number, dt: number) =>
  1 - Math.pow(1 - factor, dt / (1000 / 60));

document.addEventListener('visibilitychange', sync);
