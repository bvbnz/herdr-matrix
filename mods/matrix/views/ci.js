// CI and background work: GitHub Actions runs and releases for the repo in
// view, and the shells and servers each agent leaves running, so an agent
// that looks idle but still runs something reads as busy.
//
// The repo is the followed agent's (the one the HUD follows), else the
// focused terminal's. A layout block can pin a folder with props.folder. Runs come from `gh run list`, every 20 s while one runs
// and every 90 s otherwise. A run on the current branch that goes from
// running to failed posts one notification, and a phone push when the person
// turned on pushes for failures.
//
// Background work comes from helpers/background.py every 10 s and is written
// to data/matrix/background.json for the sidebar:
//   { at, agents: { [address]: { status, busy, label, processes, ports } } }

import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { exec, hc, run, agents, terminals, focused, checking, notify, readTextFile, writeTextFile } from "herdr";
import { C, FONT, statusColour } from "../kit/theme.js";
import { attach, detach, followed, sessionFor, alertSettings, push, dataDir, modDir, homeDir } from "../kit/store.js";
import { title, heading, tag, spinner, button, empty, scroll, icon, Arm, rule } from "../kit/ui.js";
import { brief, ago, tilde, cut, plural } from "../kit/format.js";
import { openUrl, runPython, PYTHON_MISSING } from "../kit/platform.js";
import { repoHome } from "../kit/repo-home.js";
import { sendText } from "../kit/send.js";
import { shownSpace } from "../kit/present.js";

const RUNNING = new Set(["queued", "in_progress", "waiting", "requested", "pending"]);
const FAILED = new Set(["failure", "timed_out", "startup_failure"]);
const FAST_MS = 20_000;
const SLOW_MS = 90_000;
const RELEASES_MS = 300_000;
const BG_MS = 10_000;
const BG_SAVE_MS = 60_000;
const OTHER_BRANCHES = 3;
const RUN_FIELDS = "databaseId,displayTitle,status,conclusion,workflowName,headBranch,event,createdAt,updatedAt,url";
const RELEASE_FIELDS = "tagName,name,isLatest,isDraft,isPrerelease,publishedAt,createdAt";

/** The marker for an agent that looks idle while its background work runs. */
export function busyLabel(status, count) {
  if (!count || (status !== "idle" && status !== "done")) return null;
  const word = status === "done" ? "Done" : "Idle";
  return `${word}, ${count} background ${count === 1 ? "task" : "tasks"} running`;
}

/** Terminals on this computer that run Claude Code, with the agent's process id. */
export function claudeTerminals() {
  const list = [];
  for (const t of terminals()) {
    if (String(t.address).includes("/")) continue;
    if (t.state && t.state !== "live") continue;
    const fg = t.foreground ?? {};
    const argv = fg.argv ?? [];
    const app = t.report?.app ?? (typeof t.status === "object" ? t.status?.app : null);
    const isClaude = app === "claude-code" || t.program?.key === "claude" || /(^|\/)claude$/.test(argv[0] ?? "");
    if (!isClaude || !fg.pid) continue;
    list.push({ address: t.address, pid: fg.pid });
  }
  return list;
}

function terminalCwd(address) {
  const t = terminals().find((x) => x.address === address);
  return t?.foreground?.cwd ?? t?.cwd ?? sessionFor(address)?.cwd ?? null;
}

function agentName(ag) {
  return ag ? `${ag.space_name} · ${ag.tab_name}` : "";
}

function branchLabel(branch) {
  const pr = /^refs\/pull\/(\d+)\/(head|merge)$/.exec(branch ?? "");
  return pr ? `PR #${pr[1]}` : branch || "No branch";
}

function lastLine(text) {
  return String(text ?? "").trim().split("\n").filter(Boolean).pop() ?? "";
}

/** What a failed gh call means for the person. */
function ghProblem(stderr) {
  const s = String(stderr ?? "");
  if (/auth login|not logged in|authentication/i.test(s)) {
    return { text: "You aren't logged in to the GitHub CLI.", hint: "To log in, run gh auth login in a terminal." };
  }
  if (/no git remotes|known GitHub host|not a git repository/i.test(s)) {
    return { text: "This repo has no GitHub remote.", hint: "Runs show here for repos on GitHub." };
  }
  return { text: "GitHub didn't answer.", hint: cut(lastLine(s), 120) };
}

export default class Ci {
  init(p, cx) {
    this.pinned = p?.folder ?? null;
    this.arm = new Arm();
    this.key = null; // the folder the board shows
    this.repo = null; // { root, branch, slug, url, machine }
    this.problem = null; // { text, hint }
    this.runs = [];
    this.releases = [];
    this.ciAt = 0;
    this.relAt = 0;
    this.ciBusy = false;
    this.want = false;
    this.seen = new Map(); // run id -> status at the last check
    this.primed = false; // the first check of a repo announces nothing
    this.told = new Set(); // failures already announced
    this.opened = new Set(); // branches showing their older runs
    this.allBranches = false;
    this.notes = new Map(); // run id -> what happened to "Ask the agent to fix it"
    this.openNote = null; // a link that didn't open
    this.bg = {};
    this.bgAt = 0;
    this.bgSig = "";
    this.bgSavedAt = 0;
    this.bgText = undefined;
    this.bgError = null;
    this.closed = false;
    attach(this, cx);
    if (checking()) return;
    cx.spawn(async (cx) => this.ciLoop(cx));
    cx.spawn(async (cx) => this.bgLoop(cx));
  }

  close() {
    this.closed = true;
    detach(this);
  }

  // ---------------------------------------------------------------------------
  // Which repo
  // ---------------------------------------------------------------------------

  /** The folder to watch and the agent it belongs to. */
  where() {
    if (this.pinned) return { cwd: this.pinned, address: null, machine: null };
    const f = focused();
    const ag = followed();
    const inView = ag && (ag.address === f?.terminal || ag.address === f?.agent || ag.tab === f?.tab);
    if (ag && (inView || !f?.cwd)) {
      // An agent that starts above its repo: follow the repo it works in.
      const cwd = repoHome(terminalCwd(ag.address), ag.address);
      if (cwd) return { cwd, address: ag.address, machine: String(ag.address).includes("/") ? String(ag.address).split("/")[0] : null };
    }
    return { cwd: repoHome(f?.cwd ?? null, f?.terminal ?? null), address: null, machine: null };
  }

  /** The agent to ask for a fix: the followed one if it works in this repo, else any that does. */
  fixer() {
    const root = this.repo?.root;
    if (!root) return null;
    const inRepo = (a) => {
      const cwd = terminalCwd(a.address);
      return Boolean(cwd) && (cwd === root || cwd.startsWith(`${root}/`));
    };
    const ag = followed();
    if (ag && inRepo(ag)) return ag;
    return agents().find(inRepo) ?? null;
  }

  running() {
    return this.runs.some((r) => RUNNING.has(r.status));
  }

  // ---------------------------------------------------------------------------
  // GitHub
  // ---------------------------------------------------------------------------

  async ciLoop(cx) {
    for (;;) {
      if (this.closed) return;
      const w = this.where();
      const key = `${w.machine ?? ""}:${w.cwd ?? ""}`;
      const now = Date.now();
      const due = this.want || key !== this.key || now - this.ciAt >= (this.running() ? FAST_MS : SLOW_MS);
      if (due) {
        this.want = false;
        this.ciBusy = true;
        cx.notify();
        try {
          await this.refresh(w, key);
        } catch (e) {
          this.problem = { text: "GitHub didn't answer.", hint: cut(String(e?.message ?? e), 120) };
        }
        this.ciBusy = false;
        this.ciAt = Date.now();
        cx.notify();
      }
      await cx.sleep(1500);
    }
  }

  async refresh(w, key) {
    this.key = key;
    if (!w.cwd) {
      this.repo = null;
      this.problem = { text: "No repo in view.", hint: "To watch a repo's CI, click a terminal or an agent in it." };
      return;
    }
    const opts = (cwd, timeout = 20_000) => ({ cwd, timeout, ...(w.machine ? { on: w.machine } : {}) });
    const top = await exec("git", ["rev-parse", "--show-toplevel"], opts(w.cwd, 8000));
    if (top.code !== 0) {
      this.repo = null;
      this.runs = [];
      this.releases = [];
      this.problem = { text: "This folder isn't in a git repo.", hint: tilde(w.cwd, homeDir()) };
      return;
    }
    const root = top.stdout.trim();
    const br = await exec("git", ["branch", "--show-current"], opts(root, 8000));
    const branch = br.stdout.trim();
    if (this.repo?.root !== root || this.repo?.machine !== w.machine) {
      this.seen = new Map();
      this.primed = false;
      this.runs = [];
      this.releases = [];
      this.relAt = 0;
      this.repo = { root, branch, slug: null, url: null, machine: w.machine };
    }
    if (!this.repo.slug) {
      let view;
      try {
        view = await exec("gh", ["repo", "view", "--json", "nameWithOwner,url"], opts(root));
      } catch (_e) {
        this.problem = { text: "The GitHub CLI isn't installed.", hint: "To watch CI here, install it with brew install gh." };
        return;
      }
      if (view.code !== 0) {
        this.problem = ghProblem(view.stderr);
        return;
      }
      const info = JSON.parse(view.stdout || "{}");
      this.repo.slug = info.nameWithOwner ?? null;
      this.repo.url = info.url ?? null;
    }
    this.repo.branch = branch;
    if (!this.repo.slug) return;

    const list = await exec("gh", ["run", "list", "--json", RUN_FIELDS, "--limit", "25"], opts(root));
    if (list.code !== 0) {
      this.problem = ghProblem(list.stderr);
      return;
    }
    this.problem = null;
    const runs = JSON.parse(list.stdout || "[]");
    this.announce(runs, branch);
    this.runs = runs;

    if (Date.now() - this.relAt >= RELEASES_MS) {
      const rel = await exec("gh", ["release", "list", "--limit", "5", "--json", RELEASE_FIELDS], opts(root));
      if (rel.code === 0) {
        this.releases = JSON.parse(rel.stdout || "[]");
        this.relAt = Date.now();
      }
    }
  }

  /** One notification for each run on this branch that went from running to failed. */
  announce(runs, branch) {
    const first = !this.primed;
    this.primed = true;
    const since = this.ciAt - 30_000;
    for (const r of runs) {
      const before = this.seen.get(r.databaseId);
      const failed = r.status === "completed" && FAILED.has(r.conclusion);
      const wasRunning = before !== undefined ? RUNNING.has(before) : !first && Date.parse(r.createdAt) > since;
      // Keyed by the finish time too, so a re-run that fails again is news.
      const mark = `${r.databaseId}@${r.updatedAt}`;
      if (failed && wasRunning && r.headBranch === branch && !this.told.has(mark)) {
        this.told.add(mark);
        const ag = this.fixer();
        const heading = `CI failed on ${branchLabel(branch)}`;
        const body = `${r.workflowName}: ${cut(r.displayTitle, 90)}`;
        notify({ title: heading, body, level: "error", ...(ag ? { action: { name: "agent.focus", args: { terminal: ag.address } } } : {}) });
        if (alertSettings().push.failed) push(heading, body);
      }
    }
    this.seen = new Map(runs.map((r) => [r.databaseId, r.status]));
  }

  askFix(r, cx) {
    const ag = this.fixer();
    if (!ag) return;
    const key = `fix-${r.databaseId}`;
    if (!this.arm.press(key)) {
      cx.timer.after(4100, (cx) => cx.notify());
      cx.notify();
      return;
    }
    const message = `CI failed on ${r.headBranch}: ${r.workflowName} (${r.url}). Look at the log with gh run view ${r.databaseId} --log-failed and fix it.`;
    this.notes.set(r.databaseId, { text: `Sending to ${agentName(ag)}…`, colour: C.pale });
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const res = await sendText(ag.address, message);
        this.notes.set(r.databaseId, res.code === 0
          ? { text: `Sent to ${agentName(ag)}.`, colour: C.green }
          : { text: `The message didn't send: ${cut(lastLine(res.stderr || res.stdout), 80)}`, colour: C.red });
      } catch (e) {
        this.notes.set(r.databaseId, { text: `The message didn't send: ${cut(String(e?.message ?? e), 80)}`, colour: C.red });
      }
      cx.notify();
    });
  }

  // ---------------------------------------------------------------------------
  // Background work
  // ---------------------------------------------------------------------------

  async bgLoop(cx) {
    for (;;) {
      if (this.closed) return;
      const list = claudeTerminals();
      let out = {};
      if (list.length) {
        try {
          const r = await runPython(`${modDir()}/helpers/background.py`, [JSON.stringify(list)], { timeout: 10_000 });
          if (r.code === 0 && r.stdout.trim()) {
            out = JSON.parse(r.stdout);
            this.bgError = null;
          } else if (r.stderr === PYTHON_MISSING) {
            this.bgError = PYTHON_MISSING;
          } else {
            this.bgError = lastLine(r.stderr) || "The background check stopped without output.";
          }
        } catch (e) {
          this.bgError = String(e?.message ?? e);
        }
      }
      this.bg = out;
      this.bgAt = Date.now();
      const sig = this.signature();
      if (sig !== this.bgSig || Date.now() - this.bgSavedAt >= BG_SAVE_MS) {
        const changed = sig !== this.bgSig;
        this.bgSig = sig;
        await this.save();
        if (changed) cx.notify();
      }
      await cx.sleep(BG_MS);
    }
  }

  /** What the board shows, without the clock, so a redraw happens only on change. */
  signature() {
    const status = new Map(agents().map((a) => [a.address, a.status]));
    return JSON.stringify(Object.entries(this.bg).map(([a, v]) => [a, status.get(a), v.processes.map((p) => [p.pid, p.ports]), this.bgError]));
  }

  async save() {
    const status = new Map(agents().map((a) => [a.address, a.status]));
    const out = {};
    for (const [address, v] of Object.entries(this.bg)) {
      const st = status.get(address) ?? null;
      const label = busyLabel(st, v.processes.length);
      out[address] = { status: st, busy: Boolean(label), label, processes: v.processes, ports: v.ports };
    }
    const path = `${dataDir()}/background.json`;
    const text = `${JSON.stringify({ at: this.bgAt, agents: out }, null, 1)}\n`;
    for (let i = 0; i < 2; i += 1) {
      try {
        if (this.bgText === undefined) this.bgText = await readTextFile(path);
        await writeTextFile(path, text, this.bgText);
        this.bgText = text;
        this.bgSavedAt = Date.now();
        return;
      } catch (_e) {
        this.bgText = undefined; // another copy wrote it: read it again
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Drawing
  // ---------------------------------------------------------------------------

  /** Opens a page in the browser, and says so in the panel when it doesn't open. */
  openLink(url, cx) {
    cx.spawn(async (cx) => {
      const ok = await openUrl(url);
      this.openNote = ok ? null : `The link didn't open. To see the page, go to ${url} in your browser.`;
      cx.notify();
    });
  }

  titleRight() {
    return h_flex().gap(8).items_center()
      .when(this.ciBusy, (el) => el.child(spinner(C.dim)))
      .child(div().id("ci-refresh").p(3).rounded(3).cursor_pointer().hover((s) => s.bg(C.hover))
        .tooltip("Check GitHub now")
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { this.want = true; cx.notify(); })
        .child(icon("refresh", 13, C.dim)));
  }

  repoBlock() {
    const r = this.repo;
    if (!r) return div();
    return v_flex().gap(3).pt(10).pb(2)
      .child(h_flex().gap(8).items_center().min_w(0)
        .child(icon("git", 13, C.pale))
        .child(div().min_w(0).flex_1().truncate().text_size(13).font_semibold().text_color(C.white).child(r.slug ?? r.root.split("/").pop()))
        .when(Boolean(r.branch), (el) => el.child(div().flex_none().max_w(170).truncate().font_family(FONT.mono).text_size(10.5).text_color(C.mint).child(r.branch))))
      .child(h_flex().gap(8).items_center().justify_between().min_w(0)
        .child(div().min_w(0).truncate().font_family(FONT.mono).text_size(10.5).text_color(C.dim).child(tilde(r.root, homeDir())))
        .when(this.ciAt > 0, (el) => el.child(div().flex_none().text_size(10.5).text_color(C.dim).child(`Checked ${ago(this.ciAt)}`))));
  }

  glyph(r) {
    // A slow native spinner: a run can take many minutes, and a fast one
    // would repaint the window all that time.
    if (r.status === "in_progress") return div().flex_none().w(12).text_size(12).text_color(C.green).frames(["◐", "◓", "◑", "◒"], 500);
    if (RUNNING.has(r.status)) return div().flex_none().w(12).text_size(12).text_color(C.dim).child("◌");
    const [mark, colour] = r.conclusion === "success" ? ["✓", C.green]
      : FAILED.has(r.conclusion) ? ["✕", C.red]
      : r.conclusion === "action_required" ? ["!", C.amber]
      : ["○", C.dim];
    return div().flex_none().w(12).text_size(12).text_color(colour).child(mark);
  }

  runRow(r) {
    const now = Date.now();
    const live = RUNNING.has(r.status);
    const failed = r.status === "completed" && FAILED.has(r.conclusion);
    const started = Date.parse(r.createdAt);
    const ended = Date.parse(r.updatedAt);
    const when = live
      ? (r.status === "in_progress" ? brief(now - started) : "Queued")
      : ago(ended, now);
    const took = !live && ended > started ? `Took ${brief(ended - started)}. ` : "";
    const row = h_flex().id(`run-${r.databaseId}`).gap(8).items_start().py(5).px(6).rounded(4).cursor_pointer()
      .hover((s) => s.bg(C.hover))
      .tooltip(`${took}Click to open this run on GitHub.`)
      .on_click((_e, cx) => this.openLink(r.url, cx))
      .child(div().pt(1).child(this.glyph(r)))
      .child(v_flex().flex_1().min_w(0).gap(1)
        .child(div().truncate().text_size(12).text_color(failed ? C.red : C.white).child(r.workflowName || "Workflow"))
        .child(div().truncate().text_size(11).text_color(C.pale).child(r.displayTitle ?? "")))
      .child(div().flex_none().pt(1).font_family(FONT.mono).text_size(10.5).text_color(live ? C.green : C.dim).child(when));
    if (!failed) return row;
    const ag = this.fixer();
    const key = `fix-${r.databaseId}`;
    const armed = this.arm.armed(key);
    const note = this.notes.get(r.databaseId);
    return v_flex().gap(4).pb(4)
      .child(row)
      .child(h_flex().gap(6).pl(26).items_center()
        .child(button(`open-${r.databaseId}`, "Open", (_e, cx) => this.openLink(r.url, cx), { small: true, kind: "danger" }))
        .child(button(key, armed ? "Click again to send" : "Ask the agent to fix it", (_e, cx) => this.askFix(r, cx), {
          small: true,
          kind: armed ? "primary" : "danger",
          disabled: !ag,
          title: ag ? `Sends the failure to ${agentName(ag)}.` : undefined,
        })))
      .when(!ag, (el) => el.child(div().pl(26).text_size(10.5).text_color(C.dim).child("To ask an agent for a fix, start an agent in this repo.")))
      .when(Boolean(note), (el) => el.child(div().pl(26).text_size(10.5).text_color(note.colour).child(note.text)));
  }

  /** Runs grouped by branch: this branch first, then the most recent. */
  groups() {
    const by = new Map();
    for (const r of this.runs) {
      const k = r.headBranch ?? "";
      if (!by.has(k)) by.set(k, []);
      by.get(k).push(r);
    }
    const current = this.repo?.branch;
    return [...by.entries()]
      .map(([branch, runs]) => ({ branch, runs, latest: Math.max(...runs.map((r) => Date.parse(r.createdAt) || 0)) }))
      .sort((a, b) => (a.branch === current ? -1 : b.branch === current ? 1 : b.latest - a.latest));
  }

  groupBlock(g) {
    const current = g.branch === this.repo?.branch;
    // The latest run of each workflow; older ones fold away.
    const latest = [];
    const older = [];
    const seen = new Set();
    for (const r of g.runs) {
      if (seen.has(r.workflowName)) older.push(r);
      else {
        seen.add(r.workflowName);
        latest.push(r);
      }
    }
    const open = this.opened.has(g.branch);
    const shown = open ? [...latest, ...older] : latest;
    return v_flex().gap(1).pt(10)
      .child(h_flex().gap(6).items_center().pb(3).min_w(0)
        .child(icon("git", 11, current ? C.green : C.dim))
        .child(div().min_w(0).truncate().font_family(FONT.mono).text_size(11).text_color(current ? C.mint : C.pale).child(branchLabel(g.branch)))
        .when(current, (el) => el.child(tag("This branch", C.green))))
      .children(shown.map((r) => this.runRow(r)))
      .when(older.length > 0, (el) => el.child(div().id(`older-${g.branch}`).pl(26).py(2).text_size(11).text_color(C.white).underline()
        .cursor_pointer().hover((s) => s.text_color(C.white))
        .on_click((_e, cx) => { if (open) this.opened.delete(g.branch); else this.opened.add(g.branch); cx.notify(); })
        .child(open ? "Hide older runs" : `Show ${plural(older.length, "older run")}`)));
  }

  runsBlock() {
    if (this.problem) return empty(this.problem.text, this.problem.hint);
    if (!this.repo) return empty("Looking for the repo in view…");
    if (!this.runs.length) {
      return this.ciAt ? empty("No workflow runs in this repo.", "Runs show here after GitHub Actions starts one.") : empty("Asking GitHub for runs…");
    }
    const all = this.groups();
    const count = this.allBranches ? all.length : 1 + OTHER_BRANCHES;
    const more = all.length - count;
    return v_flex().children(all.slice(0, count).map((g) => this.groupBlock(g)))
      .when(more > 0 || this.allBranches, (el) => el.child(div().id("ci-branches").pt(8).px(6).text_size(11).text_color(C.white).underline()
        .cursor_pointer().hover((s) => s.text_color(C.white))
        .on_click((_e, cx) => { this.allBranches = !this.allBranches; cx.notify(); })
        .child(this.allBranches ? "Show fewer branches" : `Show ${plural(more, "more branch", "more branches")}`)));
  }

  releaseBlock() {
    if (!this.repo?.slug || this.problem) return div();
    const rows = this.releases.map((rel, i) => {
      const url = this.repo.url ? `${this.repo.url}/releases/tag/${encodeURIComponent(rel.tagName)}` : null;
      return h_flex().id(`rel-${i}`).gap(8).items_center().py(4).px(6).rounded(4).min_w(0)
        .when(Boolean(url), (el) => el.cursor_pointer().hover((s) => s.bg(C.hover)).tooltip("Click to open this release on GitHub.")
          .on_click((_e, cx) => this.openLink(url, cx)))
        .child(div().flex_none().max_w(120).truncate().font_family(FONT.mono).text_size(11.5).text_color(C.white).child(rel.tagName))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(C.pale).child(rel.name && rel.name !== rel.tagName ? rel.name : ""))
        .when(rel.isLatest, (el) => el.child(tag("Latest", C.green)))
        .when(rel.isDraft, (el) => el.child(tag("Draft", C.amber)))
        .when(rel.isPrerelease, (el) => el.child(tag("Pre-release", C.amber)))
        .child(div().flex_none().font_family(FONT.mono).text_size(10.5).text_color(C.dim).child(ago(Date.parse(rel.publishedAt || rel.createdAt))));
    });
    return v_flex()
      .child(heading("Releases"))
      .when(rows.length === 0, (el) => el.child(div().px(6).text_size(11.5).text_color(C.dim).child(this.relAt ? "No releases in this repo." : "Asking GitHub for releases…")))
      .children(rows);
  }

  processRow(address, p) {
    return v_flex().gap(3).py(3).pl(16)
      .child(h_flex().gap(6).items_center().min_w(0)
        .child(icon(p.kind === "shell" ? "terminal" : "play", 11, C.dim))
        .child(div().id(`proc-${address}-${p.pid}`).flex_1().min_w(0).truncate().font_family(FONT.mono).text_size(11).text_color(C.white)
          .tooltip(`Process ${p.pid}: ${p.command}`)
          .child(p.command))
        .child(div().flex_none().font_family(FONT.mono).text_size(10.5).text_color(C.dim).child(brief(p.elapsed * 1000))))
      .when(p.ports.length > 0, (el) => el.child(h_flex().gap(4).pl(17).flex_wrap().children(p.ports.map((port) =>
        h_flex().id(`port-${address}-${p.pid}-${port}`).h(18).px(6).items_center().rounded(3).border_1().border_color(C.edge)
          .cursor_pointer().hover((s) => s.bg(C.hover))
          .tooltip(`Click to open localhost:${port} in your browser.`)
          .on_click((_e, cx) => this.openLink(`http://localhost:${port}`, cx))
          .child(div().font_family(FONT.mono).text_size(10).text_color(C.white).child(`localhost:${port}`))))));
  }

  backgroundBlock() {
    // In presenter mode, only the agents in the spaces chosen for it.
    const list = agents().filter((a) => !String(a.address).includes("/") && shownSpace(a.space));
    const withWork = list.filter((a) => (this.bg[a.address]?.processes.length ?? 0) > 0);
    const quiet = list.length - withWork.length;
    const body = withWork.map((a) => {
      const v = this.bg[a.address];
      const label = busyLabel(a.status, v.processes.length);
      return v_flex().gap(1).pb(6)
        .child(h_flex().id(`bg-${a.address}`).gap(8).items_center().py(3).px(6).rounded(4).cursor_pointer().min_w(0)
          .hover((s) => s.bg(C.hover))
          .tooltip("Click to show this agent.")
          .on_click(() => run("agent.focus", { terminal: a.address }))
          .child(div().flex_none().w(7).h(7).rounded(7).bg(statusColour(a.status)))
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(C.white).child(agentName(a)))
          .child(div().flex_none().font_family(FONT.mono).text_size(10).text_color(statusColour(a.status)).child(String(a.status).toUpperCase())))
        .when(Boolean(label), (el) => el.child(h_flex().gap(6).items_center().pl(21).pb(2)
          .child(div().flex_none().w(5).h(5).rounded(1).bg(C.amber))
          .child(div().text_size(11.5).text_color(C.amber).child(label))))
        .children(v.processes.map((p) => this.processRow(a.address, p)));
    });
    return v_flex()
      .child(heading("Background work", this.bgAt ? div().text_size(10.5).text_color(C.dim).child("Checked every 10 seconds") : undefined))
      .when(Boolean(this.bgError), (el) => el.child(div().px(6).pb(4).text_size(11)
        .text_color(this.bgError === PYTHON_MISSING ? C.amber : C.red).child(this.bgError === PYTHON_MISSING ? PYTHON_MISSING : cut(this.bgError, 140))))
      .when(withWork.length === 0, (el) => el.child(empty(
        this.bgAt ? "No agent has background work." : "Looking for background work…",
        this.bgAt ? "A shell or server that an agent leaves running shows here." : undefined)))
      .children(body)
      .when(withWork.length > 0 && quiet > 0, (el) => el.child(div().px(6).pt(2).text_size(11).text_color(C.dim)
        .child(`${plural(quiet, "other agent")} ${quiet === 1 ? "has" : "have"} no background work.`)));
  }

  render() {
    return v_flex().id("ci").size_full().bg(C.black)
      .child(title("CI and background work", this.titleRight()))
      .child(scroll("ci-scroll").px(10).pb(16)
        .child(this.repoBlock())
        .when(Boolean(this.openNote), (el) => el.child(div().px(6).pt(4).text_size(11).text_color(C.amber).child(this.openNote ?? "")))
        .child(this.runsBlock())
        .child(div().pt(8).child(rule()))
        .child(this.backgroundBlock())
        .when(Boolean(this.repo?.slug) && !this.problem, (el) => el.child(div().pt(8).child(rule())))
        .child(this.releaseBlock()));
  }
}
