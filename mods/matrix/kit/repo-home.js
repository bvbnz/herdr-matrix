// Which folder to ask git about, for an agent's terminal.
//
// Git looks for a repo in the folder it is given and in the folders above
// it, never in the folders below. An agent that starts in a parent folder and
// works in a repo inside it would leave the Git, Review, CI, Worktrees and
// Task map panels empty. So when a terminal's folder isn't in a repo, this
// finds the repo the agent works in, in this order:
//
// 1. The repo of the file the agent changed last, for files under the
//    terminal's folder.
// 2. The repo of the file the agent read last, the same way. Files in hidden
//    folders don't count here: an agent reads its own settings often.
// 3. The one repo in the terminal's folder, one level down, when there is
//    exactly one. Not for the home folder.
//
// Files in Claude Code's own folder never count. The store's loop does the
// looking (`stepRepoHomes`), so `repoHome` answers at once from what is known.

import { exec, home } from "herdr";

const RETRY_MS = 15_000;  // look again while no repo is found
const KEEP_MS = 60_000;   // look again after a find: the agent may move on
const IDLE_MS = 10_000;   // nobody asked for this long: stop looking
const DROP_MS = 300_000;  // nobody asked for this long: forget it
const BUSY_MS = 45_000;   // a look that never came back counts as over
const TRIES = 8;          // folders to ask git about in one look

const homes = new Map();  // key -> { cwd, address, dir, many, inRepo, at, used }
const roots = new Map();  // folder -> { root, at }
let lookingAt = 0;

const keyOf = (cwd, address) => `${address ?? ""}\n${cwd}`;
const isRemote = (address) => String(address ?? "").includes("/");
const trim = (dir) => (dir.length > 1 ? dir.replace(/\/+$/, "") : dir);
const under = (root, path) => path === root || path.startsWith(root === "/" ? "/" : `${root}/`);
const parent = (path) => path.slice(0, path.lastIndexOf("/"));

/**
 * The folder to ask git about for the terminal at `address` in `cwd`: `cwd`
 * itself when it is in a repo or nothing better is known, else the repo the
 * agent works in. Terminals on another machine keep their own folder.
 */
export function repoHome(cwd, address = null) {
  if (!cwd || isRemote(address) || !String(cwd).startsWith("/")) return cwd ?? null;
  const at = trim(String(cwd));
  const key = keyOf(at, address);
  let h = homes.get(key);
  if (!h) {
    h = { cwd: at, address, dir: null, many: [], inRepo: false, at: 0, used: 0 };
    homes.set(key, h);
  }
  h.used = Date.now();
  return h.dir ?? cwd;
}

/** True until the first look for this terminal has finished. */
export function repoHomePending(cwd, address = null) {
  if (!cwd || isRemote(address)) return false;
  const h = homes.get(keyOf(trim(String(cwd)), address));
  return Boolean(h) && h.at === 0;
}

/** The repos in the terminal's folder, by folder name, when it holds several and none is followed. */
export function repoHomeChoices(cwd, address = null) {
  if (!cwd || isRemote(address)) return [];
  return homes.get(keyOf(trim(String(cwd)), address))?.many ?? [];
}

/**
 * One step of the looking, from the store's loop: at most one terminal a
 * step. `sessionFor(address)` gives the agent's session (for its files) and
 * `claudeDir()` Claude Code's own folder.
 */
export function stepRepoHomes(cx, sessionFor, claudeDir) {
  const now = Date.now();
  if (now - lookingAt < BUSY_MS) return;
  let due = null;
  for (const [key, h] of homes) {
    if (now - h.used > DROP_MS) {
      homes.delete(key);
      continue;
    }
    if (now - h.used > IDLE_MS) continue;
    const wait = h.at === 0 ? 0 : h.dir || h.inRepo ? KEEP_MS : RETRY_MS;
    if (now - h.at >= wait && (!due || h.at < due.at)) due = h;
  }
  if (!due) return;
  lookingAt = now;
  cx.spawn(async () => {
    try {
      await look(due, sessionFor(due.address), claudeDir());
    } catch (_e) {
      // The next look tries again.
    } finally {
      due.at = Date.now();
      lookingAt = 0;
    }
  }, { owner: null });
}

/** The root of the repo a folder is in, or null. Remembered for a short time. */
async function rootOf(dir) {
  if (!dir || !dir.startsWith("/")) return null;
  const hit = roots.get(dir);
  if (hit && Date.now() - hit.at < (hit.root ? KEEP_MS : RETRY_MS)) return hit.root;
  let root = null;
  try {
    const r = await exec("git", ["-C", dir, "rev-parse", "--show-toplevel"], { timeout: 4000 });
    if (r.code === 0) root = r.stdout.trim() || null;
  } catch (_e) {
    root = null;
  }
  if (roots.size > 200) roots.clear();
  roots.set(dir, { root, at: Date.now() });
  return root;
}

/** The repos one level down from a folder. */
async function childRepos(cwd) {
  if (cwd === "/" || cwd === trim(home() ?? "")) return [];
  try {
    const r = await exec("find", [cwd, "-maxdepth", "2", "-name", ".git", "-not", "-path", "*/node_modules/*"], { timeout: 4000 });
    const dirs = (r.stdout ?? "").split("\n").filter(Boolean).map(parent).filter((d) => d && d !== cwd);
    return [...new Set(dirs)].sort();
  } catch (_e) {
    return [];
  }
}

async function look(h, session, claude) {
  if (await rootOf(h.cwd)) {
    Object.assign(h, { dir: null, many: [], inRepo: true });
    return;
  }
  h.inRepo = false;
  const own = claude ? trim(String(claude)) : null;
  const counts = (path) => typeof path === "string" && under(h.cwd, path) && !(own && under(own, path));
  const hidden = (path) => parent(path).slice(h.cwd.length).split("/").some((part) => part.startsWith("."));
  const dirs = [];
  const add = (path) => {
    const dir = parent(path);
    if (dir && !dirs.includes(dir)) dirs.push(dir);
  };
  for (const path of session?.files?.changed ?? []) if (counts(path)) add(path);
  for (const path of session?.files?.read ?? []) if (counts(path) && !hidden(path)) add(path);
  for (const dir of dirs.slice(0, TRIES)) {
    const root = await rootOf(dir);
    if (root) {
      Object.assign(h, { dir: root, many: [] });
      return;
    }
  }
  const kids = await childRepos(h.cwd);
  if (kids.length === 1) {
    Object.assign(h, { dir: kids[0], many: [] });
    return;
  }
  // Nothing new points anywhere: keep the repo already followed while it is there.
  if (h.dir && (await rootOf(h.dir))) return;
  Object.assign(h, { dir: null, many: kids.map((d) => d.slice(d.lastIndexOf("/") + 1)) });
}
