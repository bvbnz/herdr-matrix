// Revive: brings Claude Code agents back after a restart, in the same pane,
// with the same session and flags; forks a live session beside itself; and
// resumes one of the focused folder's recent sessions in a new tab.
//
// herdr-core keeps terminals. When it loses one (a crash, a reboot, a
// logout), Herdr gives it a new shell in its last folder with the same
// address and never runs the old command again. So while things are healthy
// this panel keeps a ledger: every 10 seconds, each Claude Code terminal's
// session, folder, command line and shell process go to data/matrix/revive.json.
// A terminal in the ledger that now shows a different shell process and no
// Claude Code is lost; Revive types `claude --resume <session>` with the old
// flags into that same terminal. (The same shell with Claude Code gone means
// someone quit it, so that one is left alone.)

import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { terminals, spaces, focused, hc, run, exec, home, checking, readTextFile, writeTextFile } from "herdr";
import { C, FONT, STATUS } from "../kit/theme.js";
import { attach, detach, sessionFor, sessions, dataDir, modDir, store, claudeDir } from "../kit/store.js";
import { title, heading, button, muted, tag, empty, scroll, rule, Arm, icon, dot, spinner } from "../kit/ui.js";
import { ago, modelName, tilde, cut, base } from "../kit/format.js";
import { runPython, PYTHON_MISSING } from "../kit/platform.js";
import { sendText } from "../kit/send.js";
import { shownSpace, shownTerminal } from "../kit/present.js";

const LEDGER_MS = 10_000;
const KEEP = 200;
const SAVE_EVERY_MS = 60_000; // a new "last seen" alone goes to disk once a minute
const RECENT_COUNT = 15;
const RECENT_MS = 120_000;
const STARTING_MS = 20_000;
const NOTE_MS = 9000;

// Claude Code's options, from `claude --help` (2.1.322), and what follows
// each: 1 one value, "?" an optional value, "*" values up to the next
// option. Options not listed take no value.
const TAKES = {
  "--add-dir": "*", "--agent": 1, "--agents": 1, "--allowedTools": "*", "--allowed-tools": "*",
  "--append-system-prompt": 1, "--append-system-prompt-file": 1, "--autocompact": 1, "--betas": "*",
  "--cloud": "?", "-d": "?", "--debug": "?", "--debug-file": 1, "--disallowedTools": "*", "--disallowed-tools": "*",
  "--effort": 1, "--environment": 1, "--fallback-model": 1, "--file": "*", "--from-pr": "?", "--input-format": 1,
  "--json-schema": 1, "--max-budget-usd": 1, "--mcp-config": "*", "--model": 1, "-n": 1, "--name": 1,
  "--output-format": 1, "--permission-mode": 1, "--permission-prompts": 1, "--plugin-dir": 1, "--plugin-url": 1,
  "--prompt-suggestions": "?", "--remote-control": "?", "--remote-control-session-name-prefix": 1, "-r": "?",
  "--resume": "?", "--session-id": 1, "--setting-sources": 1, "--settings": 1, "--system-prompt": 1,
  "--system-prompt-file": 1, "--system-prompt-snapshot": 1, "--teleport": "?", "--tools": "*", "-w": "?", "--worktree": "?",
};
const FLAGS_WITHOUT_VALUE = new Set([
  "--allow-dangerously-skip-permissions", "--ax-screen-reader", "--bare", "--bg", "--background", "--brief", "--chrome",
  "--no-chrome", "-c", "--continue", "--dangerously-skip-permissions", "--desktop", "--disable-slash-commands",
  "--exclude-dynamic-system-prompt-sections", "--fork-session", "--forward-subagent-text", "-h", "--help", "--ide",
  "--include-hook-events", "--include-partial-messages", "--no-session-persistence", "-p", "--print",
  "--replay-user-messages", "--restricted", "--safe-mode", "--strict-mcp-config", "--tmux", "--verbose", "-v", "--version",
]);
// Dropped from a revive or a fork: they pick or name a session, print and
// exit, run in the background, or start somewhere else.
const DROP = new Set([
  "-r", "--resume", "-c", "--continue", "-p", "--print", "--session-id", "--fork-session", "--from-pr", "--teleport",
  "--cloud", "--desktop", "--bg", "--background", "-w", "--worktree", "--tmux", "--output-format", "--input-format",
  "--json-schema", "--max-budget-usd", "--include-partial-messages", "--include-hook-events", "--replay-user-messages",
  "--no-session-persistence", "--forward-subagent-text", "--permission-prompts", "-h", "--help", "-v", "--version",
]);

/**
 * The flags to start a session again with: the original command's options
 * and their values, without the ones in DROP and without a prompt (a word
 * that is not an option's value), so the first message is never sent twice.
 */
export function resumeFlags(argv) {
  const list = (argv ?? []).slice(1).map(String);
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (a === "--") break; // everything after it is the prompt
    if (!a.startsWith("-") || a === "-") continue; // the prompt
    const eq = a.startsWith("--") ? a.indexOf("=") : -1;
    const name = eq > 0 ? a.slice(0, eq) : a;
    const words = [a];
    if (eq < 0 && !FLAGS_WITHOUT_VALUE.has(name)) {
      // An option this table doesn't know keeps the word after it, as an
      // option with an optional value would.
      const takes = TAKES[name] ?? "?";
      const next = () => i + 1 < list.length && !list[i + 1].startsWith("-");
      if (takes === 1 && i + 1 < list.length) words.push(list[++i]);
      else if (takes === "?" && next()) words.push(list[++i]);
      else if (takes === "*") while (next()) words.push(list[++i]);
    }
    if (!DROP.has(name)) out.push(...words);
  }
  return out;
}

/**
 * The flag in a command that a revive keeps and that starts Claude Code in
 * bypass mode (or lets it switch to bypass mode), as the command wrote it, or
 * null. Revive keeps these flags, so the card says so before you click.
 */
export function bypassFlag(argv) {
  const flags = resumeFlags(argv);
  for (let i = 0; i < flags.length; i++) {
    const f = flags[i];
    if (f === "--dangerously-skip-permissions" || f === "--allow-dangerously-skip-permissions") return f;
    if (f === "--permission-mode=bypassPermissions") return f;
    if (f === "--permission-mode" && flags[i + 1] === "bypassPermissions") return "--permission-mode bypassPermissions";
  }
  return null;
}

/** A word quoted for zsh (and bash): bare when it has nothing the shell reads. */
export function q(word) {
  const s = String(word);
  if (/^[A-Za-z0-9_\-+.,:/@%][A-Za-z0-9_\-+.,:/@%=]*$/.test(s)) return s;
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/** The words that start a ledger entry's session again. */
export function reviveWords(entry) {
  return ["claude", "--resume", entry.sessionId, ...resumeFlags(entry.argv)];
}

/** The line typed into the lost terminal. */
export function reviveCommand(entry) {
  const run = reviveWords(entry).map(q).join(" ");
  return entry.cwd ? `cd ${q(entry.cwd)} && ${run}` : run;
}

/** For a dry run: prints each word as zsh reads it, one per line, and runs nothing. */
export function dryCommand(entry) {
  const words = [...(entry.cwd ? ["cd", entry.cwd, "&&"] : []), ...reviveWords(entry)];
  return `printf '%s\\n' ${words.map(q).join(" ")}`;
}

/** For a dry run in a new pane: prints each word and waits for Return. */
function dryArgv(argv) {
  return ["zsh", "-c", "pwd; printf '%s\\n' \"$@\"; read -r", "dry-run", ...argv];
}

function isClaude(argv0) {
  return /(^|\/)claude$/.test(String(argv0 ?? ""));
}

function isShell(argv0) {
  return /(zsh|bash|fish)$/.test(String(argv0 ?? ""));
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export default class Revive {
  init(_p, cx) {
    this.ledger = new Map(); // address -> entry
    this.text = undefined; // the ledger file's text as last read or written
    this.savedAt = 0;
    this.recording = false;
    this.arm = new Arm();
    this.acts = new Map(); // control id -> click handler, for the development test hook
    this.starting = new Map(); // address -> when Revive typed into it
    this.note = null; // { text, colour, at }
    this.recent = { cwd: null, root: null, sessions: [], at: 0, busy: false, error: null };
    this.dry = false;
    attach(this, cx);
    if (checking()) return;
    cx.spawn(async (cx) => {
      try {
        await exec("mkdir", ["-p", dataDir()], { timeout: 5000 });
      } catch (_e) { /* the first save reports it */ }
      await this.load();
      cx.notify();
      await cx.sleep(2500); // the store's first feed names the sessions
      await this.record();
      cx.notify();
    });
    cx.timer.every(LEDGER_MS, (cx) => {
      cx.spawn(async (cx) => {
        await this.record();
        cx.notify();
      });
    });
  }

  close() {
    detach(this);
  }

  path() {
    return `${dataDir()}/revive.json`;
  }

  // ---------------------------------------------------------------------------
  // The ledger
  // ---------------------------------------------------------------------------

  /** Reads the ledger file and keeps the newer of each entry. */
  async load() {
    let text = null;
    try {
      text = await readTextFile(this.path());
    } catch (_e) {
      text = null;
    }
    this.text = text;
    if (!text) return;
    try {
      const data = JSON.parse(text);
      for (const e of data.entries ?? []) {
        const mine = this.ledger.get(e.address);
        if (!mine || (e.seenAt ?? 0) > (mine.seenAt ?? 0)) this.ledger.set(e.address, e);
      }
    } catch (_e) { /* a broken file is replaced on the next save */ }
  }

  async save() {
    const list = [...this.ledger.values()].sort((a, b) => (b.seenAt ?? 0) - (a.seenAt ?? 0)).slice(0, KEEP);
    this.ledger = new Map(list.map((e) => [e.address, e]));
    const text = JSON.stringify({ version: 1, entries: list });
    if (this.text === undefined) await this.load();
    try {
      await writeTextFile(this.path(), text, this.text ?? null);
      this.text = text;
      this.savedAt = Date.now();
    } catch (_e) {
      // Another copy wrote first: take its entries and write on the next round.
      await this.load();
      this.savedAt = 0;
    }
  }

  /** Where a terminal is now: its space and tab, by the labels Herdr gives it. */
  where(t) {
    const spaceId = t.labels?.["herdr.space"] ?? null;
    const tabId = t.labels?.["herdr.tab"] ?? null;
    const sp = spaces().find((s) => s.id === spaceId);
    const tb = sp?.tabs.find((x) => x.id === tabId);
    if (sp) return { space: sp.name, tab: tb ? (tb.named ? tb.name : `tab ${tb.index}`) : null, spaceId, tabId };
    const [space, tab] = String(t.labels?.where ?? "").split(" / ");
    return { space: space || null, tab: tab ? (/^\d+$/.test(tab) ? `tab ${tab}` : tab) : null, spaceId, tabId };
  }

  /** Notes every Claude Code terminal on this computer. */
  async record() {
    if (this.recording) return;
    this.recording = true;
    try {
      const now = Date.now();
      let material = false;
      for (const t of terminals()) {
        if (String(t.address).includes("/")) continue; // another machine
        if (t.state && t.state !== "live") continue;
        const fg = t.foreground;
        if (!fg?.pid || !isClaude(fg.argv?.[0])) continue;
        const s = sessionFor(t.address);
        let sessionId = s?.sessionId ?? null;
        let name = s?.name ?? null;
        if (!sessionId) {
          // The store hasn't read this one yet: Claude Code's own note on the process.
          try {
            const meta = JSON.parse((await readTextFile(`${claudeDir()}/sessions/${fg.pid}.json`)) ?? "null");
            sessionId = meta?.sessionId ?? null;
            name = name ?? meta?.name ?? null;
          } catch (_e) { /* not there */ }
        }
        if (!sessionId) continue;
        const old = this.ledger.get(t.address);
        const keepOld = old?.sessionId === sessionId;
        const at = this.where(t);
        const next = {
          address: t.address, sessionId, cwd: fg.cwd ?? t.cwd ?? null, argv: (fg.argv ?? []).map(String),
          name: name ?? (keepOld ? old.name : null), model: s?.model ?? (keepOld ? old.model : null),
          space: at.space, tab: at.tab, spaceId: at.spaceId, tabId: at.tabId, shellPid: t.pid ?? null, pid: fg.pid, seenAt: now,
        };
        if (!old || !same({ ...old, seenAt: 0, name: 0, model: 0 }, { ...next, seenAt: 0, name: 0, model: 0 })) material = true;
        this.ledger.set(t.address, next);
      }
      if (material || now - this.savedAt >= SAVE_EVERY_MS) await this.save();
    } finally {
      this.recording = false;
    }
  }

  /**
   * Every running Claude Code session: the store's, and any the store hasn't
   * read yet that the ledger knows by its process.
   */
  liveSessions() {
    // In presenter mode, only the sessions in the spaces chosen for it.
    const list = sessions().filter((s) => shownTerminal(s.address));
    const have = new Set(list.map((s) => s.address));
    for (const t of terminals()) {
      const e = this.ledger.get(t.address);
      if (!e || have.has(t.address) || !t.foreground?.pid || t.foreground.pid !== e.pid || !shownSpace(e.spaceId)) continue;
      list.push({ address: e.address, sessionId: e.sessionId, name: e.name, model: e.model, cwd: e.cwd, argv: e.argv });
    }
    return list;
  }

  /** Ledger entries whose terminal lost Claude Code in a restart. */
  lost() {
    const live = new Set(this.liveSessions().map((s) => s.sessionId));
    const terms = new Map(terminals().map((t) => [t.address, t]));
    const seen = new Set();
    const out = [];
    const list = [...this.ledger.values()].filter((e) => shownSpace(e.spaceId)).sort((a, b) => (b.seenAt ?? 0) - (a.seenAt ?? 0));
    for (const e of list) {
      if (e.forgotten) continue;
      const t = terms.get(e.address);
      if (!t || (t.state && t.state !== "live")) continue;
      const fg = t.foreground;
      if (fg && !isShell(fg.argv?.[0])) continue; // something runs there
      if (live.has(e.sessionId) || seen.has(e.sessionId)) continue;
      if (e.shellPid && t.pid === e.shellPid) continue; // Claude Code ended and its shell stayed: someone quit it
      seen.add(e.sessionId);
      out.push({ e, t, at: this.where(t) });
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Actions
  // ---------------------------------------------------------------------------

  say(cx, text, colour = C.pale) {
    this.note = { text, colour, at: Date.now() };
    cx.timer.after(NOTE_MS + 100, (cx) => cx.notify());
  }

  /** A two-click control: the first click arms it, the second acts. */
  twice(key, act) {
    return (_e, cx) => {
      if (this.arm.press(key)) act(cx);
      else cx.timer.after(4100, (cx) => cx.notify());
      cx.notify();
    };
  }

  btn(id, value, onClick, opts) {
    this.acts.set(id, onClick);
    return button(id, value, onClick, opts);
  }

  async revive(items, cx) {
    let sent = 0;
    for (const { e, at } of items) {
      this.starting.set(e.address, Date.now());
      cx.notify();
      const r = await sendText(e.address, this.dry ? dryCommand(e) : reviveCommand(e)).catch((err) => ({ code: 1, stderr: String(err?.message ?? err) }));
      if (r.code === 0) {
        sent += 1;
        cx.timer.after(STARTING_MS + 200, (cx) => cx.notify());
      } else {
        this.starting.delete(e.address);
        this.say(cx, `Couldn't type into ${at.space ?? e.address}: ${cut((r.stderr || r.stdout || "").trim().split("\n").pop(), 90)}`, C.red);
      }
    }
    if (sent) this.say(cx, sent === 1 ? "Claude Code is starting again in its pane." : `Claude Code is starting in ${sent} panes.`, C.green);
    cx.notify();
  }

  fork(s, cx) {
    const t = terminals().find((x) => x.address === s.address);
    const fg = t?.foreground ?? {};
    // The live process's command line is whole; the store keeps only its first 40 words.
    const argv = ["claude", "--resume", s.sessionId, "--fork-session", ...resumeFlags(isClaude(fg.argv?.[0]) ? fg.argv : s.argv)];
    run("agent.focus", { terminal: s.address });
    run("terminal.open", { argv: this.dry ? dryArgv(argv) : argv, folder: fg.cwd ?? s.cwd, place: "right" });
    this.say(cx, "The copy opens in a new pane beside the session.", C.green);
  }

  resume(item, cx) {
    const known = [...this.ledger.values()].find((e) => e.sessionId === item.id);
    const argv = ["claude", "--resume", item.id, ...(known ? resumeFlags(known.argv) : [])];
    run("tab.new", { argv: this.dry ? dryArgv(argv) : argv, folder: this.recent.root });
    this.say(cx, "The session opens in a new tab.", C.green);
  }

  /**
   * Leaves the entry in the ledger marked as forgotten, with a newer time, so
   * another copy of the panel that merges the file doesn't bring it back.
   * The next Claude Code session in that terminal replaces it.
   */
  forget(address) {
    const e = this.ledger.get(address);
    if (e) this.ledger.set(address, { ...e, forgotten: true, seenAt: Date.now() });
    this.savedAt = 0;
  }

  /** The focused folder's recent sessions, read again when the folder changes. */
  loadRecent(cx, force = false) {
    const cwd = focused()?.cwd ?? null;
    const r = this.recent;
    if (r.busy || !cwd) return;
    if (!force && cwd === r.cwd && Date.now() - r.at < RECENT_MS) return;
    r.busy = true;
    r.cwd = cwd;
    cx.spawn(async (cx) => {
      try {
        let root = cwd;
        const g = await exec("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { timeout: 5000 }).catch(() => null);
        if (g?.code === 0 && g.stdout.trim()) root = g.stdout.trim();
        const out = await runPython(`${modDir()}/helpers/revive-sessions.py`, [JSON.stringify({ cwd: root, count: RECENT_COUNT })], { timeout: 20_000 });
        const data = JSON.parse(out.stdout || "{}");
        const error = out.code === 0 ? null : out.stderr === PYTHON_MISSING ? PYTHON_MISSING : (out.stderr || "").trim().split("\n").pop();
        Object.assign(r, { root, sessions: data.sessions ?? [], error });
      } catch (e) {
        r.error = String(e?.message ?? e);
      }
      r.at = Date.now();
      r.busy = false;
      cx.notify();
    });
  }

  /** Development only: `herdr-app do matrix-dev-revive.<command>`. */
  async test(cmd, cx) {
    const [verb, ...rest] = String(cmd).split(":");
    const arg = rest.join(":");
    if (verb === "click") await this.acts.get(arg)?.(null, cx);
    else if (verb === "dry") this.dry = arg !== "off";
    else if (verb === "record") await this.record();
    else if (verb === "load") await this.load();
    else if (verb === "resume") this.resume({ id: arg }, cx);
    else if (verb === "fork") {
      const e = this.ledger.get(arg);
      if (e) this.fork({ address: e.address, sessionId: e.sessionId, cwd: e.cwd, argv: e.argv }, cx);
    }
  }

  // ---------------------------------------------------------------------------
  // Drawing
  // ---------------------------------------------------------------------------

  card(id) {
    return v_flex().id(id).gap(5).p(10).bg(C.glass).border_1().border_color(C.line).rounded(6);
  }

  lostCard({ e, at }) {
    const key = e.address;
    const starting = this.starting.has(key) && Date.now() - this.starting.get(key) < STARTING_MS;
    const place = [at.space, at.tab].filter(Boolean).join(" · ") || e.address;
    const facts = [`Last seen ${ago(e.seenAt)}`, e.model ? modelName(e.model) : null].filter(Boolean).join(" · ");
    const armedRevive = this.arm.armed(`revive-${key}`);
    const armedForget = this.arm.armed(`forget-${key}`);
    const bypass = bypassFlag(e.argv);
    const reviveLabel = !armedRevive ? "Revive" : bypass ? "Revive in bypass mode?" : "Sure?";
    const reviveTip = !armedRevive ? "Start this session again in its pane, with the same flags"
      : bypass ? `Click again to revive this session in bypass mode, with ${bypass}.` : "Click again to revive";
    return this.card(`rv-lost-${key}`)
      .child(h_flex().gap(8).items_center().min_w(0)
        .child(dot(starting ? C.green : C.amber))
        .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(C.white).child(e.name || "Claude Code session"))
        .when(Boolean(bypass), (el) => el.child(div().id(`rv-bypass-${key}`).flex_none()
          .tooltip(`Revive keeps ${bypass} from the original command.`)
          .child(tag("Bypass mode", C.amber))))
        .child(tag(starting ? "Starting" : "Lost", starting ? C.green : C.amber)))
      .child(div().text_size(11.5).text_color(C.pale).truncate().child(place))
      .child(div().font_family(FONT.mono).text_size(10.5).text_color(C.dim).truncate().child(tilde(e.cwd, home()) || "--"))
      .child(div().text_size(11).text_color(C.dim).child(facts))
      .child(h_flex().gap(6).pt(3).items_center()
        .when(starting, (el) => el.child(spinner(C.green)).child(muted("Starting Claude Code in this pane.", 11)))
        .when(!starting, (el) => el
          .child(this.btn(`rv-revive-${key}`, reviveLabel, this.twice(`revive-${key}`, (cx) => {
            cx.spawn(async (cx) => this.revive([{ e, at }], cx));
          }), { kind: "primary", small: true, title: reviveTip }))
          .child(this.btn(`rv-show-${key}`, "Show", () => run("agent.focus", { terminal: e.address }), { small: true, title: "Show this pane" }))
          .child(div().flex_1())
          .child(this.btn(`rv-forget-${key}`, armedForget ? "Sure?" : "Forget", this.twice(`forget-${key}`, () => this.forget(key)),
            { kind: "danger", small: true, title: armedForget ? "Click again to remove it from this list" : "Remove it from this list" }))));
  }

  liveRow(s) {
    const t = terminals().find((x) => x.address === s.address);
    const at = t ? this.where(t) : { space: null, tab: null };
    const status = t?.status && typeof t.status === "string" ? t.status : "idle";
    const place = [at.space, at.tab].filter(Boolean).join(" · ");
    const fg = t?.foreground ?? {};
    const forkBypass = bypassFlag(isClaude(fg.argv?.[0]) ? fg.argv : s.argv);
    return h_flex().id(`rv-live-${s.address}`).gap(8).items_center().py(5).min_w(0)
      .child(dot(STATUS[status] ?? C.dim))
      .child(v_flex().flex_1().min_w(0)
        .child(div().truncate().text_size(12).text_color(C.white).child(s.name || "Claude Code session"))
        .child(div().truncate().text_size(10.5).text_color(C.dim).child([place, s.model ? modelName(s.model) : null].filter(Boolean).join(" · "))))
      .when(Boolean(forkBypass), (el) => el.child(div().id(`rv-fork-bypass-${s.address}`).flex_none()
        .tooltip(`The copy keeps ${forkBypass} from this session's command.`)
        .child(tag("Bypass mode", C.amber))))
      .child(this.btn(`rv-fork-${s.address}`, "Fork", (_e, cx) => this.fork(s, cx), { small: true, title: forkBypass ? "Open a copy of this conversation in a new pane beside it. The copy runs in bypass mode." : "Open a copy of this conversation in a new pane beside it" }));
  }

  recentRow(item, live) {
    const known = live ? null : [...this.ledger.values()].find((e) => e.sessionId === item.id);
    const resumeBypass = known ? bypassFlag(known.argv) : null;
    return h_flex().id(`rv-recent-${item.id}`).gap(8).items_center().py(5).min_w(0)
      .child(v_flex().flex_1().min_w(0)
        .child(div().truncate().text_size(12).text_color(item.fromPrompt ? C.pale : C.white).child(cut(item.title, 90)))
        .child(div().text_size(10.5).text_color(C.dim).child(`${ago(item.at)} · ${item.id.slice(0, 8)}`)))
      .when(Boolean(live), (el) => el
        .child(tag("Live", C.green))
        .child(this.btn(`rv-goto-${item.id}`, "Show", () => run("agent.focus", { terminal: live.address }), { small: true, title: "Show the pane this session runs in" })))
      .when(!live && Boolean(resumeBypass), (el) => el.child(div().id(`rv-resume-bypass-${item.id}`).flex_none()
        .tooltip(`Resume keeps ${resumeBypass} from the session's last command.`)
        .child(tag("Bypass mode", C.amber))))
      .when(!live, (el) => el.child(this.btn(`rv-resume-${item.id}`, "Resume", (_e, cx) => this.resume(item, cx), { small: true, title: resumeBypass ? "Open this session in a new tab. It runs in bypass mode." : "Open this session in a new tab" })));
  }

  render(cx) {
    this.acts.clear();
    if (!checking()) this.loadRecent(cx);
    const lost = this.lost();
    // In the sidebar's order: by space, then tab.
    const order = new Map();
    spaces().forEach((sp, i) => sp.tabs.forEach((tb) => order.set(tb.id, i * 1000 + tb.index)));
    const rank = (s) => order.get(terminals().find((t) => t.address === s.address)?.labels?.["herdr.tab"]) ?? 1e9;
    const live = this.liveSessions().sort((a, b) => rank(a) - rank(b));
    const reading = !store.feed.at && !store.feed.error && live.length === 0;
    const liveById = new Map(live.map((s) => [s.sessionId, s]));
    const r = this.recent;
    const armedAll = this.arm.armed("revive-all");
    const bypassed = lost.filter(({ e }) => bypassFlag(e.argv)).length;
    const allLabel = !armedAll ? "Revive all" : bypassed ? `Revive all, ${bypassed} in bypass mode?` : "Sure?";
    const allTip = !armedAll ? "Start every lost agent again in its pane"
      : bypassed ? `Click again to revive every lost agent. ${bypassed === 1 ? "1 of them revives" : `${bypassed} of them revive`} in bypass mode.`
        : "Click again to revive every lost agent";
    const note = this.note && Date.now() - this.note.at < NOTE_MS ? this.note : null;

    const lostSection = v_flex().gap(8)
      .child(heading(lost.length ? `Lost agents · ${lost.length}` : "Lost agents", lost.length > 1
        ? this.btn("rv-revive-all", allLabel, this.twice("revive-all", (cx) => {
          cx.spawn(async (cx) => this.revive(lost, cx));
        }), { kind: "primary", small: true, title: allTip })
        : undefined))
      .when(lost.length === 0, (el) => el.child(empty("No lost agents.", "If a restart stops Claude Code in a pane, the agent shows here.")))
      .children(lost.map((item) => this.lostCard(item)));

    const liveSection = v_flex()
      .child(heading(live.length ? `Live sessions · ${live.length}` : "Live sessions"))
      .when(reading, (el) => el.child(muted("Reading the sessions.", 11.5)))
      .when(!reading && live.length === 0, (el) => el.child(muted("No Claude Code sessions are running.", 11.5)))
      .children(live.map((s) => this.liveRow(s)));

    const recentHead = h_flex().gap(6).items_center()
      .when(r.busy, (el) => el.child(spinner(C.dim)))
      .child(div().id("rv-recent-refresh").flex_none().p(2).rounded(3).cursor_pointer().hover((s) => s.bg(C.hover))
        .tooltip("Read the sessions again")
        .on_click((_e, cx) => this.loadRecent(cx, true))
        .child(icon("refresh", 12, C.dim)));
    this.acts.set("rv-recent-refresh", (_e, cx) => this.loadRecent(cx, true));
    const recentSection = v_flex()
      .child(heading("Recent sessions", recentHead))
      .when(Boolean(r.root), (el) => el.child(div().pb(4).font_family(FONT.mono).text_size(10.5).text_color(C.dim).truncate().child(tilde(r.root, home()))))
      .when(!r.cwd, (el) => el.child(muted("To see a folder's sessions, click a terminal in that folder.", 11.5)))
      .when(Boolean(r.error), (el) => el.child(muted(r.error === PYTHON_MISSING ? PYTHON_MISSING : `Couldn't read the sessions: ${cut(r.error, 120)}`, 11)))
      .when(Boolean(r.cwd) && !r.busy && !r.error && r.at > 0 && r.sessions.length === 0, (el) => el.child(muted(`No Claude Code sessions in ${base(r.root)}.`, 11.5)))
      .children(r.sessions.map((item) => this.recentRow(item, liveById.get(item.id))));

    return v_flex().id("revive").size_full().bg(C.black)
      .child(title("Revive"))
      .child(scroll("rv-scroll").px(12).pb(16)
        .when(Boolean(note), (el) => el.child(div().pt(10).text_size(11.5).text_color(note.colour).child(note.text)))
        .when(this.dry, (el) => el.child(div().pt(8).child(tag("Dry run", C.amber))))
        .child(lostSection)
        .child(div().h(12))
        .child(rule())
        .child(liveSection)
        .child(div().h(8))
        .child(rule())
        .child(recentSection)
        .child(div().h(12))
        .child(rule())
        .child(div().pt(10).text_size(11).text_color(C.dim)
          .child("Every 10 seconds, this panel notes each Claude Code session, its folder and its flags. After a restart, Revive uses that note to start the session again in the same pane.")));
  }
}
