// One clock for everything that moves: Smith, the rain fields, the sentinels
// and the dancing logos.
//
// Each redraw of a view makes Herdr repaint the whole window. Views on their
// own timers would each cause their own repaints. On one clock they all step
// in the same turn, so the window repaints at most once a frame.
//
// The clock runs at 24 frames a second, the rate Smith was filmed at. Smith
// steps every frame; the rain and the sentinels every second frame (12 a
// second); the logos every fourth. The power mode (kit/power.js) slows or
// stops them: Saver doubles every spacing, and Still stops the clock. The
// clock also stops while Herdr isn't the active app.

import { window as appWindow } from "herdr";
import { power } from "./power.js";

export const FPS = 24;
export const FRAME_MS = 1000 / FPS;
/** A step of the rain and the sentinels: two frames. */
export const TICK_MS = FRAME_MS * 2;

let waiters = []; // { resolve, due, last }
let running = false;
let n = 0;
let gen = 0;  // which loop is the live one
let beat = 0; // when the live loop last woke

/** The clock's frame count, for views that keep in step with the others. */
export function frameCount() {
  return n;
}

/** Kept for older callers: the power mode as the old Motion setting (full, calm or still). */
export function motion() {
  const p = power();
  return p === "still" ? "still" : p === "saver" ? "calm" : "full";
}

/**
 * Starts the clock, or starts it again if its loop has stopped. A loop can
 * stop without saying so: when Herdr switches to a layout without this mod
 * and back, the old loop's task is dropped. The HUD calls this from its own
 * timer, so a stopped clock starts again within a quarter of a second.
 */
export function keepClock(cx) {
  ensure(cx);
}

function ensure(cx) {
  if (running && Date.now() - beat < 1500) return;
  const mine = ++gen;
  running = true;
  beat = Date.now();
  cx.spawn(async (cx) => {
    try {
      let start = Date.now();
      let k = 0;
      for (;;) {
        if (mine !== gen) return; // a newer loop has taken over
        beat = Date.now();
        k += 1;
        let wait = start + k * FRAME_MS - Date.now();
        if (wait < -500) {
          // Asleep or stalled: start counting again from now.
          start = Date.now();
          k = 0;
          wait = FRAME_MS;
        }
        await cx.sleep(Math.max(1, Math.round(wait)));
        n += 1;
        if (waiters.length === 0) continue;
        // Still, or another app in front: one quiet step a second, so a
        // changed setting still applies, and nothing moves.
        const resting = power() === "still" || appWindow()?.active === false;
        if (resting && n % FPS) continue;
        const ready = waiters;
        waiters = [];
        for (const w of ready) {
          if (!resting && n < w.due) waiters.push(w);
          else w.resolve({ moving: !resting, frames: resting ? 0 : n - w.last });
        }
      }
    } finally {
      if (mine === gen) running = false;
    }
  }, { owner: null });
}

/**
 * Runs `step(cx, moving, frames)` on the clock for as long as the view lives.
 * `every` is how many frames apart the steps are (default 2: 12 a second).
 * `moving` is false on a resting step: apply changes, but don't animate.
 * `frames` is how many frames have passed since the last step.
 * `step` returns true when the view should redraw, or "stop" to end the loop
 * (a view that is about to go away, such as a dancer whose agent closed).
 */
export function onTick(cx, step, { every = 2 } = {}) {
  ensure(cx);
  cx.spawn(async (cx) => {
    let last = n;
    let drawn = n;
    for (;;) {
      // Steps land on multiples of their spacing, so views with the same
      // spacing redraw on the same frames and the window repaints once.
      const gap = every * (power() === "saver" ? 2 : 1);
      const due = (Math.floor(n / gap) + 1) * gap;
      const r = await new Promise((resolve) => waiters.push({ resolve, due, last }));
      last = n;
      const result = step(cx, r.moving, r.frames);
      if (result === "stop") return;
      // A view that stays idle never touches its context, so it would never
      // learn that its layout has gone and would wait on the clock forever.
      // It redraws once every 2 seconds anyway, on a frame the rain redraws
      // on, and the redraw of a view that has gone throws and ends the loop.
      if (result || n - drawn >= FPS * 2) {
        drawn = n;
        try {
          cx.notify();
        } catch (_e) {
          return;
        }
      }
    }
  });
}
