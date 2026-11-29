// The task map: the work in the repository you're looking at, drawn as cards
// joined by connectors, with each agent on the card where it works.
//
// It follows the agent the HUD follows (else the focused terminal's folder).
// With a plan file (PLAN.md, TODO.md, ROADMAP.md, docs/PLAN.md or
// .claude/PLAN.md) it draws the plan: headings are phases, `- [ ]` lines are
// tasks. Without one, or when you switch, it draws the branches, worktrees and
// stacked pull requests. A task sent from here goes to the followed agent as
// a prompt, after a second click.
//
// A layout block can pin the map to one folder with `props.folder`.

import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { exec, hc, agents, terminals, panes, focused, readTextFile, watchFolder, checking, props, layout, home } from "herdr";
import { C, FONT } from "../kit/theme.js";
import { attach, detach, followed, sessionFor } from "../kit/store.js";
import { title, label, bar, tag, dot, link, empty, scroll, icon, glass, Arm } from "../kit/ui.js";
import { agentName, agentChip, sendError } from "./map-agents.js";
import { ago, cut, base, plural, tilde } from "../kit/format.js";
import { findNode } from "../kit/tree.js";
import { repoHome } from "../kit/repo-home.js";
import { sendText } from "../kit/send.js";

const PLAN_FILES = ["PLAN.md", "TODO.md", "ROADMAP.md", "docs/PLAN.md", ".claude/PLAN.md"];
const GIT_MS = 15_000;
const PR_MS = 60_000;
const NOTE_MS = 6000;
const FIRST_TASKS = 6;
const FIRST_BRANCHES = 6;

// ---------------------------------------------------------------------------
// Reading a plan file
// ---------------------------------------------------------------------------

const HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const TASK = /^(\s*)(?:[-*+]|\d+[.)])\s+\[([ xX])\]\s+(.*)$/;
const FENCE = /^\s*(```|~~~)/;

/** Markdown as plain words: links, code, bold and strikes keep their text. */
function plain(s) {
  return String(s ?? "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/(\*\*|__|~~)(.+?)\1/g, "$2")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * A plan file as phases (its headings) holding tasks (its `- [ ]` lines,
 * nested ones a level deeper). Headings without tasks are left out.
 */
export function parsePlan(text, name) {
  const phases = [];
  let phase = null;
  let fence = false;
  const open = []; // the indents of the tasks a deeper line nests under
  for (const raw of String(text ?? "").split("\n")) {
    const line = raw.replace(/\t/g, "    ");
    if (FENCE.test(line)) {
      fence = !fence;
      continue;
    }
    if (fence) continue;
    const h = HEADING.exec(line);
    if (h) {
      phase = { id: `ph${phases.length}`, title: plain(h[2]) || "Untitled", tasks: [] };
      phases.push(phase);
      open.length = 0;
      continue;
    }
    const t = TASK.exec(line);
    if (!t) continue;
    if (!phase) {
      phase = { id: `ph${phases.length}`, title: name, tasks: [] };
      phases.push(phase);
    }
    const indent = t[1].length;
    while (open.length && open[open.length - 1] >= indent) open.pop();
    const depth = Math.min(open.length, 3);
    open.push(indent);
    const said = plain(t[3]);
    phase.tasks.push({ id: `${phase.id}-${phase.tasks.length}`, text: said, done: t[2] !== " ", depth, blocked: /\bblocked\b/i.test(said) });
  }
  const kept = phases.filter((p) => p.tasks.length > 0);
  let done = 0;
  let total = 0;
  for (const p of kept) {
    p.total = p.tasks.length;
    p.done = p.tasks.filter((x) => x.done).length;
    total += p.total;
    done += p.done;
  }
  return { phases: kept, done, total };
}

// ---------------------------------------------------------------------------
// Matching an agent's to-do to a task
// ---------------------------------------------------------------------------

const STOP = new Set(["the", "and", "for", "with", "from", "into", "onto", "that", "this", "then", "than", "are", "was", "its",
  "our", "your", "you", "all", "any", "add", "make", "use", "new", "get", "set", "now", "out", "via", "per", "each"]);

function words(s) {
  const out = new Set();
  for (const w of String(s ?? "").toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    if (w.length < 3 || STOP.has(w)) continue;
    out.add(w.length > 4 ? w.replace(/(ing|ed|es|s)$/, "") : w);
  }
  return out;
}

/** The plan task an in-progress to-do describes, or null. */
export function matchTask(plan, todo) {
  const want = words(`${todo.content ?? ""} ${todo.activeForm ?? ""}`);
  if (!want.size) return null;
  let best = null;
  for (const p of plan.phases) {
    for (const t of p.tasks) {
      const have = words(t.text);
      if (!have.size) continue;
      let shared = 0;
      for (const w of have) if (want.has(w)) shared += 1;
      const ratio = shared / have.size;
      const ok = (shared >= 2 && ratio >= 0.5) || (have.size === 1 && shared === 1);
      if (!ok) continue;
      const score = ratio * 10 + shared + (t.done ? 0 : 0.5);
      if (!best || score > best.score) best = { task: t, score };
    }
  }
  return best?.task ?? null;
}

// ---------------------------------------------------------------------------
// Reading git
// ---------------------------------------------------------------------------

async function git(cwd, args, timeout = 10_000) {
  try {
    return await exec("git", args, { cwd, timeout });
  } catch (e) {
    return { code: -1, stdout: "", stderr: String(e?.message ?? e) };
  }
}

function parseWorktrees(out) {
  const list = [];
  let cur = null;
  for (const line of out.split("\n")) {
    if (line.startsWith("worktree ")) {
      cur = { path: line.slice(9), branch: null, head: "", detached: false, bare: false };
      list.push(cur);
    } else if (!cur) {
      continue;
    } else if (line.startsWith("HEAD ")) {
      cur.head = line.slice(5);
    } else if (line.startsWith("branch ")) {
      cur.branch = line.slice(7).replace(/^refs\/heads\//, "");
    } else if (line === "detached") {
      cur.detached = true;
    } else if (line === "bare") {
      cur.bare = true;
    }
  }
  return list.filter((w) => !w.bare);
}

async function defaultBranch(root) {
  const r = await git(root, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  const ref = r.code === 0 ? r.stdout.trim() : "";
  if (ref) return { name: ref.replace(/^origin\//, ""), ref };
  for (const name of ["main", "master", "trunk", "develop"]) {
    const v = await git(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`]);
    if (v.code === 0) return { name, ref: name };
  }
  return null;
}

async function readBranches(root, ref) {
  const fields = ["%(refname:short)", ref ? `%(ahead-behind:${ref})` : "", "%(committerdate:unix)", "%(subject)", "%(upstream:track,nobracket)"];
  const ask = () => git(root, ["for-each-ref", "--sort=-committerdate", `--format=${fields.join("%00")}`, "refs/heads"]);
  let r = await ask();
  if (r.code !== 0 && ref) {
    // Git before 2.41 has no ahead-behind field.
    fields[1] = "";
    r = await ask();
  }
  if (r.code !== 0) return [];
  return r.stdout.split("\n").filter(Boolean).map((line) => {
    const [name, ab, at, subject, track] = line.split("\0");
    const [ahead, behind] = String(ab ?? "").split(" ").map((x) => (x === "" ? Number.NaN : Number(x)));
    return {
      name,
      ahead: Number.isFinite(ahead) ? ahead : null,
      behind: Number.isFinite(behind) ? behind : null,
      at: Number(at) * 1000 || 0,
      subject: subject ?? "",
      gone: track === "gone",
    };
  });
}

async function readPrs(root) {
  try {
    const r = await exec("gh", ["pr", "list", "--json", "number,title,headRefName,baseRefName,isDraft,reviewDecision,state,url", "--limit", "30"], { cwd: root, timeout: 20_000 });
    if (r.code === 0) {
      const list = JSON.parse(r.stdout || "[]");
      return {
        prs: list.map((p) => ({ number: p.number, title: p.title, head: p.headRefName, base: p.baseRefName, draft: p.isDraft, review: p.reviewDecision, state: p.state, url: p.url })),
        note: null,
      };
    }
    const why = (r.stderr || "").trim();
    if (/auth login|not logged/i.test(why)) return { prs: null, note: "Pull requests don't show because gh isn't signed in. To sign in, run gh auth login in a terminal." };
    if (/no git remotes|none of the git remotes|not a github/i.test(why)) return { prs: null, note: "This repository has no GitHub remote, so there are no pull requests to show." };
    return { prs: null, note: `gh didn't list the pull requests: ${cut(why.split("\n").pop(), 90)}` };
  } catch (_e) {
    return { prs: null, note: "To see pull requests here, install the GitHub CLI (gh)." };
  }
}

// ---------------------------------------------------------------------------
// Agents and folders
// ---------------------------------------------------------------------------

/**
 * Where an agent works, best guess first: its session's folder, then its
 * terminal's. Pass the terminal and pane lists when asking for many agents:
 * each read of them copies the whole list.
 */
function agentDirs(a, ts = terminals(), ps = panes()) {
  const s = sessionFor(a.address);
  const t = ts.find((x) => x.address === a.address);
  const p = ps.find((x) => x.terminal === a.address);
  const dirs = [s?.cwd, t?.foreground?.cwd, p?.cwd, t?.cwd].filter(Boolean);
  // Last, the repo the agent works in when it started in a folder above it.
  return [...dirs, repoHome(dirs[0], a.address)].filter((d, i, all) => d && all.indexOf(d) === i);
}

function inside(dir, root) {
  if (!dir || !root) return false;
  return dir === root || dir.startsWith(root.endsWith("/") ? root : `${root}/`);
}

// ---------------------------------------------------------------------------
// The view
// ---------------------------------------------------------------------------

export default class TaskMap {
  init(p, cx) {
    this.pinned = typeof p?.folder === "string" && p.folder ? p.folder : null;
    this.size = { width: 420, height: 800 };
    this.dir = undefined; // the folders followed, one per line
    this.roots = new Map(); // folder -> git root, or "" for none
    this.repo = null; // { root, git, dir }
    this.resolving = false;
    this.plan = null; // { rel, path, text, parsed }
    this.git = null; // { root, at, def, worktrees, branches }
    this.pr = { prs: null, note: null, at: 0, root: null, busy: false };
    this.source = null; // "plan" or "git", when the person picked one
    this.open = new Set(); // phases shown in full
    this.allBranches = false;
    this.note = null;
    this.arm = new Arm();
    this.watch = null;
    this.watchRoot = null;
    this.gitBusy = false;
    this.closed = false;
    attach(this, cx);
    if (checking()) return;
    cx.timer.every(1000, (cx) => this.tick(cx));
    this.tick(cx);
  }

  close() {
    this.closed = true;
    this.stopWatch();
    detach(this);
  }

  // ---------------------------------------------------------------------------
  // Following and loading
  // ---------------------------------------------------------------------------

  /** The agent this map follows, and the folders to try for its repository. */
  subject() {
    if (this.pinned) return { agent: null, dirs: [this.pinned] };
    const ag = followed();
    if (ag) return { agent: ag, dirs: agentDirs(ag) };
    const f = focused();
    return { agent: null, dirs: f?.cwd ? [f.cwd, repoHome(f.cwd, f.terminal ?? null)].filter((d, i, all) => all.indexOf(d) === i) : [] };
  }

  /** False while the map is a hidden child of the console's stack. */
  shown() {
    const p = props() ?? {};
    if (p.overlay || this.pinned) return true;
    const stack = findNode(layout(), "panel-body");
    const mine = (stack?.children ?? []).find((c) => c?.content?.props?.view === "map");
    return !mine || !stack.active || stack.active === mine.id;
  }

  tick(cx) {
    if (this.closed) return;
    const now = Date.now();
    const want = this.subject().dirs.join("\n");
    if (want !== this.dir) {
      this.dir = want;
      this.resolving = true;
      cx.spawn(async (cx) => {
        await this.resolve(want, cx);
        cx.notify();
      });
    }
    const repo = this.repo;
    if (repo && !this.resolving && this.shown()) {
      if (!this.gitBusy && (!this.git || this.git.root !== repo.root || now - this.git.at >= GIT_MS)) {
        this.gitBusy = true;
        cx.spawn(async (cx) => {
          await this.loadAll(repo);
          this.gitBusy = false;
          cx.notify();
        });
      }
      if (repo.git && this.mode() === "git" && !this.pr.busy && (this.pr.root !== repo.root || now - this.pr.at >= PR_MS)) {
        this.askPrs(cx, repo);
      }
    }
    let redraw = false;
    if (this.arm.key && now >= this.arm.until) {
      this.arm.key = null;
      redraw = true;
    }
    if (this.note && !this.note.sticky && now - this.note.at >= NOTE_MS) {
      this.note = null;
      redraw = true;
    }
    if (redraw) cx.notify();
  }

  askPrs(cx, repo) {
    this.pr.busy = true;
    cx.spawn(async (cx) => {
      const got = await readPrs(repo.root);
      this.pr = { ...got, at: Date.now(), root: repo.root, busy: false };
      cx.notify();
    });
  }

  async rootOf(dir) {
    if (this.roots.has(dir)) return this.roots.get(dir);
    const r = await git(dir, ["rev-parse", "--show-toplevel"], 5000);
    const root = r.code === 0 ? r.stdout.trim() : "";
    this.roots.set(dir, root);
    return root;
  }

  /** Finds the repository for the followed folders and loads it. */
  async resolve(want, cx) {
    const dirs = want ? want.split("\n") : [];
    let next = null;
    for (const d of dirs) {
      const root = await this.rootOf(d);
      if (root) {
        next = { root, git: true, dir: d };
        break;
      }
    }
    // A folder outside git can still hold a plan file.
    if (!next && dirs[0]) next = { root: dirs[0], git: false, dir: dirs[0] };
    if (this.dir !== want) return; // the person looked elsewhere meanwhile
    if (next && this.repo && next.root === this.repo.root) {
      this.repo.dir = next.dir;
      this.resolving = false;
      return;
    }
    this.repo = next;
    this.plan = null;
    this.git = null;
    this.source = null;
    this.open = new Set();
    this.allBranches = false;
    this.arm.key = null;
    this.stopWatch();
    if (next) {
      this.gitBusy = true;
      await this.loadAll(next);
      this.gitBusy = false;
      if (this.repo === next) this.startWatch(next, cx);
    }
    this.resolving = false;
  }

  // Both loaders drop their result if the map moved to another repository
  // while they read, so a slow read never overwrites the new one's data.

  async loadPlan(repo) {
    for (const rel of PLAN_FILES) {
      const path = `${repo.root}/${rel}`;
      let text = null;
      try {
        text = await readTextFile(path);
      } catch (_e) {
        text = null;
      }
      if (text !== null) {
        if (this.repo !== repo || (this.plan?.path === path && this.plan.text === text)) return;
        this.plan = { rel, path, text, parsed: parsePlan(text, rel) };
        return;
      }
    }
    if (this.repo === repo) this.plan = null;
  }

  async loadGit(repo) {
    if (!repo.git) {
      if (this.repo === repo) this.git = { root: repo.root, at: Date.now(), def: null, worktrees: [], branches: [] };
      return;
    }
    const keep = this.git?.root === repo.root ? this.git : null;
    const def = keep ? keep.def : await defaultBranch(repo.root);
    const wt = await git(repo.root, ["worktree", "list", "--porcelain"]);
    const worktrees = wt.code === 0 ? parseWorktrees(wt.stdout) : [{ path: repo.root, branch: null, head: "", detached: false }];
    const branches = await readBranches(repo.root, def?.ref);
    if (this.repo === repo) this.git = { root: repo.root, at: Date.now(), def, worktrees, branches };
  }

  async loadAll(repo) {
    await this.loadPlan(repo);
    if (this.repo !== repo) return;
    await this.loadGit(repo);
  }

  /** Watches the repository for its plan file, until the map looks elsewhere. */
  startWatch(repo, cx) {
    // A plain folder is watched only when it holds a plan, and never the home folder whole.
    if (!repo.git && (!this.plan || repo.root === home())) return;
    const root = repo.root;
    const wanted = new Set(PLAN_FILES.map((rel) => `${root}/${rel}`));
    this.watchRoot = root;
    cx.spawn(async (cx) => {
      while (!this.closed && this.watchRoot === root) {
        let paths;
        try {
          this.watch = watchFolder(root);
          paths = await this.watch;
        } catch (_e) {
          return; // the 15-second refresh reads the plan anyway
        }
        if (this.closed || this.watchRoot !== root) return;
        // An empty batch can mean the watch was reclaimed: read again to be sure.
        if (paths.length === 0 || paths.includes(root) || paths.some((x) => wanted.has(x))) {
          const before = this.plan?.text;
          await this.loadPlan(repo);
          if (this.plan?.text !== before) cx.notify();
          if (paths.length === 0) await cx.sleep(2000);
        }
      }
    });
  }

  stopWatch() {
    this.watchRoot = null;
    if (this.watch) {
      try {
        this.watch.cancel();
      } catch (_e) { /* already settled */ }
    }
    this.watch = null;
  }

  // ---------------------------------------------------------------------------
  // What to draw
  // ---------------------------------------------------------------------------

  /** The source on show: the person's choice, else the plan when there is one. */
  mode() {
    if (this.source === "plan" && this.plan) return "plan";
    if (this.source === "git" && this.repo?.git) return "git";
    return this.plan ? "plan" : "git";
  }

  /** The agents working in this repository, each with the worktree it is in. */
  agentsHere() {
    const list = [];
    const trees = (this.git?.worktrees ?? []).slice().sort((a, b) => b.path.length - a.path.length);
    const ts = terminals();
    const ps = panes();
    for (const a of agents()) {
      if (String(a.address).includes("/")) continue; // another machine
      const dirs = agentDirs(a, ts, ps);
      let tree = null;
      for (const d of dirs) {
        tree = trees.find((w) => inside(d, w.path)) ?? null;
        if (tree) break;
      }
      if (!tree && !trees.length && dirs.some((d) => inside(d, this.repo?.root))) tree = { path: this.repo.root, branch: null, head: "" };
      if (tree) list.push({ agent: a, tree, session: sessionFor(a.address) });
    }
    return list;
  }

  /** Where a prompt from this map goes: the followed agent, when it works here. */
  target(here) {
    const { agent } = this.subject();
    return agent ? here.find((h) => h.agent.address === agent.address) ?? null : null;
  }

  // ---------------------------------------------------------------------------
  // Drawing: shared parts
  // ---------------------------------------------------------------------------

  chip(key, a) {
    return agentChip(`chip-${key}-${a.address}`, a);
  }

  seg(id, word, on, pick) {
    return div().id(id).px(7).h(20).flex().items_center().rounded(3)
      .border_1().border_color(on ? C.edgeHi : C.line).bg(on ? C.selected : C.black)
      .font_family(FONT.mono).text_size(9.5).text_color(on ? C.green : C.pale)
      .cursor_pointer().hover((s) => s.bg(C.hover))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        pick();
        cx.notify();
      })
      .child(word.toUpperCase());
  }

  titleRight() {
    const mode = this.mode();
    const both = Boolean(this.plan) && Boolean(this.repo?.git);
    return h_flex().gap(4).items_center()
      .when(both, (el) => el
        .child(this.seg("src-plan", "Plan", mode === "plan", () => { this.source = "plan"; }))
        .child(this.seg("src-git", "Branches", mode === "git", () => { this.source = "git"; })))
      .when(Boolean(this.repo), (el) => el.child(div().id("map-refresh").ml(2).p(4).rounded(3).cursor_pointer()
        .hover((s) => s.bg(C.hover)).tooltip("Read the plan and the branches again")
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => this.refresh(cx))
        .child(icon("refresh", 12, C.pale))));
  }

  refresh(cx) {
    const repo = this.repo;
    if (!repo || this.gitBusy) return;
    this.gitBusy = true;
    cx.spawn(async (cx) => {
      await this.loadAll(repo);
      this.gitBusy = false;
      cx.notify();
      if (repo.git && this.mode() === "git" && !this.pr.busy) this.askPrs(cx, repo);
    });
  }

  /** The strip under the title: the repository, its branch and the agent followed. */
  strip(here) {
    const repo = this.repo;
    const { agent } = this.subject();
    const tree = (this.git?.worktrees ?? []).slice().sort((a, b) => b.path.length - a.path.length).find((w) => inside(repo.dir, w.path));
    const branch = tree?.branch ?? (tree?.detached ? "detached" : null);
    const mine = agent ? here.find((h) => h.agent.address === agent.address) : null;
    return h_flex().flex_none().h(34).px(12).gap(8).items_center().justify_between().border_b_1().border_color(C.line)
      .child(h_flex().id("map-repo").gap(6).items_center().min_w(0).flex_1()
        .tooltip(tilde(repo.root, home()))
        .child(icon(repo.git ? "git" : "files", 12, C.pale))
        .child(div().flex_none().max_w(170).truncate().font_family(FONT.mono).text_size(11.5).text_color(C.white).child(base(this.git?.worktrees?.[0]?.path ?? repo.root)))
        .when(Boolean(branch), (el) => el.child(div().min_w(0).truncate().font_family(FONT.mono).text_size(10.5).text_color(C.pale).child(branch))))
      .when(Boolean(mine), (el) => el.child(this.chip("follow", mine.agent)))
      .when(!mine && !this.pinned, (el) => el.child(div().flex_none().text_size(11).text_color(C.dim).child("No agent here")));
  }

  /** An amber line naming the agents in this repository that wait for you. */
  waiting(here) {
    const need = here.filter((h) => h.agent.status === "blocked");
    if (!need.length) return null;
    return h_flex().flex_none().mx(12).mt(10).px(10).py(7).gap(8).items_center().flex_wrap().rounded(5)
      .border_1().border_color(C.amber).bg(C.amberWash)
      .child(dot(C.amber, true, 7))
      .child(div().font_family(FONT.mono).text_size(10.5).text_color(C.amber).child(need.length === 1 ? "WAITING FOR YOU" : `${need.length} WAITING FOR YOU`))
      .children(need.map((h) => this.chip("wait", h.agent)));
  }

  // ---------------------------------------------------------------------------
  // Drawing: the plan
  // ---------------------------------------------------------------------------

  /** Where each agent is in the plan: task id -> [{ agent, how }]. */
  marks(plan, here, target) {
    const out = new Map();
    const put = (task, agent, how) => {
      if (!out.has(task.id)) out.set(task.id, []);
      out.get(task.id).push({ agent, how });
    };
    for (const h of here) {
      const todo = (h.session?.todos ?? []).find((t) => t.status === "in_progress");
      const task = todo ? matchTask(plan, todo) : null;
      if (task) {
        put(task, h.agent, "now");
      } else if (target && h.agent.address === target.agent.address) {
        const next = plan.phases.flatMap((p) => p.tasks).find((t) => !t.done);
        if (next) put(next, h.agent, "next");
      }
    }
    return out;
  }

  sendTask(cx, target, phase, task) {
    const a = target.agent;
    const name = cut(agentName(a), 40);
    const text = `Work on this task from ${this.plan.rel}, under "${phase.title}": ${task.text}`;
    this.note = { text: `Sending the task to ${name}.`, colour: C.pale, at: Date.now(), sticky: true };
    cx.spawn(async (cx) => {
      let r;
      try {
        r = await sendText(a.address, text);
      } catch (e) {
        r = { code: -1, stdout: "", stderr: String(e?.message ?? e) };
      }
      this.note = r.code === 0
        ? { text: `Sent the task to ${name}.`, colour: C.green, at: Date.now() }
        : { text: sendError(r, name, "the task"), colour: C.amber, at: Date.now() };
      cx.notify();
    });
  }

  checkbox(t) {
    const colour = t.done ? C.green : t.blocked ? C.amber : C.edge;
    return div().flex_none().mt(2).w(12).h(12).rounded(2).border_1().border_color(colour).bg(t.done ? C.green : C.black)
      .flex().items_center().justify_center().text_size(9).font_semibold().text_color(t.done ? C.black : C.amber)
      .child(t.done ? "✓" : t.blocked ? "!" : "");
  }

  /** The connector a subtask hangs from. */
  elbowSmall(depth) {
    return h_flex().flex_none().children(Array.from({ length: depth }, (_v, i) => div().relative().w(12).h(16).flex_none()
      .when(i === depth - 1, (el) => el
        .child(div().absolute().left(4).top(-5).w(1).h(13).bg(C.edge))
        .child(div().absolute().left(4).top(8).w(7).h(1).bg(C.edge)))));
  }

  taskRow(phase, t, marks, target) {
    const key = `task-${t.id}`;
    const here = marks.get(t.id) ?? [];
    const can = Boolean(target) && !t.done;
    const armed = can && this.arm.armed(key);
    const name = target ? cut(agentName(target.agent), 40) : "";
    const waiting = here.some((m) => m.agent.status === "blocked");
    let row = h_flex().id(key).items_start().gap(7).py(4).px(6).rounded(4).border_1()
      .border_color(armed ? C.green : here.length ? (waiting ? C.amber : C.edge) : C.clear)
      .bg(armed ? C.selected : here.length ? C.hover : C.clear)
      .when(t.depth > 0, (el) => el.child(this.elbowSmall(t.depth)))
      .child(this.checkbox(t))
      .child(v_flex().flex_1().min_w(0).gap(5)
        .child(div().text_size(12).text_color(t.done ? C.dim : C.white).child(cut(t.text, 180)))
        .when(here.length > 0, (el) => el.child(h_flex().gap(5).items_center().flex_wrap()
          .children(here.map((m) => h_flex().gap(5).items_center()
            .child(m.how === "now" ? tag("Now", waiting ? C.amber : C.green, true) : tag("Next", C.pale))
            .child(this.chip(`at-${t.id}`, m.agent))))))
        .when(armed, (el) => el.child(div().font_family(FONT.mono).text_size(10).text_color(C.green).child(`Click again to send this task to ${name}.`))))
      .when(t.blocked && !t.done, (el) => el.child(tag("Blocked", C.amber)));
    if (can) {
      row = row.cursor_pointer().hover((s) => s.bg(C.hover))
        .tooltip(here.some((m) => m.how === "now") ? `${name} is on this task. To send it again, click twice.` : `To send this task to ${name}, click twice.`)
        .on_click((_e, cx) => {
          if (this.arm.press(key)) this.sendTask(cx, target, phase, t);
          cx.notify();
        });
    }
    return row;
  }

  phaseCard(p, marks, target, inner) {
    const hasMark = p.tasks.some((t) => marks.has(t.id));
    const allDone = p.done === p.total;
    const opened = this.open.has(p.id);
    const folded = allDone && !opened && !hasMark;
    let rows = [];
    let hidden = 0;
    if (!folded) {
      if (opened || p.tasks.length <= FIRST_TASKS) {
        rows = p.tasks;
      } else {
        rows = p.tasks.filter((t, i) => i < FIRST_TASKS || marks.has(t.id) || (t.blocked && !t.done));
        hidden = p.tasks.length - rows.length;
      }
    }
    const toggle = (_e, cx) => {
      if (this.open.has(p.id)) this.open.delete(p.id);
      else this.open.add(p.id);
      cx.notify();
    };
    const blocked = p.tasks.some((t) => t.blocked && !t.done);
    return glass(`card-${p.id}`).px(10).py(8).gap(6).border_color(hasMark ? C.edge : C.line)
      .child(h_flex().gap(8).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_semibold().text_color(allDone ? C.pale : C.white).child(p.title))
        .when(blocked, (el) => el.child(tag("Blocked", C.amber)))
        .child(div().flex_none().font_family(FONT.mono).text_size(11).text_color(allDone ? C.mint : C.pale).child(`${p.done}/${p.total}`)))
      .child(bar((100 * p.done) / p.total, { w: inner, h: 4, colour: allDone ? C.mint : C.green }))
      .when(folded, (el) => el.child(h_flex().gap(8).items_center()
        .child(div().text_size(11.5).text_color(C.dim).child(`All ${plural(p.total, "task")} done.`))
        .child(link(`more-${p.id}`, "Show tasks", toggle))))
      .when(rows.length > 0, (el) => el.child(v_flex().gap(1).children(rows.map((t) => this.taskRow(p, t, marks, target)))))
      .when(hidden > 0, (el) => el.child(link(`more-${p.id}`, `Show all ${plural(p.total, "task")}`, toggle)))
      .when(opened && (p.tasks.length > FIRST_TASKS || allDone), (el) => el.child(link(`more-${p.id}`, allDone ? "Hide tasks" : "Show fewer tasks", toggle)));
  }

  /** A phase card on the spine, with its node. */
  spineRow(i, n, state, card) {
    const colour = { done: C.mint, here: C.green, blocked: C.amber, todo: C.edge }[state];
    // No animation: a loop here would repaint the whole window all the time.
    const node = div().absolute().left(3).top(10).w(12).h(12).rounded(6).border_2().border_color(colour)
      .bg(state === "done" || state === "here" ? colour : C.black);
    const gutter = div().relative().w(18).flex_none()
      .when(i > 0, (el) => el.child(div().absolute().left(8).top(0).h(12).w(2).bg(C.edge)))
      .when(i < n - 1, (el) => el.child(div().absolute().left(8).top(20).bottom(0).w(2).bg(C.edge)))
      .child(node);
    return h_flex().items_stretch().child(gutter).child(v_flex().flex_1().min_w(0).pb(i < n - 1 ? 10 : 0).child(card));
  }

  planBody(here, target) {
    const plan = this.plan.parsed;
    const w = this.size.width;
    if (!plan.total) {
      return [empty(`${this.plan.rel} has no tasks.`, "Tasks are lines that start with - [ ] under a heading.")];
    }
    const marks = this.marks(plan, here, target);
    const inner = Math.max(120, w - 24 - 18 - 22);
    const n = plan.phases.length;
    const out = [
      v_flex().gap(6).pt(12).pb(12)
        .child(h_flex().items_center().justify_between()
          .child(label(this.plan.rel, C.white))
          .child(div().text_size(11.5).text_color(C.pale).child(`${plan.done} of ${plural(plan.total, "task")} done`)))
        .child(bar((100 * plan.done) / plan.total, { w: Math.max(120, w - 24), h: 6, colour: plan.done === plan.total ? C.mint : C.green })),
    ];
    plan.phases.forEach((p, i) => {
      const hasMark = p.tasks.some((t) => marks.has(t.id));
      const state = p.done === p.total ? "done" : hasMark ? "here" : p.tasks.some((t) => t.blocked && !t.done) ? "blocked" : "todo";
      out.push(this.spineRow(i, n, state, this.phaseCard(p, marks, target, inner)));
    });
    if (!target) {
      out.push(div().pt(12).text_size(11).text_color(C.dim).child("To send a task from here, go to an agent that works in this repository."));
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Drawing: branches, worktrees and pull requests
  // ---------------------------------------------------------------------------

  /** The branches as a tree: pull requests under their base, the rest under the default branch. */
  tree(here) {
    const g = this.git;
    const prs = this.pr.root === this.repo.root ? this.pr.prs ?? [] : [];
    const def = g.def?.name ?? g.worktrees[0]?.branch ?? "HEAD";
    const byName = new Map(g.branches.map((b) => [b.name, b]));
    const prByHead = new Map(prs.map((p) => [p.head, p]));
    const nodes = new Map();
    const node = (name) => {
      if (!nodes.has(name)) nodes.set(name, { name, branch: byName.get(name) ?? null, pr: prByHead.get(name) ?? null, trees: [], agents: [], children: [] });
      return nodes.get(name);
    };
    const nameOf = (w) => w.branch ?? (w.head ? `detached ${w.head.slice(0, 7)}` : def);
    node(def);
    for (const w of g.worktrees) node(nameOf(w)).trees.push(w);
    for (const h of here) node(nameOf(h.tree)).agents.push(h.agent);
    for (const p of prs) {
      node(p.head);
      let b = p.base;
      const seen = new Set();
      while (b && !seen.has(b)) {
        seen.add(b);
        node(b);
        b = prByHead.get(b)?.base;
      }
    }
    // Other branches: by default only recent ones with work the default branch lacks.
    const rest = g.branches.filter((b) => !nodes.has(b.name));
    const live = rest.filter((b) => b.ahead === null || b.ahead > 0);
    const shownRest = this.allBranches ? rest : live.slice(0, FIRST_BRANCHES);
    for (const b of shownRest) node(b.name);
    const hidden = rest.length - shownRest.length;

    const parentOf = (name) => {
      if (name === def) return null;
      const up = prByHead.get(name)?.base;
      if (!up || !nodes.has(up)) return def;
      // A loop of bases hangs from the default branch.
      let at = up;
      for (let i = 0; i < 50 && at && at !== def; i += 1) {
        if (at === name) return def;
        at = prByHead.get(at)?.base;
      }
      return up;
    };
    for (const n of nodes.values()) {
      const up = parentOf(n.name);
      if (up) node(up).children.push(n);
    }
    const when = (n) => n.branch?.at ?? 0;
    for (const n of nodes.values()) {
      n.children.sort((a, b) => (b.agents.length > 0) - (a.agents.length > 0) || (b.pr ? 1 : 0) - (a.pr ? 1 : 0) || when(b) - when(a) || (b.pr?.number ?? 0) - (a.pr?.number ?? 0));
    }
    return { root: nodes.get(def), def, hidden, total: g.branches.length };
  }

  aheadBehind(id, b, ref) {
    if (!b || b.ahead === null || (b.ahead === 0 && b.behind === 0)) return null;
    return h_flex().id(id).flex_none().gap(5).items_center().font_family(FONT.mono).text_size(10)
      .tooltip(`${plural(b.ahead, "commit")} ahead of ${ref} and ${b.behind} behind`)
      .when(b.ahead > 0, (el) => el.child(div().text_color(C.green).child(`↑${b.ahead}`)))
      .when(b.behind > 0, (el) => el.child(div().text_color(C.dim).child(`↓${b.behind}`)));
  }

  review(pr) {
    if (pr.draft) return tag("Draft", C.dim);
    if (pr.review === "APPROVED") return tag("Approved", C.green);
    if (pr.review === "CHANGES_REQUESTED") return tag("Changes requested", C.amber);
    if (pr.review === "REVIEW_REQUIRED") return tag("Review required", C.pale);
    return null;
  }

  branchCard(n, t) {
    const isDef = n.name === t.def;
    const b = n.branch;
    const pr = n.pr;
    const slug = n.name.replace(/[^A-Za-z0-9_-]/g, "_");
    const ab = this.aheadBehind(`ab-${slug}`, b, this.git.def?.ref ?? t.def);
    const rv = pr ? this.review(pr) : null;
    const trees = n.trees.filter((w) => !(isDef && w.path === this.git.worktrees[0]?.path));
    const meta = [];
    if (b?.at) meta.push(ago(b.at));
    if (!b && !n.name.startsWith("detached") && !isDef) meta.push("Not on this computer");
    if (b?.gone) meta.push("Remote branch deleted");
    const hasMeta = meta.length > 0 || Boolean(rv) || isDef || trees.length > 0;
    return glass(`br-${slug}`).px(10).py(7).gap(4).border_color(n.agents.length ? C.edge : C.line)
      .child(h_flex().gap(6).items_center()
        .when(Boolean(pr), (el) => el.child(div().id(`pr-${slug}`).flex_none().px(5).h(18).flex().items_center().rounded(3)
          .border_1().border_color(C.edge).font_family(FONT.mono).text_size(10).text_color(C.white)
          .cursor_pointer().hover((s) => s.bg(C.hover)).tooltip(`Open pull request ${pr.number} on GitHub`)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => { if (pr.url) cx.open_url(pr.url); })
          .child(`#${pr.number}`)))
        .when(!pr, (el) => el.child(icon(isDef ? "git" : "worktrees", 12, C.pale)))
        .child(div().flex_1().min_w(0).truncate().font_family(FONT.mono).text_size(11.5).text_color(C.white).child(n.name))
        .when(Boolean(ab), (el) => el.child(ab)))
      .when(Boolean(pr), (el) => el.child(div().truncate().text_size(12).text_color(C.white).child(pr.title)))
      .when(!pr && Boolean(b?.subject), (el) => el.child(div().truncate().text_size(11.5).text_color(C.pale).child(b.subject)))
      .when(hasMeta, (el) => el.child(h_flex().gap(6).items_center().min_w(0)
        .when(isDef, (e) => e.child(tag("Default", C.pale)))
        .when(Boolean(rv), (e) => e.child(rv))
        .when(trees.length > 0, (e) => e.child(div().id(`wt-${slug}`).flex_none()
          .tooltip(trees.map((w) => tilde(w.path, home())).join(", "))
          .child(tag(trees.length > 1 ? `${trees.length} worktrees` : "Worktree", C.mint))))
        .child(div().min_w(0).truncate().text_size(10.5).text_color(C.dim).child(meta.join(" · ")))))
      .when(n.agents.length > 0, (el) => el.child(h_flex().pt(2).gap(5).flex_wrap()
        .children(n.agents.map((a) => this.chip(`br-${slug}`, a)))));
  }

  vline() {
    return div().ml(9).w(2).h(10).flex_none().bg(C.edge);
  }

  elbow(last) {
    return div().relative().w(20).flex_none()
      .child(div().absolute().left(9).top(0).w(2).bg(C.edge).when(last, (el) => el.h(22)).when(!last, (el) => el.bottom(0)))
      .child(div().absolute().left(9).top(21).w(11).h(2).bg(C.edge));
  }

  /** A card and what stacks on it: one child goes straight down, several branch off. */
  treeEl(n, t) {
    const col = v_flex().min_w(0).child(this.branchCard(n, t));
    if (n.children.length === 1) return col.child(this.vline()).child(this.treeEl(n.children[0], t));
    if (n.children.length > 1) {
      return col.children(n.children.map((k, i) => h_flex().items_stretch().min_w(0)
        .child(this.elbow(i === n.children.length - 1))
        .child(v_flex().flex_1().min_w(0).pt(8).child(this.treeEl(k, t)))));
    }
    return col;
  }

  gitBody(here) {
    if (!this.git) return [empty("Reading the branches.")];
    const t = this.tree(here);
    const prs = this.pr.root === this.repo.root ? this.pr.prs : null;
    const out = [
      h_flex().pt(12).pb(10).items_center().justify_between()
        .child(label(prs ? "Branches and pull requests" : "Branches", C.white))
        .child(div().text_size(11.5).text_color(C.pale).child(prs ? plural(prs.length, "open pull request") : plural(this.git.branches.length, "branch", "branches"))),
      this.treeEl(t.root, t),
    ];
    if (t.hidden > 0 || this.allBranches) {
      out.push(h_flex().pt(10).child(link("map-all-branches", this.allBranches ? "Show fewer branches" : `Show all ${plural(t.total, "branch", "branches")}`, (_e, cx) => {
        this.allBranches = !this.allBranches;
        cx.notify();
      })));
    }
    if (this.pr.root === this.repo.root && this.pr.note) out.push(div().pt(10).text_size(11).text_color(C.dim).child(this.pr.note));
    else if (!prs) out.push(div().pt(10).text_size(11).text_color(C.dim).child("Asking GitHub for the pull requests."));
    return out;
  }

  // ---------------------------------------------------------------------------

  render() {
    const root = v_flex().id("map").size_full().bg(C.black).overflow_hidden()
      .on_size_change((size, cx) => {
        if (Math.abs(size.width - this.size.width) >= 1) {
          this.size = size;
          cx.notify();
        }
      })
      .child(title("Task map", this.titleRight()));
    if (!this.repo) {
      if (this.resolving) return root.child(empty("Finding the repository."));
      return root.child(empty("No agent or terminal in view.", "The map follows the agent you're looking at."));
    }
    const here = this.agentsHere();
    const target = this.target(here);
    const mode = this.mode();
    let body;
    if (mode === "plan") body = this.planBody(here, target);
    else if (this.repo.git) body = this.gitBody(here);
    else body = [empty("This folder has no plan file and isn't a git repository.", "To see a task map here, add a PLAN.md file with tasks written as - [ ] lines.")];
    const wait = this.waiting(here);
    return root
      .child(this.strip(here))
      .when(Boolean(wait), (el) => el.child(wait))
      .when(Boolean(this.note), (el) => el.child(div().flex_none().mx(12).mt(8).text_size(11.5).text_color(this.note.colour).child(this.note.text)))
      .child(scroll("map-scroll").px(12).pb(16).children(body));
  }
}
