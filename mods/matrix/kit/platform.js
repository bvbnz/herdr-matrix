// What differs between macOS and Linux, in one place: opening a link or a
// file, and starting Python. Every view uses these instead of calling `open`
// or `python3` itself. Windows isn't supported yet.

import { exec, window as appWindow } from "herdr";

/** "macos", "linux" or "windows", as Herdr reports it. */
export function platform() {
  try {
    return appWindow()?.platform ?? "macos";
  } catch (_e) {
    return "macos";
  }
}

export function isMac() {
  return platform() === "macos";
}

/** Opens a web address in the default browser. Resolves true when it opened. */
export async function openUrl(url) {
  try {
    const r = await exec(isMac() ? "open" : "xdg-open", [String(url)], { timeout: 10_000 });
    return r.code === 0;
  } catch (_e) {
    return false;
  }
}

/**
 * Opens a file or folder in its default app. With `text`, a file opens in the
 * default text editor on macOS; Linux has no such switch, so it opens as usual.
 */
export async function openPath(path, { text = false } = {}) {
  try {
    const args = isMac() && text ? ["-t", String(path)] : [String(path)];
    const r = await exec(isMac() ? "open" : "xdg-open", args, { timeout: 10_000 });
    return r.code === 0;
  } catch (_e) {
    return false;
  }
}

export const PYTHON_MISSING = "Matrix needs Python 3.9 or newer. To use this panel, install Python 3, then restart Herdr.";

// The command that worked last time: python3 on almost every Mac and Linux,
// python where only that name exists.
let python = null;

/**
 * Runs a helper script with Python in isolated mode (`python -I script ...args`).
 * Tries python3, then python. When neither starts, it resolves to
 * `{ code: 127, stdout: "", stderr: PYTHON_MISSING }` rather than throwing.
 */
export async function runPython(script, args = [], options = {}) {
  const tries = python ? [python] : ["python3", "python"];
  for (const cmd of tries) {
    try {
      const r = await exec(cmd, ["-I", script, ...args], options);
      // 127: the shell's "command not found". Anything else means Python ran.
      if (r.code === 127 && !python) continue;
      python = cmd;
      return r;
    } catch (e) {
      if (python) return { code: 1, stdout: "", stderr: String(e?.message ?? e) };
    }
  }
  return { code: 127, stdout: "", stderr: PYTHON_MISSING };
}
