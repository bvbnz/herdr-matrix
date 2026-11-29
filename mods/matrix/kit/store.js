// The Matrix mod's data hub.
//
// Every view of the mod is a copy of the same module, so they share this
// store. One background loop (started by the first view, ended a little after
// the last one closes) runs the helpers and keeps:
//
//   feed:   per-terminal Claude Code sessions from helpers/feed.py, keyed by
//           terminal address, and the week's ledger;
//   usage:  Claude Code and Codex limits from helpers/usage.py;
//   alerts: what changed for the person, for sounds, the Dock badge, the
//           window title and phone pushes.
//
// A view calls `attach(this, cx)` in init and `detach(this)` in close, and
// redraws whenever the store changes (`attach` does that for it).

import {
  exec, terminals, agents, focused, appHome, home, checking, shared, setShared, readTextFile, writeTextFile,
  notify, setBadge, setWindowTitle, playSound,
} from "herdr";
import { setReduceMotion } from "./rain.js";
import { runPython, isMac } from "./platform.js";
import { power } from "./power.js";
import { stepRepoHomes } from "./repo-home.js";

const FEED_FAST_MS = 2000;
const FEED_SLOW_MS = 6000;
// In the Saver and Still power modes the feed runs less often: each run
// starts Python, which costs battery outside Herdr's own CPU figure.
const SAVER_FAST_MS = 5000;
const SAVER_SLOW_MS = 10_000;
const WEEK_MS = 60_000;
const USAGE_MS = 120_000;
const SOUND_GAP_MS = 10_000;

const S = {
  feed: { sessions: {}, week: null, at: 0, error: null },
  usage: { claude: null, codex: null, at: 0, loading: false },
  version: 0,
  waiters: [],
  views: new Set(),
  loop: null,
  lastFeed: 0,
  lastWeek: 0,
  lastUsage: 0,
  feedBusy: false,
  feedSince: 0,
  usageBusy: false,
  usageSince: 0,
  lastError: null,
  wantUsage: false,
  wantFeed: false,
  idleSince: 0,
  // Alerts
  statuses: new Map(),
  seenErrors: new Map(),
  limitLevel: new Map(),
  soundAt: 0,
  badge: null,
  title: null,
  events: [], // newest last: {at, kind, address, text}
};

export const store = S;

/** The mod's own data folder. */
export function dataDir() {
  return `${appHome()}/data/matrix`;
}

/** The mod's own folder. */
export function modDir() {
  return `${appHome()}/mods/matrix`;
}

function bump() {
  S.version += 1;
  const w = S.waiters;
  S.waiters = [];
  for (const resolve of w) resolve(S.version);
}

/** Resolves the next time the store changes. */
export function changed() {
  return new Promise((resolve) => S.waiters.push(resolve));
}

/**
 * Joins a view to the store: starts the loop if it is not running and
 * redraws the view on every change. Call from init.
 */
export function attach(view, cx) {
  if (checking()) return;
  S.views.add(view);
  cx.spawn(async (cx) => {
    for (;;) {
      await changed();
      cx.notify();
    }
  });
  if (!S.loop) startLoop(cx);
}

/**
 * Restarts the loop if it has stopped beating (it ended with an error, or a
 * reload took its task). The HUD calls this from its timer.
 */
export function ensureLoop(cx) {
  if (checking()) return;
  if (!S.loop || (S.beatAt && Date.now() - S.beatAt > 15_000)) {
    S.loop = null;
    startLoop(cx);
  }
}

/** Call from the view's close(). */
export function detach(view) {
  S.views.delete(view);
  if (S.views.size === 0) S.idleSince = Date.now();
}

/** Asks for fresh limits now (the refresh button). */
export function refreshUsage() {
  S.wantUsage = true;
  S.forceUsage = true;
}

/** Asks for a fresh feed now. */
export function refreshFeed() {
  S.wantFeed = true;
}

// A run that never came back counts as over after these: the helper's own
// time limit and a margin. Herdr can drop a task mid-run (on a layout switch),
// and then its busy flag would never clear.
const FEED_STUCK_MS = 130_000;
const USAGE_STUCK_MS = 90_000;
let loopGen = 0; // which loop is the live one

function startLoop(cx) {
  const mine = ++loopGen;
  S.loop = true;
  S.startedAt = Date.now();
  S.beatAt = Date.now();
  cx.spawn(async (cx) => {
    // macOS keeps the "Reduce motion" setting where `defaults` reads it.
    // Linux desktops have no one place for it, so there the Motion setting rules.
    if (isMac()) {
      try {
        const rm = await exec("defaults", ["read", "com.apple.universalaccess", "reduceMotion"], { timeout: 3000 });
        setReduceMotion(rm.stdout.trim() === "1");
      } catch (_e) {
        setReduceMotion(false);
      }
    }
    try {
      await exec("mkdir", ["-p", dataDir()], { timeout: 3000 });
    } catch (_e) { /* the feed reports it */ }
    let beat = 0;
    for (;;) {
      if (mine !== loopGen) return; // a newer loop has taken over
      const now = Date.now();
      if (S.views.size === 0 && S.idleSince > 0 && now - S.idleSince > 15_000) break;
      // One failed step never stops the loop: it is noted and the loop goes on.
      try {
        const busy = agents().some((a) => a.status === "working");
        const saving = power() === "saver" || power() === "still";
        const every = saving ? (busy ? SAVER_FAST_MS : SAVER_SLOW_MS) : busy ? FEED_FAST_MS : FEED_SLOW_MS;
        const due = S.wantFeed || now - S.lastFeed >= every;
        // The week starts at the weekly limit's reset, so wait for the limits
        // (at most a minute) before the first ledger.
        const weekReady = Boolean(S.usage.claude) || now - S.startedAt > 60_000;
        const feedFree = !S.feedBusy || now - S.feedSince > FEED_STUCK_MS;
        const usageFree = !S.usageBusy || now - S.usageSince > USAGE_STUCK_MS;
        if (due && feedFree) await runFeed(weekReady && now - S.lastWeek >= WEEK_MS);
        if ((S.wantUsage || now - S.lastUsage >= USAGE_MS) && usageFree) runUsage(cx);
        watchAlerts();
        stepRepoHomes(cx, sessionFor, claudeDir);
        if (S.eventsChanged) {
          S.eventsChanged = false;
          bump();
        }
        S.loopError = null;
      } catch (e) {
        S.loopError = String(e?.stack ?? e?.message ?? e).slice(0, 600);
      }
      S.beatAt = Date.now();
      // A heartbeat for debugging: what the loop last did, every 30 seconds.
      if (beat++ % 30 === 0) writeStatus();
      await cx.sleep(1000);
    }
    if (mine === loopGen) S.loop = null;
  }, { owner: null });
}

let statusText = undefined;
async function writeStatus() {
  const path = `${dataDir()}/store-status.json`;
  const text = JSON.stringify({
    at: Date.now(), views: S.views.size, lastFeed: S.lastFeed, feedError: S.feed.error, loopError: S.loopError ?? null,
    sessions: Object.keys(S.feed.sessions).length, usageAt: S.usage.at, lastWeek: S.lastWeek,
  });
  try {
    if (statusText === undefined) statusText = await readTextFile(path);
    await writeTextFile(path, text, statusText);
    statusText = text;
  } catch (_e) {
    statusText = undefined;
  }
}

/** The live Claude Code terminals on this computer: { address, pid, cwd, argv }. */
export function claudeTerminals() {
  const list = [];
  for (const t of terminals()) {
    if (String(t.address).includes("/")) continue; // another machine: its files are not here
    if (t.state && t.state !== "live") continue;
    const fg = t.foreground ?? {};
    const argv = fg.argv ?? [];
    const app = t.report?.app ?? (t.status && typeof t.status === "object" ? t.status.app : null);
    const isClaude = app === "claude-code" || t.program?.key === "claude" || /(^|\/)claude$/.test(argv[0] ?? "");
    if (!isClaude || !fg.pid) continue;
    list.push({ address: t.address, pid: fg.pid, cwd: fg.cwd ?? t.cwd, argv: argv.slice(0, 400) });
  }
  return list;
}

function weekStart() {
  const weekly = limits().find((l) => l.kind === "weekly_all" || l.kind === "seven_day");
  if (weekly?.resetsAt) {
    const reset = new Date(weekly.resetsAt).getTime();
    if (!Number.isNaN(reset)) return reset - 7 * 86_400_000;
  }
  return Date.now() - 7 * 86_400_000;
}

async function runFeed(week) {
  S.feedBusy = true;
  S.feedSince = Date.now();
  S.wantFeed = false;
  try {
    const req = { terminals: claudeTerminals(), cache: `${dataDir()}/feed-cache.json`, week, weekStart: weekStart(), lintScript: shared("matrix.lintScript") || "" };
    const r = await runPython(`${modDir()}/helpers/feed.py`, [JSON.stringify(req)], { timeout: 120_000 });
    if (r.code === 0 && r.stdout.trim()) {
      if (week) S.lastWeek = Date.now();
      // Most runs find nothing new. Then no view needs to draw again.
      if (r.stdout === S.feedText && !S.feed.error) {
        S.lastFeed = Date.now();
        S.feedBusy = false;
        return;
      }
      S.feedText = r.stdout;
      const out = JSON.parse(r.stdout);
      S.feed = { sessions: out.sessions ?? {}, week: out.week ?? S.feed.week, at: Date.now(), error: null };
    } else {
      S.feed = { ...S.feed, error: (r.stderr || "The feed stopped without output.").trim().split("\n").pop() };
    }
  } catch (e) {
    S.feed = { ...S.feed, error: String(e?.message ?? e) };
  }
  S.lastFeed = Date.now();
  S.feedBusy = false;
  // The same error again changes nothing on screen.
  if (S.feed.error && S.feed.error === S.lastError) return;
  S.lastError = S.feed.error;
  bump();
}

function runUsage(cx) {
  S.usageBusy = true;
  S.usageSince = Date.now();
  S.wantUsage = false;
  S.usage = { ...S.usage, loading: true };
  bump();
  cx.spawn(async () => {
    // Every copy of the mod shares one reading on disk, so two windows (or a
    // development copy) never ask the CLIs twice in the same two minutes.
    const cache = `${dataDir()}/usage.json`;
    const forced = S.forceUsage;
    S.forceUsage = false;
    let fresh = null;
    if (!forced) {
      try {
        const old = JSON.parse((await readTextFile(cache)) ?? "null");
        if (old && Date.now() - (old.at ?? 0) < USAGE_MS - 5000) fresh = old;
      } catch (_e) { /* no reading yet */ }
    }
    if (fresh) {
      S.usage = { claude: fresh.claude ?? S.usage.claude, codex: fresh.codex ?? S.usage.codex, at: fresh.at, loading: false };
    } else {
      // Claude first, so its limits show while Codex is still asked.
      const ask = async (which) => {
        try {
          const r = await runPython(`${modDir()}/helpers/usage.py`, [which], { timeout: 40_000 });
          if (r.code !== 0 && !r.stdout) return { installed: true, error: (r.stderr || "The usage helper stopped.").trim().split("\n").pop() };
          return JSON.parse(r.stdout || "{}")[which] ?? null;
        } catch (e) {
          return { installed: true, error: String(e?.message ?? e) };
        }
      };
      const claude = await ask("claude");
      S.usage = { ...S.usage, claude: claude ?? S.usage.claude, at: Date.now(), loading: shared("matrix.codex") === true };
      bump();
      const codex = shared("matrix.codex") === true ? await ask("codex") : null;
      S.usage = { claude: S.usage.claude, codex: codex ?? S.usage.codex, at: Date.now(), loading: false };
      try {
        const old = await readTextFile(cache);
        await writeTextFile(cache, JSON.stringify({ at: S.usage.at, claude: S.usage.claude, codex: S.usage.codex }), old);
      } catch (_e) { /* another copy wrote it first */ }
    }
    S.lastUsage = Date.now();
    S.usageBusy = false;
    bump();
  }, { owner: null });
}

// ---------------------------------------------------------------------------
// Reading the store
// ---------------------------------------------------------------------------

/**
 * Claude Code's own folder: CLAUDE_CONFIG_DIR when it is set (the usage helper
 * reads it), else ~/.claude. Views read sessions and plans from here.
 */
export function claudeDir() {
  return S.usage.claude?.account?.configDir || `${home()}/.claude`;
}

/** The Claude session in a terminal, or null. */
export function sessionFor(address) {
  if (!address) return null;
  const s = S.feed.sessions[address];
  return s && s.turn ? s : null;
}

/** Every Claude session with its terminal's address. */
export function sessions() {
  return Object.entries(S.feed.sessions).filter(([, s]) => s && s.turn).map(([address, s]) => ({ address, ...s }));
}

/**
 * The agent the HUD follows: the focused terminal if it runs an agent, else
 * the agent an agent block shows, else the agent that changed last.
 */
export function followed() {
  const f = focused();
  const list = agents();
  const byAddress = (a) => list.find((x) => x.address === a);
  if (f?.terminal && byAddress(f.terminal)) return byAddress(f.terminal);
  if (f?.agent && byAddress(f.agent)) return byAddress(f.agent);
  const inTab = list.filter((a) => a.tab === f?.tab);
  if (inTab.length) return inTab.sort((a, b) => b.seq - a.seq)[0];
  return list.slice().sort((a, b) => b.seq - a.seq)[0] ?? null;
}

const LIMIT_NAMES = {
  five_hour: "5-hour",
  seven_day: "Weekly",
  weekly_all: "Weekly",
  seven_day_opus: "Opus weekly",
  seven_day_sonnet: "Sonnet weekly",
};

/**
 * Claude Code's limits as one list: { kind, name, percent, resetsAt,
 * severity }. The week first, then each model's own week, then 5 hours.
 */
export function limits() {
  const c = S.usage.claude;
  if (!c || !c.limits) return [];
  const out = [];
  for (const l of c.limits) {
    if (l.percent === null || l.percent === undefined) continue;
    let name = LIMIT_NAMES[l.kind] ?? l.kind;
    if (l.kind === "weekly_scoped") {
      const model = l.scope?.model?.display_name ?? l.scope?.model?.id;
      const surface = l.scope?.surface;
      name = `${model ?? surface ?? "Scoped"} weekly`;
    }
    out.push({ kind: l.kind, name, percent: l.percent, resetsAt: l.resetsAt, severity: l.severity, active: l.active });
  }
  const five = c.named?.five_hour;
  if (five?.percent !== undefined && five?.percent !== null && !out.some((l) => l.kind === "five_hour")) {
    out.push({ kind: "five_hour", name: "5-hour", percent: five.percent, resetsAt: five.resetsAt });
  }
  const rank = (k) => (k === "weekly_all" || k === "seven_day" ? 0 : k.startsWith("five") ? 2 : 1);
  return out.sort((a, b) => rank(a.kind) - rank(b.kind));
}

/** The Codex limits, if Codex answered. */
export function codexLimits() {
  return S.usage.codex?.limits ?? [];
}

/** The account the limits belong to. */
export function account() {
  return S.usage.claude?.account ?? null;
}

/** The week's ledger: { byModel, cost, agentsCost, sessions, since }. */
export function week() {
  return S.feed.week;
}

/** Recent alert events, newest first. */
export function events() {
  return S.events.slice().reverse();
}

function addEvent(kind, address, text) {
  S.eventsChanged = true;
  S.events.push({ at: Date.now(), kind, address, text });
  if (S.events.length > 60) S.events.splice(0, S.events.length - 60);
}

// ---------------------------------------------------------------------------
// Alerts
// ---------------------------------------------------------------------------

/** The person's alert settings. */
export function alertSettings() {
  const a = shared("matrix.alerts") ?? {};
  return {
    sounds: a.sounds !== false,
    badge: a.badge !== false,
    title: a.title !== false,
    ntfy: { server: a.ntfy?.server || "https://ntfy.sh", topic: a.ntfy?.topic || "" },
    telegram: { token: a.telegram?.token || "", chat: a.telegram?.chat || "" },
    push: { blocked: a.push?.blocked !== false, done: a.push?.done === true, failed: a.push?.failed !== false, limit: a.push?.limit !== false },
  };
}

export function setAlertSettings(next) {
  setShared("matrix.alerts", { ...(shared("matrix.alerts") ?? {}), ...next });
}

function sound(name) {
  const now = Date.now();
  if (!alertSettings().sounds || now - S.soundAt < SOUND_GAP_MS) return;
  S.soundAt = now;
  playSound(`mods/matrix/sounds/${name}.mp3`);
}

/** Sends a push to the phone, through ntfy and Telegram where set up. */
export async function push(title, body) {
  const a = alertSettings();
  const jobs = [];
  if (a.ntfy.topic) {
    jobs.push(fetch(`${a.ntfy.server.replace(/\/$/, "")}/${encodeURIComponent(a.ntfy.topic)}`, {
      method: "POST", headers: { Title: title, Tags: "green_square" }, body: body || title,
    }).catch(() => null));
  }
  if (a.telegram.token && a.telegram.chat) {
    jobs.push(fetch(`https://api.telegram.org/bot${a.telegram.token}/sendMessage`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: a.telegram.chat, text: `${title}\n${body ?? ""}`.trim() }),
    }).catch(() => null));
  }
  await Promise.all(jobs);
  return jobs.length;
}

function isMatrixShown() {
  return shared("layout") === "matrix";
}

function watchAlerts() {
  const list = agents();
  const a = alertSettings();
  const seen = new Set();
  for (const ag of list) {
    seen.add(ag.address);
    const was = S.statuses.get(ag.address);
    S.statuses.set(ag.address, ag.status);
    if (was === undefined || was === ag.status) continue;
    const where = `${ag.space_name} · ${ag.tab_name}`;
    if (ag.status === "blocked") {
      const asking = sessionFor(ag.address)?.asking;
      addEvent("blocked", ag.address, asking ? `${where} asks a question` : `${where} needs your permission`);
      if (a.push.blocked) push(asking ? "An agent asks you a question" : "An agent needs your permission", where);
    } else if (ag.status === "done" || (was === "working" && ag.status === "idle")) {
      addEvent("done", ag.address, `${where} finished its turn`);
      if (a.push.done) push("An agent finished", where);
    }
  }
  for (const k of [...S.statuses.keys()]) if (!seen.has(k)) S.statuses.delete(k);

  // Failures the feed saw: an API error in a session, or a subagent that failed.
  for (const [address, s] of Object.entries(S.feed.sessions)) {
    if (!s?.turn) continue;
    const marks = [];
    if (s.errorAt) marks.push([`${address}:err`, s.errorAt, "A Claude request failed"]);
    for (const sub of s.subagents ?? []) {
      if (sub.status === "failed") marks.push([`${address}:${sub.id}`, sub.endedAt ?? 1, `Agent failed: ${sub.description || sub.type}`]);
    }
    for (const [key, at, text] of marks) {
      const before = S.seenErrors.get(key);
      S.seenErrors.set(key, at);
      if (before === undefined) continue; // first sight: not news
      if (at && at !== before) {
        addEvent("failed", address, text);
        if (isMatrixShown()) {
          sound("failed");
          notify({ title: text, body: s.name ?? address, level: "error", action: { name: "agent.focus", args: { terminal: address } } });
        }
        if (a.push.failed) push(text, s.name ?? address);
      }
    }
  }

  // Limits crossing 85% and 95%.
  for (const l of limits()) {
    const level = l.percent >= 95 ? 2 : l.percent >= 85 ? 1 : 0;
    const before = S.limitLevel.get(l.kind);
    S.limitLevel.set(l.kind, level);
    if (before === undefined || level <= before) continue;
    const text = `${l.name} limit at ${Math.round(l.percent)}%`;
    addEvent("limit", null, text);
    if (isMatrixShown()) {
      sound("needs-you");
      notify({ title: text, body: l.resetsAt ? `It resets ${new Date(l.resetsAt).toLocaleString()}` : undefined, level: level === 2 ? "error" : "warning" });
    }
    if (a.push.limit) push(text, "");
  }

  // The Dock badge and the window title say how many agents need you.
  const need = list.filter((x) => x.status === "blocked").length;
  if (isMatrixShown()) {
    const badge = a.badge && need > 0 ? String(need) : null;
    if (badge !== S.badge) {
      S.badge = badge;
      setBadge(badge);
    }
    const title = a.title && need > 0 ? `Herdr · ${need} ${need === 1 ? "agent needs" : "agents need"} you` : null;
    if (title !== S.title) {
      S.title = title;
      setWindowTitle(title);
    }
  }
}

/** The person's home folder, for writing paths with ~. */
export function homeDir() {
  return home();
}
