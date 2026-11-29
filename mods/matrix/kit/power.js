// Power modes: how much the Matrix layout moves, traded against CPU and battery.
//
// - Full: Smith at 24 frames a second while a gesture starts or ends, the rain
//   at 12 steps a second, and the rain behind the chat window moving.
// - Balanced: Smith at 12 frames a second throughout. The rain behind the chat
//   window holds still.
// - Saver: Smith at 6 frames a second and the rain at 6 steps a second, at the
//   same speed as before. Agent logos stop dancing, and the HUD's data refreshes
//   every 5 seconds while an agent works (every 10 when idle).
// - Still: nothing moves. Smith holds one pose for each status. Data refreshes
//   as in Saver.
//
// With "On battery, use Saver" on (the default), Full and Balanced drop to
// Saver while the computer runs on battery. The power source is checked once a
// minute: `pmset -g batt` on macOS, /sys/class/power_supply on Linux.

import { shared, setShared, exec, checking } from "herdr";
import { platform } from "./platform.js";

export const POWERS = ["full", "balanced", "saver", "still"];
export const POWER_NAMES = { full: "Full", balanced: "Balanced", saver: "Saver", still: "Still" };

/** The mode the person chose. Before this setting, Motion (full, calm, still) did the job. */
export function chosenPower() {
  const p = shared("matrix.power");
  if (POWERS.includes(p)) return p;
  const m = shared("matrix.motion");
  return m === "still" ? "still" : m === "calm" ? "balanced" : "full";
}

export function setPower(p) {
  if (!POWERS.includes(p)) return;
  setShared("matrix.power", p);
  cacheAt = 0;
}

/** The next mode, as the HUD's power button steps it: full, balanced, saver, still, full. */
export function nextPower(p) {
  return POWERS[(POWERS.indexOf(p) + 1) % POWERS.length];
}

/** Whether Full and Balanced drop to Saver on battery. On unless turned off. */
export function batterySaver() {
  return shared("matrix.batterySaver") !== false;
}

export function setBatterySaver(on) {
  setShared("matrix.batterySaver", Boolean(on));
  cacheAt = 0;
}

let onBattery = false;
let checkedAt = 0;
let busy = false;
let cacheAt = 0;
let cache = "full";

/** True while the computer runs on battery, as last checked. */
export function onBatteryNow() {
  return onBattery;
}

/** The mode in effect now. Read at most twice a second. */
export function power() {
  const now = Date.now();
  if (now - cacheAt > 500) {
    cacheAt = now;
    const chosen = chosenPower();
    cache = onBattery && batterySaver() && (chosen === "full" || chosen === "balanced") ? "saver" : chosen;
  }
  return cache;
}

/** True when the battery setting has moved the mode from the one chosen. */
export function batteryOverride() {
  return power() !== chosenPower();
}

/** Checks the power source at most once a minute. Call it from a view's timer. */
export function watchBattery(cx) {
  if (busy || checking() || Date.now() - checkedAt < 60_000) return;
  busy = true;
  checkedAt = Date.now();
  cx.spawn(async () => {
    try {
      onBattery = await readBattery();
      cacheAt = 0;
    } catch (_e) {
      onBattery = false;
    } finally {
      busy = false;
    }
  });
}

async function readBattery() {
  const os = platform();
  if (os === "macos") {
    const r = await exec("pmset", ["-g", "batt"], { timeout: 5000 });
    return r.code === 0 && /'Battery Power'/.test(r.stdout ?? "");
  }
  if (os === "linux") {
    // On battery when the computer has a mains supply and none is online.
    // A desktop with no battery has no mains entry here, so it never counts.
    const script = 'for d in /sys/class/power_supply/*; do [ "$(cat "$d/type" 2>/dev/null)" = Mains ] && cat "$d/online" 2>/dev/null; done';
    const r = await exec("sh", ["-c", script], { timeout: 5000 });
    const lines = (r.stdout ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
    return lines.length > 0 && !lines.includes("1");
  }
  return false;
}
