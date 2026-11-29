// The git panel: the repo's commit graph, its pull requests as stacks, and
// its issues (with Linear's when a key is set), so the thread isn't lost
// jumping to GitHub. It follows the focused terminal's repo and only reads:
// it never commits, pushes, checks out or deletes anything.

import { div } from "gpui-kit";
import { h_flex, v_flex, v_virtual_list, Scrollbar } from "gpui-base";
import { exec, checking } from "herdr";
import { C, FONT } from "../kit/theme.js";
import { attach, detach } from "../kit/store.js";
import { title, tag, icon, spinner, empty, scroll, link, Arm } from "../kit/ui.js";
import { cut, plural } from "../kit/format.js";
import { openUrl } from "../kit/platform.js";
import { parseLog, settleRefs, layoutGraph, ciCounts, stackPulls, reviewState, ghTrouble } from "./git-model.js";
import {
  RepoFollow, git, gh, agentChoices, chosen, agentPicker, agentName, sendTo, isShown, quiet, countLabel, armButton, noRepoHint,
} from "./git-repo.js";

const REFRESH_MS = 30_000;
const ROW = 36; // a commit row
const LINE = 16; // a line of an open commit
const LANE_COLOURS = [C.green, C.blue, C.violet, C.mint, "#38d6c4", "#ff8ad8", C.pale, "#b8f55a"];
const TABS = [["graph", "Graph"], ["prs", "Pull requests"], ["issues", "Issues"]];
const PR_FIELDS = "number,title,headRefName,baseRefName,isDraft,state,reviewDecision,statusCheckRollup,url,author";
const ISSUE_FIELDS = "number,title,labels,assignees,updatedAt,url";
const LINEAR_QUERY = `query {
  viewer {
    assignedIssues(first: 30, orderBy: updatedAt, filter: { state: { type: { nin: ["completed", "canceled"] } } }) {
      nodes { identifier title url updatedAt state { name type } team { key } }
    }
  }
}`;

const laneColour = (slot) => LANE_COLOURS[((slot % LANE_COLOURS.length) + LANE_COLOURS.length) % LANE_COLOURS.length];

/** How long ago, in one unit: 40s, 12m, 5h, 17d. */
function age(at, now) {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 48 * 3600) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

const STAT = /^ (.+?)\s+\|\s+(\d+|Bin.*?)\s*([+-]*)$/;

/** Text broken into lines of at most n characters, at spaces where it can. */
function wrap(text, n) {
  const out = [];
  let rest = text;
  while (rest.length > n) {
    let cut = rest.lastIndexOf(" ", n);
    if (cut < n / 2) cut = n;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^ /, "");
  }
  out.push(rest);
  return out;
}

function firstLine(text) {
  return String(text ?? "").trim().split("\n").filter(Boolean).pop() ?? "";
}

export default class Git {
  init(props, cx) {
    this.viewName = props?.view ?? "git";
    this.tab = "graph";
    this.repo = new RepoFollow();
    this.arm = new Arm();
    this.pick = null;
    this.lastRefresh = 0;
    this.loading = 0;
    this.size = { width: 420, height: 800 };
    this.clearData();
    attach(this, cx);
    if (checking()) return;
    cx.timer.every(1000, (cx) => this.tick(cx));
    this.tick(cx);
  }

  close() {
    detach(this);
  }

  clearData() {
    this.graph = { commits: [], rows: [], width: 0, error: null, at: 0 };
    this.opened = new Map(); // sha -> { lines: [], loading }
    this.items = [];
    this.sizes = [];
    this.prs = { list: null, groups: [], trouble: null, error: null };
    this.issues = { list: null, trouble: null, error: null };
    this.linear = { state: "unknown", list: [], error: null };
    this.note = null; // { text, colour }
  }

  tick(cx) {
    // Hidden, the panel neither follows the focus nor reads anything.
    if (!isShown(this.viewName)) return;
    this.repo.tick(cx, (cx) => {
      this.clearData();
      this.lastRefresh = 0;
      this.refresh(cx);
    });
    if (this.repo.root && Date.now() - this.lastRefresh >= REFRESH_MS) this.refresh(cx);
  }

  // ---------------------------------------------------------------------------
  // Reading git and GitHub
  // ---------------------------------------------------------------------------

  refresh(cx) {
    const root = this.repo.root;
    if (!root || this.loading > 0) return;
    this.lastRefresh = Date.now();
    this.loading = 3;
    const done = (cx) => { this.loading = Math.max(0, this.loading - 1); cx.notify(); };
    cx.spawn(async (cx) => { await this.loadGraph(root); done(cx); });
    cx.spawn(async (cx) => { await this.loadPulls(root); done(cx); });
    cx.spawn(async (cx) => { await this.loadIssues(root); done(cx); });
    if (this.linear.state === "unknown" || this.tab === "issues") cx.spawn(async (cx) => { await this.loadLinear(); cx.notify(); });
    cx.notify();
  }

  async loadGraph(root) {
    const [log, remotes] = await Promise.all([
      git(root, ["log", "--all", "--topo-order", "--format=%H%x1f%P%x1f%D%x1f%s%x1f%an%x1f%ct", "-n", "150"]),
      git(root, ["remote"]),
    ]);
    if (root !== this.repo.root) return;
    this.repo.branch = await this.repo.readBranch();
    if (!log.ok) {
      this.graph = { ...this.graph, error: firstLine(log.err) || "git log stopped without output." };
      return;
    }
    const commits = settleRefs(parseLog(log.out), remotes.out.split("\n").map((s) => s.trim()).filter(Boolean));
    const { rows, width } = layoutGraph(commits);
    this.graph = { commits, rows, width, error: null, at: Date.now() };
    const keep = new Set(commits.map((c) => c.sha));
    for (const sha of [...this.opened.keys()]) if (!keep.has(sha)) this.opened.delete(sha);
    this.buildItems();
  }

  async loadPulls(root) {
    const [r, trunk] = await Promise.all([gh(root, ["pr", "list", "--json", PR_FIELDS, "--limit", "40"]), this.repo.trunk()]);
    if (root !== this.repo.root) return;
    if (!r.ok) {
      this.prs = { list: null, groups: [], trouble: r.missing ? "missing" : ghTrouble("", r.err), error: firstLine(r.err) };
      return;
    }
    try {
      const list = JSON.parse(r.out || "[]");
      this.prs = { list, groups: stackPulls(list, trunk), trouble: null, error: null };
    } catch (_e) {
      this.prs = { list: null, groups: [], trouble: "other", error: "GitHub sent an answer the panel can't read." };
    }
  }

  async loadIssues(root) {
    const r = await gh(root, ["issue", "list", "--json", ISSUE_FIELDS, "--limit", "30"]);
    if (root !== this.repo.root) return;
    if (!r.ok) {
      this.issues = { list: null, trouble: r.missing ? "missing" : ghTrouble("", r.err), error: firstLine(r.err) };
      return;
    }
    try {
      this.issues = { list: JSON.parse(r.out || "[]"), trouble: null, error: null };
    } catch (_e) {
      this.issues = { list: null, trouble: "other", error: "GitHub sent an answer the panel can't read." };
    }
  }

  async loadLinear() {
    let key = "";
    try {
      const r = await exec("printenv", ["LINEAR_API_KEY"], { timeout: 5000 });
      key = r.code === 0 ? r.stdout.trim() : "";
    } catch (_e) { key = ""; }
    if (!key) {
      this.linear = { state: "none", list: [], error: null };
      return;
    }
    try {
      const res = await fetch("https://api.linear.app/graphql", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: key },
        body: JSON.stringify({ query: LINEAR_QUERY }),
      });
      const body = await res.json();
      if (!res.ok || body.errors) {
        this.linear = { state: "error", list: [], error: body?.errors?.[0]?.message ?? `Linear answered ${res.status}.` };
        return;
      }
      this.linear = { state: "ok", list: body.data?.viewer?.assignedIssues?.nodes ?? [], error: null };
    } catch (e) {
      this.linear = { state: "error", list: [], error: String(e?.message ?? e) };
    }
  }

  openCommit(sha, cx) {
    if (this.opened.has(sha)) {
      this.opened.delete(sha);
      this.buildItems();
      cx.notify();
      return;
    }
    this.opened.set(sha, { lines: [], loading: true });
    this.buildItems();
    cx.notify();
    const root = this.repo.root;
    cx.spawn(async (cx) => {
      const r = await git(root, ["show", "--stat=64", "--format=%B", sha]);
      if (!this.opened.has(sha)) return;
      const subject = this.graph.commits.find((c) => c.sha === sha)?.subject ?? "";
      const raw = (r.ok ? r.out : r.err || "git show stopped without output.").replace(/\s+$/, "").split("\n").map((l) => l.replace(/\t/g, "  ").replace(/\s+$/, ""));
      // The subject is on the row already; one blank line is enough between parts.
      if (raw[0] === subject) raw.shift();
      const all = raw.filter((l, k) => l !== "" || (k > 0 && raw[k - 1] !== ""));
      while (all[0] === "") all.shift();
      const lines = all.slice(0, 40);
      if (all.length > 40) lines.push(`${plural(all.length - 40, "more line")} not shown`);
      this.opened.set(sha, { lines, loading: false });
      this.buildItems();
      cx.notify();
    });
  }

  /** The graph list's items: a row per commit, and the lines of each open one. */
  buildItems() {
    const items = [];
    this.graph.commits.forEach((c, i) => {
      items.push({ key: `c:${c.sha}`, kind: "commit", i, h: ROW });
      const open = this.opened.get(c.sha);
      if (!open) return;
      const lines = open.loading ? ["Reading the commit…"] : open.lines;
      // A message line wraps to the panel; a file line from --stat keeps its shape.
      const room = Math.max(24, Math.floor((this.size.width - 70) / 6.1));
      let n = 0;
      for (const text of lines) {
        const parts = STAT.test(text) || text.length <= room ? [text] : wrap(text, room);
        for (const part of parts) items.push({ key: `d:${c.sha}:${n++}`, kind: "line", i, text: part, h: LINE });
      }
      items.push({ key: `e:${c.sha}`, kind: "gap", i, h: 8 });
    });
    this.items = items;
    this.sizes = items.map((x) => x.h);
  }

  // ---------------------------------------------------------------------------
  // Messages to the agent
  // ---------------------------------------------------------------------------

  ask(text, cx) {
    const choices = agentChoices(this.repo.root);
    const address = chosen(choices, this.pick);
    if (!address) return;
    const who = agentName(address);
    this.note = { text: `Sending to ${who}…`, colour: C.pale };
    cx.spawn(async (cx) => {
      const err = await sendTo(address, text);
      this.note = err ? { text: `The message didn't reach ${who}: ${err}`, colour: C.red } : { text: `Sent to ${who}.`, colour: C.green };
      cx.notify();
    });
  }

  // ---------------------------------------------------------------------------
  // Drawing
  // ---------------------------------------------------------------------------

  /** How many lanes the rows in view need, so the graph is as narrow as it can be. */
  laneCount(items) {
    let w = 1;
    for (const it of items) {
      const row = this.graph.rows[it.i];
      if (!row) continue;
      if (it.kind !== "commit") { w = Math.max(w, row.bottom.length); continue; }
      w = Math.max(w, row.top.length, row.bottom.length, row.lane + 1, ...row.joins.map((x) => Math.max(x.from, x.to) + 1));
    }
    return w;
  }

  lanes(row, h, through, w) {
    const sp = Math.max(4, Math.min(9, Math.floor(72 / Math.max(1, w))));
    const gw = Math.max(18, w * sp + 8);
    const x = (j) => 4 + j * sp + sp / 2;
    const mid = Math.round(h / 2);
    const kids = [];
    const line = (j, top, height, colour) => kids.push(div().absolute().left(x(j) - 0.75).top(top).w(1.5).h(height).bg(laneColour(colour)));
    if (through) {
      row.bottom.forEach((c, j) => { if (c >= 0) line(j, 0, h, c); });
    } else {
      const n = Math.max(row.top.length, row.bottom.length);
      for (let j = 0; j < n; j++) {
        const t = row.top[j] ?? -1;
        const b = row.bottom[j] ?? -1;
        if (t >= 0 && b >= 0 && t === b) line(j, 0, h, t);
        else {
          if (t >= 0) line(j, 0, mid, t);
          if (b >= 0) line(j, mid, h - mid, b);
        }
      }
      for (const jn of row.joins) {
        const a = Math.min(x(jn.from), x(jn.to));
        const b = Math.max(x(jn.from), x(jn.to));
        kids.push(div().absolute().left(a).top(mid - 0.75).w(b - a).h(1.5).bg(laneColour(jn.colour)));
      }
      const colour = laneColour(row.colour);
      const size = row.merge ? 7 : 9;
      kids.push(div().absolute().left(x(row.lane) - size / 2).top(mid - size / 2).w(size).h(size).rounded(size)
        .border_1().border_color(colour).bg(row.merge ? C.black : colour));
    }
    return div().relative().flex_none().w(gw).h(h).children(kids);
  }

  refTags(c) {
    const locals = new Set(c.refs.filter((r) => r.kind === "branch" || r.kind === "head").map((r) => r.name));
    const shown = c.refs.filter((r) => r.kind !== "detached" && !(r.kind === "remote" && locals.has(r.name.split("/").slice(1).join("/"))));
    const tags = shown.slice(0, 2).map((r) => {
      if (r.kind === "head") return tag(cut(r.name, 22), C.pale);
      if (r.kind === "tag") return tag(cut(r.name, 18), C.violet);
      if (r.kind === "remote") return tag(cut(r.name, 24), C.dim);
      return tag(cut(r.name, 22), C.pale);
    });
    if (shown.length > 2) tags.push(div().flex_none().font_family(FONT.mono).text_size(9.5).text_color(C.dim).child(`+${shown.length - 2}`));
    return tags;
  }

  graphItem(it, now, w) {
    const c = this.graph.commits[it.i];
    const row = this.graph.rows[it.i];
    if (it.kind === "commit") {
      const open = this.opened.has(c.sha);
      return h_flex().h(ROW).w_full().items_center().bg(open ? C.selected : C.clear)
        .child(this.lanes(row, ROW, false, w))
        .child(v_flex().flex_1().min_w(0).gap(2).pr(10)
          .child(h_flex().gap(4).items_center().min_w(0)
            .children(this.refTags(c))
            .child(div().min_w(0).flex_1().truncate().text_size(12).text_color(C.white).child(c.subject)))
          .child(h_flex().gap(6).items_center().min_w(0)
            .child(div().flex_none().font_family(FONT.mono).text_size(9.5).text_color(C.dim).child(c.sha.slice(0, 7)))
            .child(div().min_w(0).truncate().text_size(10.5).text_color(C.pale).child(c.author))
            .child(div().flex_none().text_size(10.5).text_color(C.dim).child(c.at ? `${age(c.at, now)} ago` : ""))));
    }
    if (it.kind === "gap") return h_flex().h(8).w_full().bg(C.selected).child(this.lanes(row, 8, true, w));
    const text = it.text;
    const stat = STAT.exec(text);
    let body;
    if (stat) {
      const plus = (stat[3].match(/\+/g) ?? []).length;
      const minus = (stat[3].match(/-/g) ?? []).length;
      body = h_flex().gap(6).min_w(0).font_family(FONT.mono).text_size(10)
        .child(div().min_w(0).flex_1().truncate().text_color(C.pale).child(stat[1].trim()))
        .child(div().flex_none().text_color(C.dim).child(stat[2]))
        .child(div().flex_none().text_color(C.green).child("+".repeat(Math.min(plus, 12))))
        .child(div().flex_none().text_color(C.red).child("-".repeat(Math.min(minus, 12))));
    } else {
      const summary = /files? changed/.test(text);
      body = div().min_w(0).truncate().text_size(summary ? 10 : 11).font_family(summary ? FONT.mono : FONT.ui)
        .text_color(summary ? C.dim : C.mint).child(text || " ");
    }
    return h_flex().h(LINE).w_full().items_center().bg(C.selected)
      .child(this.lanes(row, LINE, true, w))
      .child(div().flex_1().min_w(0).pr(10).child(body));
  }

  graphTab() {
    const g = this.graph;
    if (g.error) return v_flex().p(12).child(quiet(`Git couldn't read the history: ${g.error}`, C.amber));
    if (!g.commits.length) return v_flex().p(12).child(quiet(this.loading ? "Reading the history…" : "This repo has no commits."));
    const now = Date.now();
    return v_flex().flex_1().min_h(0).w_full()
      .child(h_flex().px(12).py(5).flex_none()
        .child(div().text_size(10.5).text_color(C.dim).child(`The last ${plural(g.commits.length, "commit")} on every branch. To see a commit's files, click it.`)))
      .child(v_flex().relative().flex_1().min_h(0).w_full()
        .child(v_virtual_list("git-graph", this.items.length, this.sizes, (i) => this.items[i].key,
          (range) => {
            const shown = this.items.slice(range.start, range.end);
            const w = this.laneCount(shown);
            return shown.map((it) => this.graphItem(it, now, w));
          })
          .size_full()
          .on_item_click((key, cx) => {
            const m = /^[cde]:([0-9a-f]+)/.exec(key);
            if (m) this.openCommit(m[1], cx);
          }))
        .child(Scrollbar.vertical("git-graph").absolute().inset_0()));
  }

  troubleLine(trouble, error) {
    if (trouble === "missing") return quiet("To see pull requests and issues here, install the GitHub CLI (gh). The graph works without it.");
    if (trouble === "signed-out") return quiet("To see pull requests and issues here, sign in with gh auth login in a terminal. The graph works without it.");
    if (trouble === "no-github") return quiet("This repo has no GitHub remote, so it has no pull requests or issues to show.");
    return quiet(`GitHub didn't answer: ${cut(error ?? "", 160)}`, C.amber);
  }

  agentRow(choices) {
    const picker = agentPicker(this, "git-agent", choices);
    return v_flex().gap(5).pb(8)
      .child(h_flex().gap(6).items_center().justify_between()
        .child(countLabel("Send to"))
        .when(Boolean(this.note), (el) => el.child(div().min_w(0).truncate().text_size(10.5).text_color(this.note.colour).child(this.note.text))))
      .child(picker ?? quiet("To ask an agent about a pull request or an issue, start Claude Code in this repo."));
  }

  ci(id, n) {
    const total = n.pass + n.fail + n.run;
    if (!total) return div().flex_none().font_family(FONT.mono).text_size(9.5).text_color(C.faint).child("NO CHECKS");
    const part = (glyph, count, colour) => (count ? div().flex_none().font_family(FONT.mono).text_size(10).text_color(colour).child(`${glyph}${count}`) : null);
    const tip = [n.pass && `${n.pass} passing`, n.fail && `${n.fail} failing`, n.run && `${n.run} running`].filter(Boolean).join(", ");
    return h_flex().id(id).gap(5).items_center().flex_none().tooltip(`Checks: ${tip}`)
      .children([part("✓", n.pass, C.green), part("✕", n.fail, C.red), part("●", n.run, C.amber)].filter(Boolean));
  }

  prCard(r, k, size, canAsk) {
    const pr = r.pr;
    const n = ciCounts(pr.statusCheckRollup);
    const state = reviewState(pr.reviewDecision);
    const stacked = size > 1;
    const ciColour = n.fail ? C.red : n.run ? C.amber : n.pass ? C.green : C.dim;
    const mine = pr.headRefName === this.repo.branch;
    const indent = Math.min(r.depth, 4) * 12;
    const gutter = div().absolute().left(0).top(0).bottom(0).w(16)
      .when(stacked && k > 0, (el) => el.child(div().absolute().left(11).top(0).h(14).w(1.5).bg(C.edge)))
      .when(stacked && k < size - 1, (el) => el.child(div().absolute().left(11).top(14).bottom(0).w(1.5).bg(C.edge)))
      .child(div().absolute().left(7.5).top(10).w(8.5).h(8.5).rounded(5).bg(ciColour));
    const askKey = `ask-pr-${pr.number}`;
    return div().relative().w_full().pl(24 + indent).pr(12).py(4)
      .child(gutter)
      .child(v_flex().gap(2).min_w(0)
        .child(h_flex().gap(6).items_center().min_w(0)
          .when(indent > 0, (el) => el.child(div().flex_none().text_size(11).text_color(C.dim).child("↳")))
          .child(div().flex_none().font_family(FONT.mono).text_size(11).text_color(C.white).child(`#${pr.number}`))
          .child(div().min_w(0).flex_1().truncate().text_size(12).text_color(C.white).child(pr.title)))
        .child(h_flex().gap(6).items_center().min_w(0)
          .child(div().min_w(0).truncate().font_family(FONT.mono).text_size(10).text_color(C.dim).child(pr.headRefName))
          .when(Boolean(r.parent), (el) => el.child(div().flex_none().font_family(FONT.mono).text_size(10).text_color(C.pale).child(`on #${r.parent?.number}`)))
          .child(div().flex_none().text_size(10.5).text_color(C.dim).child(pr.author?.login ? `· ${pr.author.login}` : ""))
          .when(mine, (el) => el.child(tag("This branch", C.mint))))
        .child(h_flex().gap(6).items_center().min_w(0)
          .when(Boolean(pr.isDraft), (el) => el.child(tag("Draft", C.dim)))
          .when(Boolean(state), (el) => el.child(tag(state.word, state.tone === "ok" ? C.green : state.tone === "warn" ? C.amber : C.dim)))
          .child(this.ci(`ci-${pr.number}`, n))
          .child(div().flex_1())
          .child(armButton(this.arm, `ask-pr-b-${pr.number}`, askKey, "Ask the agent", "Click again to send",
            (cx) => this.ask(`Look at PR #${pr.number}: ${pr.title} (${pr.url})`, cx), { disabled: !canAsk }))
          .child(link(`open-pr-${pr.number}`, "Open", () => { openUrl(pr.url); }))));
  }

  prsTab(choices) {
    const p = this.prs;
    const body = scroll("git-prs").pb(12).child(v_flex().px(12).pt(8).child(this.agentRow(choices)));
    if (p.trouble) return body.child(v_flex().px(12).child(this.troubleLine(p.trouble, p.error)));
    if (p.list === null) return body.child(v_flex().px(12).child(quiet(this.loading ? "Asking GitHub for pull requests…" : "No pull requests read yet.")));
    if (!p.list.length) return body.child(v_flex().px(12).child(quiet("No open pull requests in this repo.")));
    const canAsk = choices.length > 0;
    return body
      .child(h_flex().px(12).pb(6).child(div().text_size(10.5).text_color(C.dim)
        .child(`${plural(p.list.length, "open pull request")}. A pull request based on another one sits under it.`)))
      .children(p.groups.map((g, gi) => v_flex().id(`pr-group-${gi}`).pt(6).pb(4).border_t_1().border_color(C.line)
        .when(g.size > 1, (el) => el.child(h_flex().px(12).pb(2).gap(6).items_center()
          .child(countLabel(`Stack of ${g.size}`))
          .child(div().min_w(0).truncate().font_family(FONT.mono).text_size(10).text_color(C.dim).child(`on ${g.root.baseRefName}`))))
        .children(g.rows.map((r, k) => this.prCard(r, k, g.size, canAsk)))));
  }

  issueRow(id, number, titleText, meta, url, message, canAsk, tags = []) {
    return v_flex().id(id).px(12).py(6).gap(3).border_t_1().border_color(C.line)
      .child(h_flex().gap(6).items_center().min_w(0)
        .child(div().flex_none().font_family(FONT.mono).text_size(11).text_color(C.white).child(number))
        .child(div().min_w(0).flex_1().truncate().text_size(12).text_color(C.white).child(titleText)))
      .child(h_flex().gap(6).items_center().min_w(0)
        .children(tags)
        .child(div().min_w(0).flex_1().truncate().text_size(10.5).text_color(C.dim).child(meta))
        .child(armButton(this.arm, `${id}-ask`, `${id}-ask`, "Ask the agent", "Click again to send", (cx) => this.ask(message, cx), { disabled: !canAsk }))
        .child(link(`${id}-open`, "Open", () => { openUrl(url); })));
  }

  issuesTab(choices) {
    const canAsk = choices.length > 0;
    const now = Date.now();
    const body = scroll("git-issues").pb(12).child(v_flex().px(12).pt(8).child(this.agentRow(choices)));
    const i = this.issues;
    body.child(h_flex().px(12).pt(4).pb(6).child(countLabel("GitHub issues", i.list ? i.list.length : null)));
    if (i.trouble) body.child(v_flex().px(12).pb(8).child(this.troubleLine(i.trouble, i.error)));
    else if (i.list === null) body.child(v_flex().px(12).pb(8).child(quiet(this.loading ? "Asking GitHub for issues…" : "No issues read yet.")));
    else if (!i.list.length) body.child(v_flex().px(12).pb(8).child(quiet("No open issues in this repo.")));
    else {
      body.children(i.list.map((it) => {
        const labels = (it.labels ?? []).slice(0, 2).map((l) => tag(cut(l.name, 16), C.pale));
        const who = (it.assignees ?? []).map((a) => a.login).join(", ");
        const when = it.updatedAt ? `updated ${age(new Date(it.updatedAt).getTime(), now)} ago` : "";
        return this.issueRow(`issue-${it.number}`, `#${it.number}`, it.title, [who, when].filter(Boolean).join(" · "), it.url,
          `Look at issue #${it.number}: ${it.title} (${it.url})`, canAsk, labels);
      }));
    }
    const l = this.linear;
    body.child(h_flex().px(12).pt(14).pb(6).border_t_1().border_color(C.line).child(countLabel("Linear", l.state === "ok" ? l.list.length : null)));
    if (l.state === "unknown") body.child(v_flex().px(12).child(quiet("Checking for a Linear key…")));
    else if (l.state === "none") body.child(v_flex().px(12).child(quiet("To see your open Linear issues here, set LINEAR_API_KEY in your shell profile.")));
    else if (l.state === "error") body.child(v_flex().px(12).child(quiet(`Linear didn't answer: ${cut(l.error ?? "", 160)}`, C.amber)));
    else if (!l.list.length) body.child(v_flex().px(12).child(quiet("You have no open Linear issues.")));
    else {
      body.children(l.list.map((it) => {
        const when = it.updatedAt ? `updated ${age(new Date(it.updatedAt).getTime(), now)} ago` : "";
        return this.issueRow(`lin-${it.identifier}`, it.identifier, it.title, [it.team?.key, when].filter(Boolean).join(" · "), it.url,
          `Look at Linear issue ${it.identifier}: ${it.title} (${it.url})`, canAsk, it.state?.name ? [tag(cut(it.state.name, 14), C.pale)] : []);
      }));
    }
    return body;
  }

  tabs() {
    const count = (id) => {
      if (id === "prs") return this.prs.list ? this.prs.list.length : null;
      if (id === "issues") return this.issues.list ? this.issues.list.length : null;
      return null;
    };
    return h_flex().px(12).py(6).gap(4).flex_none().border_b_1().border_color(C.line).children(TABS.map(([id, name]) => {
      const on = this.tab === id;
      const n = count(id);
      return h_flex().id(`git-tab-${id}`).gap(5).px(9).h(24).items_center().rounded(4)
        .border_1().border_color(on ? C.edgeHi : C.line).bg(on ? C.selected : C.black)
        .cursor_pointer().hover((s) => s.bg(C.hover))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => {
          this.tab = id;
          this.note = null;
          if (id === "issues" && this.linear.state === "unknown") cx.spawn(async (cx) => { await this.loadLinear(); cx.notify(); });
          cx.notify();
        })
        .child(div().font_family(FONT.mono).text_size(10.5).text_color(on ? C.green : C.pale).child(name.toUpperCase()))
        .when(n !== null, (el) => el.child(div().font_family(FONT.mono).text_size(10).text_color(on ? C.mint : C.dim).child(String(n))));
    }));
  }

  render() {
    const root = this.repo.root;
    const busy = this.loading > 0;
    const refresh = h_flex().id("git-refresh").gap(6).items_center().cursor_pointer().px(4).h(22).rounded(3)
      .hover((s) => s.bg(C.hover)).tooltip("Refresh now. The panel also refreshes every 30 seconds while it shows.")
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { this.refresh(cx); })
      .child(busy ? spinner(C.green) : icon("refresh", 12, C.dim));
    const shell = v_flex().id("git-root").size_full().bg(C.black).overflow_hidden()
      .on_size_change((size, cx) => {
        const wider = Math.abs(size.width - this.size.width) > 24;
        this.size = size;
        if (wider && this.opened.size) { this.buildItems(); cx.notify(); }
      })
      .child(title("Git", root ? refresh : undefined));
    if (!root) {
      return shell.child(empty(this.repo.finding ? "Finding the repo…" : "The focused terminal isn't in a git repo.",
        this.repo.finding ? undefined : noRepoHint(this.repo, "To see a repo here, click a terminal that works in one.")));
    }
    const choices = agentChoices(root);
    const head = h_flex().px(12).h(26).flex_none().gap(8).items_center().border_b_1().border_color(C.line)
      .child(div().flex_none().font_family(FONT.mono).text_size(11).text_color(C.white).child(this.repo.name()))
      .child(div().min_w(0).truncate().font_family(FONT.mono).text_size(10.5).text_color(C.mint).child(this.repo.branch));
    let body;
    if (this.tab === "prs") body = this.prsTab(choices);
    else if (this.tab === "issues") body = this.issuesTab(choices);
    else body = this.graphTab();
    return shell.child(head).child(this.tabs()).child(body);
  }
}
