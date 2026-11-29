// Automations: scheduled agents. A job is a prompt, a schedule and a folder.
// At each time on its schedule the job starts an agent with the prompt in a
// new space that doesn't take focus, in a fresh git worktree when the job
// asks for one, and posts one notification that shows the space.
//
// Jobs live in data/matrix/automations.json. A 30-second timer checks them
// while the Matrix layout is shown: this panel sits in the console's stack,
// which keeps it alive when another panel is on top. Before a run starts
// anything, it claims its slot by writing the job's next run time through
// writeTextFile's check of the old text, so two copies of the panel never
// start the same slot twice. A run time that passed while nothing was
// checking (Herdr closed, another layout, the Mac asleep) runs once later
// only when the job's catch-up box is ticked; otherwise it's noted as missed.
//
// Two limits keep a schedule from filling the Mac with agents. A schedule
// that can run more often than once every 15 minutes isn't saved and doesn't
// run. And a run whose job's previous run still has its space open is skipped
// and noted in the job's history.

import { div } from "gpui-kit";
import { h_flex, v_flex, InputState, TextareaState, Textarea } from "gpui-base";
import { run, exec, spaces, focused, home, appHome, checking, readTextFile, writeTextFile, notify, pickFolder } from "herdr";
import { C, FONT } from "../kit/theme.js";
import { dataDir } from "../kit/store.js";
import { title, heading, button, muted, tag, empty, scroll, rule, Arm, field } from "../kit/ui.js";
import { moment, brief, tilde, cut, base } from "../kit/format.js";

const TICK_MS = 30_000;
const GRACE_MS = 5 * 60_000; // later than this after its time, a run counts as missed
const HISTORY = 20;
const NOTE_MS = 9000;
const MIN_GAP_MS = 15 * 60_000; // the shortest time allowed between two runs of a job
const GAP_HORIZON_MS = 32 * 86_400_000; // how far ahead the check for that looks

// ---------------------------------------------------------------------------
// Cron: minute, hour, day of the month, month, day of the week
// ---------------------------------------------------------------------------

const FIELDS = [
  { name: "minute", lo: 0, hi: 59 },
  { name: "hour", lo: 0, hi: 23 },
  { name: "day of the month", lo: 1, hi: 31 },
  { name: "month", lo: 1, hi: 12, names: ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"], from: 1 },
  { name: "day of the week", lo: 0, hi: 7, names: ["sun", "mon", "tue", "wed", "thu", "fri", "sat"], from: 0 },
];
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/**
 * Reads a 5-field cron line: `*`, numbers, lists (1,3), ranges (1-5),
 * steps (*\/15, 0-30/10, 5/15) and three-letter month and day names.
 * Returns the sets, or { error } in words.
 */
export function parseCron(line) {
  const parts = String(line ?? "").trim().split(/\s+/).filter(Boolean);
  if (parts.length !== 5) return { error: "A cron line has 5 parts: minute, hour, day of the month, month and day of the week." };
  const sets = [];
  for (let i = 0; i < 5; i++) {
    const f = FIELDS[i];
    const set = new Set();
    const num = (word) => {
      const w = word.toLowerCase();
      const at = f.names ? f.names.indexOf(w) : -1;
      if (at >= 0) return at + f.from;
      return /^\d+$/.test(w) ? Number(w) : Number.NaN;
    };
    for (const piece of parts[i].split(",")) {
      const m = /^(\*|[a-z0-9]+(?:-[a-z0-9]+)?)(?:\/(\d+))?$/i.exec(piece);
      if (!m) return { error: `The ${f.name} part "${parts[i]}" isn't something cron reads.` };
      const step = m[2] === undefined ? 1 : Number(m[2]);
      let a = f.lo;
      let b = f.hi;
      if (m[1] !== "*") {
        const [x, y] = m[1].split("-");
        a = num(x);
        b = y === undefined ? (m[2] === undefined ? a : f.hi) : num(y);
      }
      if (!(step >= 1) || Number.isNaN(a) || Number.isNaN(b) || a < f.lo || b > f.hi || a > b) {
        return { error: `The ${f.name} part "${parts[i]}" is outside ${f.lo} to ${f.hi}.` };
      }
      for (let v = a; v <= b; v += step) set.add(i === 4 && v === 7 ? 0 : v);
    }
    sets.push(set);
  }
  return {
    line: parts.join(" "), parts, minutes: sets[0], hours: sets[1], days: sets[2], months: sets[3], weekdays: sets[4],
    // As cron does: when both day fields are limited, either one matches.
    anyDay: parts[2].startsWith("*"), anyWeekday: parts[4].startsWith("*"),
  };
}

/** The first time on the schedule after `after` (ms), or null. Local time. */
export function nextAfter(cron, after) {
  if (!cron || cron.error) return null;
  const start = new Date(after);
  start.setSeconds(0, 0);
  start.setMinutes(start.getMinutes() + 1);
  const hours = [...cron.hours].sort((a, b) => a - b);
  const minutes = [...cron.minutes].sort((a, b) => a - b);
  for (let d = 0; d < 366 * 8; d++) {
    const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + d);
    if (!cron.months.has(day.getMonth() + 1)) continue;
    const dom = cron.days.has(day.getDate());
    const dow = cron.weekdays.has(day.getDay());
    const ok = cron.anyDay && cron.anyWeekday ? true : cron.anyDay ? dow : cron.anyWeekday ? dom : dom || dow;
    if (!ok) continue;
    for (const h of hours) {
      for (const m of minutes) {
        const t = new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m).getTime();
        if (t >= start.getTime()) return t;
      }
    }
  }
  return null;
}

/**
 * The shortest time between two runs on the schedule, in ms, or null when it
 * runs less than twice. It walks the run times from the first one after
 * `from` over the next 32 days, so a gap that comes only on some days (a
 * Monday, the turn of the month) counts too, and it stops at the first gap
 * shorter than the limit. A schedule gives the same answer each time, so it
 * is kept by its cron line.
 */
const GAPS = new Map();
export function shortestGap(cron, from = Date.now()) {
  if (!cron || cron.error) return null;
  if (GAPS.has(cron.line)) return GAPS.get(cron.line);
  let prev = nextAfter(cron, from);
  const end = prev === null ? 0 : prev + GAP_HORIZON_MS;
  let least = null;
  for (let i = 0; prev !== null && i < 4000; i++) {
    const t = nextAfter(cron, prev);
    if (t === null || t > end) break;
    if (least === null || t - prev < least) least = t - prev;
    if (least < MIN_GAP_MS) break;
    prev = t;
  }
  // Typing a cron line makes a new one at each key, so the store stays small.
  if (GAPS.size > 200) GAPS.clear();
  GAPS.set(cron.line, least);
  return least;
}

/** Whether a schedule can run more often than the limit allows. */
export function tooOften(cron) {
  const gap = shortestGap(cron);
  return gap !== null && gap < MIN_GAP_MS;
}

/** Why a schedule is refused, in words, or null when it is allowed. */
export function oftenError(cron) {
  const gap = shortestGap(cron);
  if (gap === null || gap >= MIN_GAP_MS) return null;
  const mins = Math.max(1, Math.round(gap / 60_000));
  return `A job runs at most once every 15 minutes. This schedule runs as often as every ${mins === 1 ? "minute" : `${mins} minutes`}.`;
}

/**
 * The space the job's most recent run started, when it is still open, else
 * null. A run that was skipped, missed or didn't start has no space, so the
 * most recent run with one counts.
 */
function openRunSpace(job) {
  const last = (job.history ?? []).find((h) => h?.ok && h.space);
  if (!last) return null;
  const sp = spaces().find((s) => s.id === last.space);
  return sp ? { id: sp.id, name: sp.name ?? last.spaceName ?? job.name } : null;
}

const two = (n) => String(n).padStart(2, "0");

/** 9.00am, 2.30pm: the way the rest of the mod writes a time. */
export function clock(h, m) {
  return `${h % 12 === 0 ? 12 : h % 12}.${two(m)}${h < 12 ? "am" : "pm"}`;
}

function listWords(words) {
  return words.length <= 1 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

/** A schedule in words. */
export function describe(line) {
  const c = parseCron(line);
  if (c.error) return "The schedule isn't valid.";
  const [mi, ho, dm, mo, dw] = c.parts;
  const one = (s) => /^\d+$/.test(s);
  if (mo === "*" && dm === "*" && dw === "*" && ho === "*") {
    if (mi === "0") return "Every hour, on the hour";
    if (one(mi)) return `Every hour at ${mi} minutes past`;
    const step = /^\*\/(\d+)$/.exec(mi);
    if (step) return `Every ${step[1]} minutes`;
  }
  if (one(mi) && one(ho) && mo === "*") {
    const at = clock(Number(ho), Number(mi));
    if (dm === "*" && dw === "*") return `Every day at ${at}`;
    if (dm === "*" && (dw === "1-5" || dw.toLowerCase() === "mon-fri")) return `Every weekday at ${at}`;
    if (dm === "*" && (dw === "0,6" || dw === "6,0" || dw.toLowerCase() === "sat,sun")) return `Every weekend day at ${at}`;
    if (dm === "*" && /^[0-7a-z,]+$/i.test(dw)) {
      const days = [...c.weekdays].sort((a, b) => a - b).map((d) => DAY_NAMES[d]);
      return `Every ${listWords(days)} at ${at}`;
    }
    if (one(dm) && dw === "*") return `On day ${dm} of each month at ${at}`;
  }
  return `On the cron schedule ${c.line}`;
}

/** A time typed by a person: 9, 9:00, 9.30, 09:30, 9am, 2.30pm, 14:30. */
export function readTime(textValue) {
  const m = /^\s*(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?\s*$/i.exec(String(textValue ?? ""));
  if (!m) return null;
  let h = Number(m[1]);
  const min = m[2] === undefined ? 0 : Number(m[2]);
  const half = m[3]?.toLowerCase();
  if (half) {
    if (h < 1 || h > 12) return null;
    h = (h % 12) + (half === "pm" ? 12 : 0);
  }
  if (h > 23 || min > 59) return null;
  return { h, m: min };
}

const PRESETS = [
  { key: "hourly", label: "Every hour" },
  { key: "weekdays", label: "Weekdays at 9am" },
  { key: "daily", label: "Every day" },
  { key: "monday", label: "Every Monday" },
  { key: "cron", label: "Cron line" },
];

/** The cron line for a preset and a typed time. */
function presetLine(preset, time, cronText) {
  if (preset === "hourly") return { line: "0 * * * *" };
  if (preset === "weekdays") return { line: "0 9 * * 1-5" };
  if (preset === "daily" || preset === "monday") {
    const t = readTime(time);
    if (!t) return { error: "Type the time as 9:00, 2.30pm or 14:30." };
    return { line: `${t.m} ${t.h} * * ${preset === "monday" ? "1" : "*"}` };
  }
  const c = parseCron(cronText);
  return c.error ? { error: c.error } : { line: c.line };
}

// ---------------------------------------------------------------------------
// The jobs file
// ---------------------------------------------------------------------------

const EXAMPLE = {
  id: "weekly-dependency-check",
  name: "Weekly dependency check",
  prompt: "Check this repo's dependencies for updates and open a draft PR with the safe ones.",
  schedule: "0 9 * * 1",
  preset: "monday",
  time: "9:00",
  folder: "",
  agent: "claude",
  freshWorktree: true,
  catchUp: false,
  enabled: false,
  lastRun: null,
  nextRun: null,
  history: [],
};

function readJobs(text) {
  if (!text) return { version: 1, jobs: [{ ...EXAMPLE, history: [] }] };
  try {
    const data = JSON.parse(text);
    return { version: 1, ...data, jobs: Array.isArray(data.jobs) ? data.jobs : [] };
  } catch (_e) {
    return null;
  }
}

function slugOf(name) {
  return String(name ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "") || "job";
}

function stampOf(at) {
  const d = new Date(at);
  return `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}`;
}

const lastLine = (s) => String(s ?? "").trim().split("\n").pop() ?? "";

export default class Automations {
  init(_p, cx) {
    this.data = readJobs(null);
    this.text = undefined; // the file's text as last read or written
    this.broken = false;
    this.arm = new Arm();
    this.acts = new Map(); // control id -> click handler, for the development test hook
    this.form = null; // the job being written: { id, preset, agent, folder, freshWorktree, catchUp, error }
    this.note = null;
    this.busy = new Set(); // job ids starting now
    this.ticking = false;
    this.focusField = null;
    const input = (key, opts, Kind = InputState) => {
      const st = Kind.new(opts);
      st.on("change", (_e, cx) => cx.notify());
      st.on("focus", (_e, cx) => { this.focusField = key; cx.notify(); });
      st.on("blur", (_e, cx) => { if (this.focusField === key) this.focusField = null; cx.notify(); });
      return st;
    };
    this.nameIn = input("name", { placeholder: "Weekly dependency check" });
    this.promptIn = input("prompt", { placeholder: "What the agent does at each run", rows: 5 }, TextareaState);
    this.timeIn = input("time", { placeholder: "9:00" });
    this.cronIn = input("cron", { placeholder: "0 9 * * 1" });
    if (checking()) return;
    cx.spawn(async (cx) => {
      try {
        await exec("mkdir", ["-p", dataDir()], { timeout: 5000 });
      } catch (_e) { /* the first write reports it */ }
      await this.load();
      // The first time: write the example job, switched off.
      if (this.text === null) await this.mutate(() => true);
      cx.notify();
      await cx.sleep(5000);
      await this.tick(cx);
    });
    cx.timer.every(TICK_MS, (cx) => {
      cx.spawn(async (cx) => this.tick(cx));
    });
  }

  path() {
    return `${dataDir()}/automations.json`;
  }

  async load() {
    let text = null;
    try {
      text = await readTextFile(this.path());
    } catch (_e) {
      text = null;
    }
    const data = readJobs(text);
    this.text = text;
    this.broken = data === null;
    if (data) this.data = data;
  }

  /**
   * Changes the file: reads it fresh, applies `change` and writes it back only
   * if nobody wrote in between, trying again if they did. `change` returns
   * false to leave the file as it is. Resolves true when it wrote.
   */
  async mutate(change) {
    for (let i = 0; i < 5; i++) {
      let text = null;
      try {
        text = await readTextFile(this.path());
      } catch (_e) {
        text = null;
      }
      const data = readJobs(text);
      if (!data) {
        this.broken = true;
        return false;
      }
      this.broken = false;
      if (change(data) === false) {
        this.data = data;
        this.text = text;
        return false;
      }
      const next = `${JSON.stringify(data, null, 2)}\n`;
      try {
        await writeTextFile(this.path(), next, text);
        this.data = data;
        this.text = next;
        return true;
      } catch (_e) { /* written under us: read it again */ }
    }
    return false;
  }

  job(id) {
    return this.data.jobs.find((j) => j.id === id);
  }

  say(cx, textValue, colour = C.pale) {
    this.note = { text: textValue, colour, at: Date.now() };
    cx.timer.after(NOTE_MS + 100, (cx) => cx.notify());
  }

  // ---------------------------------------------------------------------------
  // The runner
  // ---------------------------------------------------------------------------

  /** Starts every job whose time has come, once per time. */
  async tick(cx) {
    if (this.ticking || checking()) return;
    this.ticking = true;
    try {
      let due = [];
      const wrote = await this.mutate((data) => {
        due = [];
        const now = Date.now();
        let changed = false;
        for (const job of data.jobs) {
          if (!job.enabled) continue;
          const cron = parseCron(job.schedule);
          // A schedule that runs too often never runs, even one written into
          // the file by hand.
          if (cron.error || !job.folder || tooOften(cron)) continue;
          if (!job.nextRun) {
            job.nextRun = nextAfter(cron, now);
            changed = true;
            continue;
          }
          if (job.nextRun > now) continue;
          const slot = job.nextRun;
          job.nextRun = nextAfter(cron, now);
          changed = true;
          const late = now - slot > GRACE_MS;
          if (late && !job.catchUp) {
            job.history = [{ at: now, slot, space: null, ok: false, missed: true, note: `Missed the ${moment(slot)} run because Herdr or the Matrix layout was closed.` }, ...(job.history ?? [])].slice(0, HISTORY);
            continue;
          }
          // The previous run's agent may still be at work: one at a time.
          const open = openRunSpace(job);
          if (open) {
            job.history = [{ at: now, slot, space: null, ok: false, skipped: true, note: `Skipped the ${moment(slot)} run because the previous run's space, ${open.name}, is still open.` }, ...(job.history ?? [])].slice(0, HISTORY);
            continue;
          }
          job.lastRun = now;
          due.push({ id: job.id, slot, how: late ? "catch-up" : "scheduled" });
        }
        return changed;
      });
      cx.notify();
      if (wrote) for (const d of due) await this.start(d.id, d.how, cx, d.slot);
    } finally {
      this.ticking = false;
    }
  }

  async worktreeDir() {
    let dir = "~/.herdr/worktrees";
    try {
      const s = JSON.parse((await readTextFile(`${appHome()}/settings.json`)) ?? "{}");
      if (typeof s.worktrees?.directory === "string" && s.worktrees.directory.trim()) dir = s.worktrees.directory.trim();
    } catch (_e) { /* the default */ }
    if (dir === "~") return home();
    return dir.startsWith("~/") ? `${home()}/${dir.slice(2)}` : dir.replace(/\/+$/, "");
  }

  /** Makes `<dir>/<repo>/auto-<slug>-<stamp>` on a new branch `auto/<slug>-<stamp>`. */
  async makeWorktree(job, at) {
    const common = await exec("git", ["-C", job.folder, "rev-parse", "--path-format=absolute", "--git-common-dir"], { timeout: 10_000 });
    if (common.code !== 0) throw new Error(`${tilde(job.folder, home())} isn't in a Git repository, so there's no worktree to make.`);
    const git = common.stdout.trim();
    const repo = git.endsWith("/.git") ? base(git.slice(0, -5)) : base(git).replace(/\.git$/, "");
    const dir = await this.worktreeDir();
    const name = `${slugOf(job.name)}-${stampOf(at)}`;
    for (let n = 1; n <= 5; n++) {
      const tail = n === 1 ? "" : `-${n}`;
      const path = `${dir}/${repo}/auto-${name}${tail}`;
      const r = await exec("git", ["-C", job.folder, "worktree", "add", path, "-b", `auto/${name}${tail}`], { timeout: 120_000 });
      if (r.code === 0) return path;
      if (!/already exists/i.test(r.stderr)) throw new Error(`Git couldn't make the worktree: ${lastLine(r.stderr)}`);
    }
    throw new Error("Git couldn't make the worktree: the branch name is taken.");
  }

  /** Starts one run: a worktree if the job wants one, then the agent in a new space. */
  async start(id, how, cx, slot = null) {
    if (!this.job(id) || this.busy.has(id)) return;
    this.busy.add(id);
    // A scheduled run reads the file again first: the job may have been
    // turned off, here or in another copy of the panel, since it came due.
    if (how !== "manual") {
      await this.load();
      if (this.broken || !this.job(id)?.enabled) {
        this.busy.delete(id);
        cx.notify();
        return;
      }
    }
    const job = this.job(id);
    cx.notify();
    const at = Date.now();
    let entry;
    try {
      if (!job.folder) throw new Error("The job has no folder.");
      const there = await exec("test", ["-d", job.folder], { timeout: 5000 }).catch(() => ({ code: 1 }));
      if (there.code !== 0) throw new Error(`The folder ${tilde(job.folder, home())} isn't there.`);
      const folder = job.freshWorktree ? await this.makeWorktree(job, at) : job.folder;
      const before = new Set(spaces().map((s) => s.id));
      run("space.new", { name: job.name, folder, argv: [job.agent || "claude"], task: job.prompt, focus: false });
      let space = null;
      for (let i = 0; i < 20 && !space; i++) {
        const fresh = spaces().filter((s) => !before.has(s.id));
        space = fresh.find((s) => s.name === job.name) ?? fresh[0] ?? null;
        if (!space) await cx.sleep(150);
      }
      entry = { at, slot, how, space: space?.id ?? null, spaceName: job.name, ok: true, folder, note: job.freshWorktree ? `In the worktree ${tilde(folder, home())}` : "" };
      notify({
        title: `${job.name} started`,
        body: how === "catch-up" ? `This run was due ${moment(slot)}.` : `${job.agent === "codex" ? "Codex" : "Claude Code"} is at work in a new space.`,
        level: "success",
        action: space ? { name: "space.select", args: { id: space.id } } : undefined,
      });
    } catch (e) {
      const message = String(e?.message ?? e);
      entry = { at, slot, how, space: null, ok: false, note: message };
      notify({ title: `${job.name} didn't start`, body: message, level: "error" });
    }
    await this.mutate((data) => {
      const j = data.jobs.find((x) => x.id === id);
      if (!j) return false;
      j.lastRun = at;
      j.history = [entry, ...(j.history ?? [])].slice(0, HISTORY);
      return true;
    });
    this.busy.delete(id);
    cx.notify();
  }

  // ---------------------------------------------------------------------------
  // Changes from the panel
  // ---------------------------------------------------------------------------

  async setEnabled(id, on, cx) {
    const job = this.job(id);
    if (!job) return;
    if (on && !job.folder) {
      this.say(cx, "To turn this job on, edit it and choose a folder.", C.amber);
      return;
    }
    if (on && (parseCron(job.schedule).error || tooOften(parseCron(job.schedule)))) {
      this.say(cx, "To turn this job on, edit it and fix its schedule.", C.amber);
      return;
    }
    await this.mutate((data) => {
      const j = data.jobs.find((x) => x.id === id);
      if (!j) return false;
      j.enabled = on;
      j.nextRun = on ? nextAfter(parseCron(j.schedule), Date.now()) : null;
      return true;
    });
    cx.notify();
  }

  async remove(id, cx) {
    await this.mutate((data) => {
      const before = data.jobs.length;
      data.jobs = data.jobs.filter((j) => j.id !== id);
      return data.jobs.length !== before;
    });
    if (this.form?.id === id) this.form = null;
    cx.notify();
  }

  /** Opens the form, for a new job (null) or to edit one. */
  openForm(id, cx) {
    const job = id ? this.job(id) : null;
    this.form = {
      id: job?.id ?? null,
      preset: job?.preset ?? (job ? "cron" : "monday"),
      agent: job?.agent ?? "claude",
      folder: job?.folder ?? "",
      freshWorktree: job ? Boolean(job.freshWorktree) : true,
      catchUp: Boolean(job?.catchUp),
      error: null,
    };
    this.nameIn.set_value(job?.name ?? "");
    this.promptIn.set_value(job?.prompt ?? "");
    this.timeIn.set_value(job?.time ?? "9:00");
    this.cronIn.set_value(job?.schedule ?? "0 9 * * 1");
    if (!job) {
      // The focused repo is the first guess for a new job's folder.
      const cwd = focused()?.cwd;
      if (cwd) {
        this.form.folder = cwd;
        cx.spawn(async (cx) => {
          const r = await exec("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { timeout: 5000 }).catch(() => null);
          if (r?.code === 0 && this.form && !this.form.id && this.form.folder === cwd) this.form.folder = r.stdout.trim();
          cx.notify();
        });
      }
    }
    cx.notify();
  }

  formSchedule() {
    const f = this.form;
    return presetLine(f.preset, this.timeIn.value(), this.cronIn.value());
  }

  async saveForm(cx) {
    const f = this.form;
    const name = this.nameIn.value().trim();
    const prompt = this.promptIn.value().trim();
    const sched = this.formSchedule();
    f.error = !name ? "Give the job a name." : !prompt ? "Write the prompt the agent starts with."
      : sched.error ?? oftenError(parseCron(sched.line));
    if (f.error) {
      cx.notify();
      return;
    }
    const time = readTime(this.timeIn.value());
    const fields = {
      name, prompt, schedule: sched.line, preset: f.preset, time: time ? `${time.h}:${two(time.m)}` : "9:00",
      folder: f.folder, agent: f.agent, freshWorktree: f.freshWorktree, catchUp: f.catchUp,
    };
    let offForFolder = false;
    await this.mutate((data) => {
      const now = Date.now();
      let j = f.id ? data.jobs.find((x) => x.id === f.id) : null;
      if (!j) {
        let id = slugOf(name);
        while (data.jobs.some((x) => x.id === id)) id = `${slugOf(name)}-${Math.random().toString(36).slice(2, 6)}`;
        j = { id, enabled: false, lastRun: null, nextRun: null, history: [] };
        data.jobs.push(j);
        f.id = id;
      }
      Object.assign(j, fields);
      if (j.enabled && !j.folder) {
        j.enabled = false;
        offForFolder = true;
      }
      j.nextRun = j.enabled ? nextAfter(parseCron(j.schedule), now) : null;
      return true;
    });
    this.form = null;
    if (offForFolder) this.say(cx, "The job is off because it has no folder.", C.amber);
    else this.say(cx, "Saved.", C.green);
    cx.notify();
  }

  /** Development only: `herdr-app do matrix-dev-automations.<command>`. */
  async test(cmd, cx) {
    const [verb, ...rest] = String(cmd).split(":");
    const arg = rest.join(":");
    if (verb === "click") await this.acts.get(arg)?.(null, cx);
    else if (verb === "tick") await this.tick(cx);
    else if (verb === "load") await this.load();
    else if (verb === "set") {
      const [key, ...value] = rest;
      const st = { name: this.nameIn, prompt: this.promptIn, time: this.timeIn, cron: this.cronIn }[key];
      if (st) st.set_value(value.join(":"));
      else if (this.form && key === "folder") this.form.folder = value.join(":");
      else if (this.form && key === "agent") this.form.agent = value.join(":");
    }
  }

  // ---------------------------------------------------------------------------
  // Drawing
  // ---------------------------------------------------------------------------

  btn(id, value, onClick, opts) {
    this.acts.set(id, onClick);
    return button(id, value, onClick, opts);
  }

  /** A two-click control: the first click arms it, the second acts. */
  twice(key, act) {
    return (_e, cx) => {
      if (this.arm.press(key)) act(cx);
      else cx.timer.after(4100, (cx) => cx.notify());
      cx.notify();
    };
  }

  toggle(id, on, onClick, hint) {
    this.acts.set(id, onClick);
    return div().id(id).relative().flex_none().w(30).h(16).rounded(8).cursor_pointer()
      .bg(on ? C.green : C.track).border_1().border_color(on ? C.green : C.edge)
      .tooltip(hint)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((e, cx) => onClick(e, cx))
      .child(div().absolute().top(1).left(on ? 15 : 1).w(12).h(12).rounded(6).bg(on ? C.black : C.dim));
  }

  chips(id, list, current, pick) {
    return h_flex().flex_wrap().gap(4).children(list.map(({ key, label: words }) => {
      const cid = `${id}-${key}`;
      const act = (_e, cx) => { pick(key); cx.notify(); };
      this.acts.set(cid, act);
      return div().id(cid).px(9).h(24).flex().items_center().rounded(4)
        .border_1().border_color(key === current ? C.edgeHi : C.line).bg(key === current ? C.selected : C.black)
        .font_family(FONT.mono).text_size(10).text_color(key === current ? C.green : C.pale)
        .cursor_pointer().hover((s) => s.bg(C.hover))
        .on_click(act)
        .child(words.toUpperCase());
    }));
  }

  check(id, words, on, flip) {
    const act = (_e, cx) => { flip(!on); cx.notify(); };
    this.acts.set(id, act);
    return h_flex().id(id).gap(8).items_start().py(4).cursor_pointer()
      .on_click(act)
      .child(div().mt(1).flex_none().w(14).h(14).rounded(3).border_1().border_color(on ? C.green : C.edge).bg(on ? C.green : C.black)
        .flex().items_center().justify_center().text_size(10).text_color(C.black).child(on ? "✓" : ""))
      .child(div().flex_1().min_w(0).text_size(12).text_color(C.white).child(words));
  }

  lastResult(job, now) {
    const h = job.history?.[0];
    if (!h) return { text: "Never run", colour: C.dim };
    if (h.missed || h.skipped) return { text: h.note, colour: C.amber };
    if (!h.ok) return { text: `The last run didn't start: ${cut(h.note, 120)}`, colour: C.red };
    const live = h.space && spaces().some((s) => s.id === h.space);
    return { text: `Last run ${moment(h.at, now - h.at < 6 * 86_400_000)}, started in a new space${live ? "" : " that's now closed"}`, colour: C.pale, space: live ? h.space : null };
  }

  jobCard(job, now) {
    const cron = parseCron(job.schedule);
    const busy = this.busy.has(job.id);
    const armedRun = this.arm.armed(`run-${job.id}`);
    const armedDelete = this.arm.armed(`delete-${job.id}`);
    const last = this.lastResult(job, now);
    const often = !cron.error && tooOften(cron);
    const next = often ? "Doesn't run, because a job runs at most once every 15 minutes. To fix it, edit the schedule."
      : job.enabled && job.nextRun ? `Next run ${moment(job.nextRun)}, in ${brief(job.nextRun - now)}` : job.enabled ? "No next run on this schedule" : "Off";
    const folderWords = job.folder ? tilde(job.folder, home()) : "No folder chosen";
    return v_flex().id(`au-job-${job.id}`).gap(5).p(10).bg(C.glass).border_1().border_color(job.enabled ? C.edge : C.line).rounded(6)
      .child(h_flex().gap(8).items_center().min_w(0)
        .child(this.toggle(`au-on-${job.id}`, job.enabled, (_e, cx) => { cx.spawn(async (cx) => this.setEnabled(job.id, !job.enabled, cx)); },
          job.enabled ? "Turn this job off" : "Turn this job on"))
        .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(job.enabled ? C.white : C.pale).child(job.name))
        .child(tag(job.agent === "codex" ? "Codex" : "Claude", C.pale)))
      .child(div().text_size(12).text_color(cron.error ? C.red : C.mint).child(describe(job.schedule)))
      .child(div().text_size(11).text_color(often ? C.amber : job.enabled ? C.green : C.dim).child(next))
      .child(h_flex().gap(6).items_center().min_w(0)
        .child(div().flex_1().min_w(0).text_size(11).text_color(last.colour).child(last.text))
        .when(Boolean(last.space), (el) => el.child(this.btn(`au-show-${job.id}`, "Show", () => run("space.select", { id: last.space }), { small: true, title: "Show the space this run started" }))))
      .child(div().font_family(FONT.mono).text_size(10.5).text_color(job.folder ? C.dim : C.amber).truncate()
        .child(`${folderWords}${job.freshWorktree ? " · fresh worktree" : ""}`))
      .child(h_flex().gap(6).pt(3).items_center()
        .child(this.btn(`au-run-${job.id}`, busy ? "Starting" : armedRun ? "Sure?" : "Run now", this.twice(`run-${job.id}`, (cx) => {
          if (!job.folder) {
            this.say(cx, "To run this job, edit it and choose a folder.", C.amber);
            return;
          }
          cx.spawn(async (cx) => this.start(job.id, "manual", cx));
        }), { small: true, disabled: busy, title: armedRun ? "Click again to start the agent now" : "Start this job's agent now, in a new space" }))
        .child(this.btn(`au-edit-${job.id}`, "Edit", (_e, cx) => this.openForm(job.id, cx), { small: true, title: "Change this job" }))
        .child(div().flex_1())
        .child(this.btn(`au-delete-${job.id}`, armedDelete ? "Sure?" : "Delete", this.twice(`delete-${job.id}`, (cx) => {
          cx.spawn(async (cx) => this.remove(job.id, cx));
        }), { kind: "danger", small: true, title: armedDelete ? "Click again to delete this job" : "Delete this job" })));
  }

  formView(now) {
    const f = this.form;
    const row = (words, el) => v_flex().gap(5).py(4).child(div().text_size(11.5).text_color(C.pale).child(words)).child(el);
    const sched = this.formSchedule();
    const often = sched.line ? oftenError(parseCron(sched.line)) : null;
    const nextAt = sched.line ? nextAfter(parseCron(sched.line), now) : null;
    const timed = f.preset === "daily" || f.preset === "monday";
    const prompt = Textarea.new(this.promptIn).w_full().h(112).px(8).py(6).rounded(4).border_1()
      .border_color(this.focusField === "prompt" ? C.green : C.edge).bg(C.black).text_size(12).text_color(C.white);
    return v_flex().gap(4)
      .child(heading(f.id ? "Edit job" : "New job"))
      .child(row("Name", field(this.nameIn, { focused: this.focusField === "name" })))
      .child(row("Prompt: the agent's first message at each run", prompt))
      .child(row("Schedule", this.chips("au-preset", PRESETS, f.preset, (k) => { f.preset = k; })))
      .when(timed, (el) => el.child(h_flex().gap(8).items_center()
        .child(div().text_size(11.5).text_color(C.pale).child("At"))
        .child(field(this.timeIn, { focused: this.focusField === "time", w: 96, mono: true }))))
      .when(f.preset === "cron", (el) => el.child(v_flex().gap(4)
        .child(field(this.cronIn, { focused: this.focusField === "cron", mono: true }))
        .child(muted("Minute, hour, day of the month, month and day of the week. For example, 30 8 * * 1-5 is 8.30am on weekdays.", 11))))
      .child(div().text_size(11.5).text_color(sched.error || often ? C.red : C.mint)
        .child(sched.error ?? often ?? `${describe(sched.line)}. ${nextAt ? `The next run would be ${moment(nextAt)}.` : "That schedule never runs."}`))
      .child(row("Folder", h_flex().gap(6).items_center().min_w(0)
        .child(div().flex_1().min_w(0).truncate().font_family(FONT.mono).text_size(11).text_color(f.folder ? C.white : C.amber)
          .child(f.folder ? tilde(f.folder, home()) : "No folder chosen"))
        .child(this.btn("au-pick", "Choose", (_e, cx) => {
          cx.spawn(async (cx) => {
            const picked = await pickFolder({ prompt: "Use this folder" });
            if (picked && this.form) this.form.folder = picked;
            cx.notify();
          });
        }, { small: true, title: "Choose the folder the agent starts in" }))))
      .child(row("Agent", this.chips("au-agent", [{ key: "claude", label: "Claude Code" }, { key: "codex", label: "Codex" }], f.agent, (k) => { f.agent = k; })))
      .child(this.check("au-fresh", "Start each run in a fresh Git worktree on its own branch", f.freshWorktree, (v) => { f.freshWorktree = v; }))
      .child(this.check("au-catchup", "If a run time passes while Herdr or the Matrix layout is closed, run once when it opens again", f.catchUp, (v) => { f.catchUp = v; }))
      .when(Boolean(f.error), (el) => el.child(div().pt(4).text_size(11.5).text_color(C.red).child(f.error)))
      .child(h_flex().gap(6).pt(8)
        .child(this.btn("au-save", "Save", (_e, cx) => { cx.spawn(async (cx) => this.saveForm(cx)); }, { kind: "primary", title: f.id ? "Save the changes" : "Save the new job, switched off" }))
        .child(this.btn("au-cancel", "Cancel", (_e, cx) => { this.form = null; cx.notify(); }, { title: "Close the form without saving" })));
  }

  render() {
    this.acts.clear();
    const now = Date.now();
    const jobs = this.data.jobs;
    const note = this.note && now - this.note.at < NOTE_MS ? this.note : null;
    const right = this.form ? undefined : this.btn("au-new", "New job", (_e, cx) => this.openForm(null, cx), { small: true, title: "Write a new scheduled job" });
    return v_flex().id("automations").size_full().bg(C.black)
      .child(title("Automations", right))
      .child(scroll("au-scroll").px(12).pb(16)
        .when(Boolean(note), (el) => el.child(div().pt(10).text_size(11.5).text_color(note.colour).child(note.text)))
        .when(this.broken, (el) => el.child(div().pt(10).text_size(11.5).text_color(C.red)
          .child(`The jobs file isn't valid JSON, so nothing runs. To fix it, open ${tilde(this.path(), home())}.`)))
        .when(Boolean(this.form), (el) => el.child(this.formView(now)))
        .when(!this.form, (el) => el
          .child(heading(jobs.length ? `Jobs · ${jobs.length}` : "Jobs"))
          .when(jobs.length === 0, (e) => e.child(empty("No jobs.", "To start an agent on a schedule, click New job.")))
          .child(v_flex().gap(8).children(jobs.map((j) => this.jobCard(j, now))))
          .child(div().h(14))
          .child(rule())
          .child(div().pt(10).text_size(11).text_color(C.dim)
            .child("Jobs run while the Matrix layout is open. Each run starts the agent in a new space in the background and posts a notification. To see the space, click the notification."))));
  }
}
