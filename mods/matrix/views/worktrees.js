// The worktrees panel: the followed repository's checkouts, who works in
// each, and its branches and open pull requests, for starting an agent in
// isolation. Herdr's own worktree dialog (the shipped `worktree` mod) makes
// and removes checkouts: this panel only reads git, and writes a ref only when
// the person confirms a fetch or a tracking branch with a second click.

import { div } from "gpui-kit";
import { h_flex, v_flex, InputState } from "gpui-base";
import { exec, run, openOverlay, spaces, panes, agents, terminals, focused, home, appHome, readTextFile, checking, layout, props } from "herdr";
import { C, FONT, statusColour } from "../kit/theme.js";
import { followed } from "../kit/store.js";
import { title, label, tag, dot, button, empty, scroll, icon, field, Arm } from "../kit/ui.js";
import { tilde, plural, cut, brief } from "../kit/format.js";
import { findNode } from "../kit/tree.js";
import { repoHome } from "../kit/repo-home.js";

const FIRST = 12; // worktrees shown before "Show more"
const MORE = 25;
const ROWS = 60; // branch rows shown before the filter is needed
const STATUS_MS = 60_000;
const PRS_MS = 120_000;
const AT_ONCE = 4; // git status runs in parallel

const said = (e) => String(e?.message ?? e ?? "").trim().split("\n").pop();
const inside = (path, dir) => Boolean(path && dir) && (path === dir || path.startsWith(`${dir}/`));

async function git(cwd, args, timeout = 20_000) {
  try {
    const r = await exec("git", args, { cwd, timeout });
    return { ok: r.code === 0, out: (r.stdout ?? "").trim(), err: (r.stderr || r.stdout || "").trim() };
  } catch (e) {
    return { ok: false, out: "", err: said(e) };
  }
}

/** The agent the console follows, and the folder its terminal is in. */
function where() {
  const ag = followed();
  let folder = null;
  let remote = false;
  if (ag) {
    remote = String(ag.address).includes("/");
    const t = terminals().find((x) => x.address === ag.address);
    folder = t?.foreground?.cwd ?? t?.cwd ?? null;
  }
  if (!folder && !remote) folder = focused()?.cwd ?? null;
  // An agent that starts above its repo: follow the repo it works in.
  return { ag, folder: remote ? null : repoHome(folder, ag?.address ?? null), remote };
}

/** `git worktree list --porcelain` as a list. */
function parseWorktrees(text) {
  const out = [];
  for (const block of text.split(/\n\n+/)) {
    const lines = block.split("\n");
    const path = lines.find((l) => l.startsWith("worktree "))?.slice(9);
    if (!path || lines.includes("bare")) continue;
    const ref = lines.find((l) => l.startsWith("branch "))?.slice(7) ?? null;
    out.push({
      path,
      head: lines.find((l) => l.startsWith("HEAD "))?.slice(5) ?? "",
      branch: ref ? ref.replace(/^refs\/heads\//, "") : null,
      main: out.length === 0,
      locked: lines.some((l) => l === "locked" || l.startsWith("locked ")),
      missing: lines.some((l) => l === "prunable" || l.startsWith("prunable ")),
    });
  }
  return out;
}

/** Where Herdr's dialog puts new checkouts (settings.json, worktrees.directory). */
async function checkoutFolder() {
  try {
    const s = JSON.parse((await readTextFile(`${appHome()}/settings.json`)) ?? "{}");
    const d = s?.worktrees?.directory;
    return typeof d === "string" && d.trim() ? d.trim() : "~/.herdr/worktrees";
  } catch (_e) {
    return "~/.herdr/worktrees";
  }
}

/** Where a space is now: its first terminal's live folder, else where it was made. */
function place(s, paneList) {
  const tabs = new Set((s.tabs ?? []).map((t) => t.id));
  return paneList.find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder || null;
}

export default class Worktrees {
  init(_p, cx) {
    this.here = { ag: null, folder: null, remote: false };
    this.folder = undefined;
    this.repo = undefined; // undefined: looking, null: not in git, else the main checkout
    this.repos = new Map(); // folder -> main checkout or null
    this.data = new Map(); // main checkout -> { name, wt, local, remote, prs, prsAt, at, error }
    this.status = new Map(); // worktree path -> { at, n, ahead, behind, upstream, error }
    this.queue = [];
    this.running = 0;
    this.limit = FIRST;
    this.tab = "local";
    this.filter = "";
    this.arm = new Arm();
    this.msg = null;
    this.dir = "~/.herdr/worktrees";
    this.claude = true;
    try {
      this.claude = localStorage.getItem("matrix.worktrees.claude") !== "off";
    } catch (_e) { /* no storage: start Claude Code */ }
    this.search = InputState.new({ placeholder: "Filter worktrees and branches" });
    this.search.on("change", (_e, cx) => {
      this.filter = this.search.value().trim().toLowerCase();
      this.limit = FIRST;
      cx.notify();
    });
    this.spaceKey = "";
    if (checking()) return;
    cx.timer.every(30_000, (cx) => {
      if (!this.shown() || !this.repo) return;
      for (const st of this.status.values()) if (Date.now() - st.at > 25_000) st.stale = true;
      cx.notify();
    });
  }

  close() {}

  shown() {
    const p = props() ?? {};
    if (p.overlay) return true;
    const stack = findNode(layout(), "panel-body");
    if (!stack || !(stack.children ?? []).some((c) => c.id === p.view)) return true;
    return (stack.active ?? "limits") === p.view;
  }

  say(text, colour = C.pale) {
    this.msg = text ? { text, colour } : null;
  }

  // ---------------------------------------------------------------------------
  // Reading git
  // ---------------------------------------------------------------------------

  follow(cx) {
    this.here = where();
    const folder = this.here.folder;
    // A space opening or closing may mean a worktree was made or removed.
    const key = spaces().map((s) => s.id).join(",");
    if (key !== this.spaceKey) {
      const first = this.spaceKey === "";
      this.spaceKey = key;
      if (!first && this.repo && !checking()) cx.timer.after(1500, (cx) => this.load(this.repo, cx, false));
    }
    if (folder === this.folder) return;
    this.folder = folder;
    this.limit = FIRST;
    if (!folder) {
      this.repo = null;
      return;
    }
    if (this.repos.has(folder)) {
      this.repo = this.repos.get(folder);
      const d = this.repo ? this.data.get(this.repo) : null;
      if (this.repo && (!d || Date.now() - d.at > 30_000)) this.load(this.repo, cx, false);
      return;
    }
    this.repo = undefined;
    if (checking()) return;
    cx.spawn(async (cx) => {
      const common = await git(folder, ["rev-parse", "--path-format=absolute", "--git-common-dir"], 5000);
      const main = common.ok ? (common.out.endsWith("/.git") ? common.out.slice(0, -5) : common.out) : null;
      this.repos.set(folder, main);
      if (this.folder !== folder) return;
      this.repo = main;
      if (main) this.load(main, cx, true);
      cx.notify();
    });
  }

  load(main, cx, withPrs) {
    const d = this.data.get(main) ?? { name: main.split("/").pop(), wt: [], local: [], remote: [], prs: null, prsAt: 0, at: 0, loading: true };
    this.data.set(main, d);
    if (d.busy) return;
    d.busy = true;
    cx.spawn(async (cx) => {
      const [list, refs, dir] = await Promise.all([
        git(main, ["worktree", "list", "--porcelain"]),
        git(main, ["for-each-ref", "--sort=-committerdate", "--format=%(refname)%09%(committerdate:unix)%09%(upstream:short)", "refs/heads", "refs/remotes/origin"]),
        checkoutFolder(),
      ]);
      this.dir = dir;
      d.error = list.ok ? null : list.err || "git worktree list failed.";
      if (list.ok) d.wt = parseWorktrees(list.out);
      if (refs.ok) {
        d.local = [];
        d.remote = [];
        for (const line of refs.out.split("\n").filter(Boolean)) {
          const [ref, at, upstream] = line.split("\t");
          if (ref.startsWith("refs/heads/")) d.local.push({ name: ref.slice(11), at: Number(at) || 0, upstream });
          else if (ref !== "refs/remotes/origin/HEAD") d.remote.push({ name: ref.slice(20), at: Number(at) || 0 });
        }
      }
      d.at = Date.now();
      d.loading = false;
      d.busy = false;
      for (const w of d.wt) {
        const st = this.status.get(w.path);
        if (st) st.stale = true;
      }
      cx.notify();
      if (withPrs || Date.now() - d.prsAt > PRS_MS) this.loadPrs(main, d, cx);
    });
  }

  loadPrs(main, d, cx) {
    d.prsAt = Date.now();
    cx.spawn(async (cx) => {
      try {
        const r = await exec("gh", ["pr", "list", "--json", "number,title,headRefName,isCrossRepository,author,updatedAt", "--limit", "30"], { cwd: main, timeout: 25_000 });
        if (r.code === 0) d.prs = JSON.parse(r.stdout || "[]");
        else d.prs = { error: (r.stderr || r.stdout).trim().split("\n")[0] || "gh pr list failed." };
      } catch (e) {
        d.prs = { error: /not found|No such file|cannot start/i.test(said(e)) ? "The GitHub CLI (gh) isn't installed." : said(e) };
      }
      if (Array.isArray(d.prs) || !Array.isArray(d.prsOld)) d.prsOld = d.prs;
      cx.notify();
    });
  }

  /** Asks for the status of these worktrees, a few at a time. */
  want(list, cx) {
    if (checking()) return;
    for (const w of list) {
      if (w.missing) continue;
      const st = this.status.get(w.path);
      if (st && !st.stale && Date.now() - st.at < STATUS_MS) continue;
      if (this.queue.includes(w.path) || st?.busy) continue;
      this.queue.push(w.path);
    }
    while (this.running < AT_ONCE && this.queue.length) {
      const path = this.queue.shift();
      this.running += 1;
      const prev = this.status.get(path);
      this.status.set(path, { ...(prev ?? {}), busy: true, at: prev?.at ?? 0 });
      cx.spawn(async (cx) => {
        const r = await git(path, ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v2", "--branch"], 30_000);
        const st = { at: Date.now(), n: 0, ahead: null, behind: null, upstream: null, error: r.ok ? null : r.err || "git status failed." };
        if (r.ok) {
          for (const line of r.out.split("\n")) {
            if (!line) continue;
            if (line.startsWith("# branch.upstream ")) st.upstream = line.slice(18);
            else if (line.startsWith("# branch.ab ")) {
              const m = /\+(\d+) -(\d+)/.exec(line);
              if (m) [st.ahead, st.behind] = [Number(m[1]), Number(m[2])];
            } else if (!line.startsWith("#")) st.n += 1;
          }
        }
        this.status.set(path, st);
        this.running -= 1;
        cx.notify();
        this.want([], cx);
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Who is where
  // ---------------------------------------------------------------------------

  context(d) {
    const byDepth = d.wt.slice().sort((a, b) => b.path.length - a.path.length);
    const owner = (cwd) => byDepth.find((w) => inside(cwd, w.path))?.path ?? null;
    const term = new Map(terminals().map((t) => [t.address, t]));
    const people = new Map();
    for (const a of agents()) {
      if (String(a.address).includes("/")) continue;
      const t = term.get(a.address);
      const at = owner(t?.foreground?.cwd ?? t?.cwd);
      if (!at) continue;
      if (!people.has(at)) people.set(at, []);
      people.get(at).push(a);
    }
    const paneList = panes();
    const rooms = new Map();
    for (const s of spaces()) {
      if (s.machine) continue;
      const at = owner(place(s, paneList));
      if (at && !rooms.has(at)) rooms.set(at, s);
    }
    return { owner, people, rooms, current: owner(this.here.folder) };
  }

  // ---------------------------------------------------------------------------
  // Acting
  // ---------------------------------------------------------------------------

  /** Shows the worktree's space, or opens one for it. */
  showWorktree(w, room) {
    if (w.missing) return;
    if (room) run("space.select", { id: room.id });
    else run("space.new", { folder: w.path });
  }

  /** Opens Herdr's New worktree dialog, which makes the checkout and its space. */
  dialog(branch) {
    const main = this.repo;
    if (!main) return;
    const argv = this.claude ? { argv: ["claude"] } : {};
    openOverlay({
      mod: "worktree", kind: "dialog", width: branch ? 440 : 460, height: branch ? 260 : 280,
      props: branch ? { folder: main, action: "new", branch, ...argv } : { folder: main, action: "new", ...argv },
    });
  }

  /** Two clicks: the first says what happens, the second does it. */
  confirm(key, text, act, cx) {
    if (this.arm.press(key)) {
      this.say("");
      act();
    } else {
      this.say(text, C.green);
      this.expire(cx);
    }
    cx.notify();
  }

  expire(cx) {
    const key = this.arm.key;
    cx.timer.after(4100, (cx) => {
      if (this.arm.key === key && !this.arm.armed(key)) {
        this.arm.key = null;
        this.say("");
        cx.notify();
      }
    });
  }

  remove(w, room, cx) {
    if (room) {
      openOverlay({ mod: "worktree", kind: "dialog", width: 440, height: 260, props: { space: room.id, folder: w.path, action: "remove" } });
      return;
    }
    this.confirm(`rm-${w.path}`, "To remove this worktree, Herdr needs a space for it. To open one and see Herdr's removal dialog, click Remove again.", () => {
      run("space.new", { folder: w.path, focus: false });
      cx.spawn(async (cx) => {
        for (let k = 0; k < 25; k++) {
          await cx.sleep(200);
          const d = this.data.get(this.repo);
          const room2 = d ? this.context(d).rooms.get(w.path) : null;
          if (room2) {
            openOverlay({ mod: "worktree", kind: "dialog", width: 440, height: 260, props: { space: room2.id, folder: w.path, action: "remove" } });
            return;
          }
        }
        this.say("Herdr didn't open a space for this worktree. To remove it, click the worktree to open a space, then click Remove.", C.amber);
        cx.notify();
      });
    }, cx);
  }

  /** Makes a local branch first (a fetch or a tracking branch), then the dialog. */
  writeThen(args, branch, cx) {
    const main = this.repo;
    this.say("Running git.", C.pale);
    cx.notify();
    cx.spawn(async (cx) => {
      const r = await git(main, args, 120_000);
      if (r.ok) {
        this.say("");
        this.dialog(branch);
        this.load(main, cx, false);
      } else {
        this.say(`git didn't make the branch. ${cut(r.err, 200)}`, C.red);
      }
      cx.notify();
    });
  }

  // ---------------------------------------------------------------------------
  // Drawing
  // ---------------------------------------------------------------------------

  strip() {
    const { ag, remote } = this.here;
    return h_flex().h(26).flex_none().px(12).gap(7).items_center().border_b_1().border_color(C.line)
      .when(Boolean(ag), (el) => el
        .child(dot(statusColour(ag.status), ag.status === "working"))
        .child(div().flex_none().max_w(190).truncate().text_size(11.5).text_color(C.white).child(`${ag.space_name} · ${ag.tab_name}`)))
      .when(!ag, (el) => el.child(div().text_size(11.5).text_color(C.dim).child("No agent in view")))
      .child(div().flex_1().min_w(0).truncate().text_right().font_family(FONT.mono).text_size(10.5).text_color(C.dim)
        .child(remote ? "On another machine" : this.repo ? tilde(this.repo, home()) : this.folder ? tilde(this.folder, home()) : ""));
  }

  card(w, i, ctx, branchAt) {
    const st = this.status.get(w.path);
    const room = ctx.rooms.get(w.path);
    const people = ctx.people.get(w.path) ?? [];
    const current = ctx.current === w.path;
    const key = `rm-${w.path}`;
    const armed = this.arm.armed(key);
    let state = ["Reading status", C.dim];
    if (w.missing) state = ["Folder missing", C.amber];
    else if (st?.error) state = ["Status unavailable", C.dim];
    else if (st?.at) state = st.n ? [plural(st.n, "uncommitted change"), C.amber] : ["Clean", C.dim];
    let sync = null;
    if (st?.upstream && st.ahead !== null) {
      const parts = [];
      if (st.ahead) parts.push(`↑${st.ahead}`);
      if (st.behind) parts.push(`↓${st.behind}`);
      sync = { text: parts.length ? parts.join(" ") : "Up to date", hint: `${plural(st.ahead, "commit")} ahead of ${st.upstream}, ${st.behind} behind` };
    }
    const at = branchAt(w.branch);
    return v_flex().id(`wt-${i}`).flex_none().mx(12).mb(8).px(10).py(8).gap(4).rounded(6)
      .border_1().border_color(current ? C.edge : C.line).bg(C.glass)
      .when(!w.missing, (el) => el.cursor_pointer().hover((s) => s.bg(C.hover))
        .tooltip(room ? `Show the space ${room.name}` : "Open this worktree as a new space")
        .on_click(() => this.showWorktree(w, room)))
      .child(h_flex().gap(6).items_center()
        .child(icon("worktrees", 13, current ? C.green : C.pale))
        .child(div().flex_1().min_w(0).truncate().text_size(13).font_semibold().text_color(C.white)
          .child(w.branch ?? `Detached at ${w.head.slice(0, 7)}`))
        .when(w.main, (el) => el.child(tag("Main", C.pale)))
        .when(current, (el) => el.child(tag("Current", C.green)))
        .when(w.locked, (el) => el.child(tag("Locked", C.amber))))
      .child(h_flex().gap(8).items_center()
        .child(div().flex_1().min_w(0).truncate().font_family(FONT.mono).text_size(10.5).text_color(C.dim).child(tilde(w.path, home())))
        .when(at > 0, (el) => el.child(div().flex_none().font_family(FONT.mono).text_size(10).text_color(C.dim).child(brief(Date.now() - at * 1000)))))
      .child(h_flex().gap(10).items_center().min_h(22)
        .child(div().flex_none().text_size(11.5).text_color(state[1]).child(state[0]))
        .when(Boolean(sync), (el) => el.child(div().id(`wt-sync-${i}`).flex_none().font_family(FONT.mono).text_size(10.5).text_color(C.pale)
          .tooltip(sync.hint).child(sync.text)))
        .child(div().flex_1().min_w(0).truncate().text_right().text_size(11).text_color(room ? C.green : C.dim)
          .child(room ? `Space: ${room.name}` : w.missing ? "" : "No space"))
        .when(!w.main && !w.missing, (el) => el.child(div().id(`wt-rm-${i}`).flex_none().px(6).h(20).flex().items_center().rounded(3)
          .border_1().border_color(armed ? C.red : C.line)
          .font_family(FONT.mono).text_size(9.5).text_color(armed ? C.red : C.dim)
          .cursor_pointer().hover((s) => s.text_color(C.red).border_color(C.red))
          .tooltip(room ? "Open Herdr's dialog to remove this worktree" : "Remove this worktree")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => this.remove(w, room, cx))
          .child("REMOVE"))))
      .children(people.slice(0, 3).map((a, k) => h_flex().gap(6).items_center()
        .child(dot(statusColour(a.status), false, 6))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(C.pale).child(`${a.space_name} · ${a.tab_name}`))
        .child(div().flex_none().font_family(FONT.mono).text_size(9.5).text_color(statusColour(a.status)).child(a.status.toUpperCase()))))
      .when(people.length > 3, (el) => el.child(div().text_size(11).text_color(C.dim).child(`${people.length - 3} more agents`)));
  }

  tabs(d) {
    const prs = Array.isArray(d.prs) ? d.prs : null;
    const one = (id, word) => {
      const on = this.tab === id;
      return div().id(`wt-tab-${id}`).px(8).h(24).flex().items_center().rounded(4)
        .border_1().border_color(on ? C.edgeHi : C.line).bg(on ? C.selected : C.black)
        .font_family(FONT.mono).text_size(10.5).text_color(on ? C.green : C.pale)
        .cursor_pointer().hover((s) => s.bg(C.hover))
        .on_click((_e, cx) => { this.tab = id; cx.notify(); })
        .child(word.toUpperCase());
    };
    return h_flex().px(12).pt(4).pb(6).gap(4).items_center()
      .child(one("local", `Local · ${d.local.length}`))
      .child(one("remote", `Remote · ${d.remote.length}`))
      .when(Boolean(prs), (el) => el.child(one("prs", `Pull requests · ${prs.length}`)));
  }

  row(id, { name, sub, at, act }) {
    return h_flex().id(id).flex_none().min_h(32).px(12).py(3).gap(8).items_center().hover((s) => s.bg(C.hover))
      .child(v_flex().flex_1().min_w(0)
        .child(div().truncate().text_size(12.5).text_color(C.white).child(name))
        .when(Boolean(sub), (el) => el.child(div().truncate().font_family(FONT.mono).text_size(10).text_color(C.dim).child(sub))))
      .when(at > 0, (el) => el.child(div().flex_none().font_family(FONT.mono).text_size(10).text_color(C.dim).child(brief(Date.now() - at * 1000))))
      .child(act);
  }

  /** The button for a branch that has, or will have, a local copy. */
  branchAct(id, local, { checkedOut, ctx, d, write, about }) {
    if (checkedOut) {
      const w = d.wt.find((x) => x.branch === local);
      const room = w ? ctx.rooms.get(w.path) : null;
      return button(id, "Show", () => w && this.showWorktree(w, room), { small: true, title: room ? `Show the space ${room.name}` : "Open its worktree as a new space" });
    }
    const key = `add-${id}`;
    const text = this.addText(local, write, about);
    return button(id, "Add", (_e, cx) => this.confirm(key, text, () => {
      if (write) this.writeThen(write, local, cx);
      else this.dialog(local);
    }, cx), { kind: this.arm.armed(key) ? "primary" : "plain", small: true, title: `Make a worktree for ${local}` });
  }

  addText(local, write, about) {
    const claude = this.claude ? " Claude Code starts in it." : "";
    return write ? `${about} Then Herdr makes a worktree and a space for it.${claude} To go ahead, click Add again.`
      : `Herdr makes a worktree for ${local} and opens it as a space.${claude} To go ahead, click Add again.`;
  }

  branches(d, ctx) {
    const f = this.filter;
    const out = d.wt.filter((w) => w.branch).map((w) => w.branch);
    const checked = new Set(out);
    const locals = new Set(d.local.map((b) => b.name));
    const rows = [];
    let total = 0;
    if (this.tab === "local") {
      const list = d.local.filter((b) => !f || b.name.toLowerCase().includes(f));
      total = list.length;
      list.slice(0, ROWS).forEach((b, i) => rows.push(this.row(`wt-l-${i}`, {
        name: b.name, sub: b.upstream || "", at: b.at,
        act: this.branchAct(`wt-la-${i}`, b.name, { checkedOut: checked.has(b.name), ctx, d }),
      })));
    } else if (this.tab === "remote") {
      const list = d.remote.filter((b) => !f || b.name.toLowerCase().includes(f));
      total = list.length;
      list.slice(0, ROWS).forEach((b, i) => {
        const has = locals.has(b.name);
        rows.push(this.row(`wt-r-${i}`, {
          name: b.name, sub: has ? "Local branch exists" : `origin/${b.name}`, at: b.at,
          act: this.branchAct(`wt-ra-${i}`, b.name, {
            checkedOut: checked.has(b.name), ctx, d,
            write: has ? null : ["branch", "--track", b.name, `origin/${b.name}`],
            about: `git makes local branch ${b.name}, which tracks origin/${b.name}.`,
          }),
        }));
      });
    } else if (Array.isArray(d.prs)) {
      const list = d.prs.filter((p) => !f || `#${p.number} ${p.title} ${p.headRefName}`.toLowerCase().includes(f));
      total = list.length;
      list.slice(0, ROWS).forEach((p, i) => {
        const local = p.isCrossRepository ? `pr-${p.number}` : p.headRefName;
        const has = locals.has(local);
        rows.push(this.row(`wt-p-${i}`, {
          name: `#${p.number} ${p.title}`, sub: `${p.headRefName}${p.author?.login ? ` · ${p.author.login}` : ""}`,
          at: p.updatedAt ? Math.floor(new Date(p.updatedAt).getTime() / 1000) : 0,
          act: this.branchAct(`wt-pa-${i}`, local, {
            checkedOut: checked.has(local), ctx, d,
            write: has ? null : ["fetch", "origin", `pull/${p.number}/head:${local}`],
            about: `git fetches pull request #${p.number} from origin into a new local branch, ${local}.`,
          }),
        }));
      });
    }
    const prError = d.prs && !Array.isArray(d.prs) ? d.prs.error : null;
    return v_flex()
      .child(h_flex().px(12).pt(14).pb(6).items_center().justify_between().child(label("Branches", C.pale)))
      .child(this.tabs(d))
      .when(this.tab === "prs" && !Array.isArray(d.prs), (el) => el.child(div().px(12).py(6).text_size(11.5).text_color(C.dim).child("Reading pull requests.")))
      .children(rows)
      .when(rows.length === 0 && (this.tab !== "prs" || Array.isArray(d.prs)), (el) => el.child(div().px(12).py(6).text_size(11.5).text_color(C.dim)
        .child(f ? "Nothing matches the filter." : this.tab === "prs" ? "This repository has no open pull requests." : "No branches here.")))
      .when(total > rows.length, (el) => el.child(div().px(12).py(6).text_size(11).text_color(C.dim).child(`${total - rows.length} more. To find one, type in the filter.`)))
      .when(Boolean(prError), (el) => el.child(div().px(12).pt(8).text_size(11).text_color(C.dim).child(`gh can't list pull requests here: ${cut(prError, 140)}`)));
  }

  body(cx) {
    const { remote } = this.here;
    if (remote) return scroll("wt-body").child(empty("This agent runs on another machine.", "This panel reads repositories on this computer only."));
    if (!this.folder) return scroll("wt-body").child(empty("No agent in view.", "To see a repository's worktrees, focus a terminal in it."));
    if (this.repo === undefined) return scroll("wt-body").child(empty("Looking for the repository."));
    if (this.repo === null) return scroll("wt-body").child(empty("This folder isn't in a git repository.", tilde(this.folder, home())));
    const d = this.data.get(this.repo);
    if (!d || d.loading) return scroll("wt-body").child(empty("Reading the worktrees."));
    const ctx = this.context(d);
    const f = this.filter;
    const when = new Map(d.local.map((b) => [b.name, b.at]));
    const branchAt = (b) => (b ? when.get(b) ?? 0 : 0);
    const rank = (w) => (ctx.current === w.path ? 0 : ctx.people.has(w.path) ? 1 : ctx.rooms.has(w.path) ? 2 : w.main ? 3 : 4);
    const list = d.wt
      .filter((w) => !f || `${w.branch ?? ""} ${w.path}`.toLowerCase().includes(f))
      .sort((a, b) => rank(a) - rank(b) || branchAt(b.branch) - branchAt(a.branch));
    const shown = list.slice(0, this.limit);
    this.want(shown, cx);
    const repoName = d.name;
    return scroll("wt-body").pb(14)
      .when(Boolean(d.error), (el) => el.child(div().px(12).py(6).text_size(11.5).text_color(C.red).child(d.error)))
      .child(h_flex().px(12).pt(10).pb(6).items_center().justify_between()
        .child(label(list.length === d.wt.length ? `Worktrees · ${d.wt.length}` : `Worktrees · ${list.length} of ${d.wt.length}`, C.pale))
        .child(button("wt-new", "New worktree", () => this.dialog(null), { small: true, title: "Open Herdr's New worktree dialog" })))
      .child(h_flex().id("wt-claude").mx(12).mb(8).gap(8).items_center().cursor_pointer()
        .on_click((_e, cx) => {
          this.claude = !this.claude;
          try { localStorage.setItem("matrix.worktrees.claude", this.claude ? "on" : "off"); } catch (_e2) { /* kept for this session */ }
          cx.notify();
        })
        .child(div().w(14).h(14).rounded(3).border_1().border_color(this.claude ? C.green : C.edge).bg(this.claude ? C.green : C.black)
          .flex().items_center().justify_center().text_size(10).text_color(C.black).child(this.claude ? "✓" : ""))
        .child(div().text_size(12).text_color(C.white).child("Start Claude Code in new worktrees")))
      .children(shown.map((w, i) => this.card(w, i, ctx, branchAt)))
      .when(list.length === 0, (el) => el.child(div().px(12).py(4).text_size(11.5).text_color(C.dim).child("No worktree matches the filter.")))
      .when(list.length > shown.length, (el) => el.child(h_flex().px(12).child(button("wt-more", `Show ${Math.min(MORE, list.length - shown.length)} more`, (_e, cx) => {
        this.limit += MORE;
        cx.notify();
      }, { small: true, title: `${list.length - shown.length} more worktrees` }))))
      .child(this.branches(d, ctx))
      .child(v_flex().px(12).pt(16).gap(2)
        .child(label("Where new worktrees go", C.pale))
        .child(div().pt(4).font_family(FONT.mono).text_size(11).text_color(C.white).child(`${this.dir.replace(/\/+$/, "")}/${repoName}/<branch>`))
        .child(div().text_size(11).text_color(C.dim).child("To change this, set worktrees.directory in Herdr's settings.json.")));
  }

  render(cx) {
    this.follow(cx);
    const msg = this.msg?.text ? this.msg : null;
    return v_flex().id("worktrees").size_full().bg(C.black).overflow_hidden()
      .child(title("Worktrees", div().id("wt-refresh").p(4).rounded(3).cursor_pointer().hover((s) => s.bg(C.hover))
        .tooltip("Read the worktrees, branches, and pull requests again")
        .on_click((_e, cx) => {
          if (!this.repo) return;
          for (const st of this.status.values()) st.stale = true;
          this.load(this.repo, cx, true);
          cx.notify();
        })
        .child(icon("refresh", 13, C.dim))))
      .child(this.strip())
      .when(Boolean(this.repo), (el) => el.child(div().flex_none().px(12).pt(8).pb(4).child(field(this.search, { h: 28 }))))
      .when(Boolean(msg), (el) => el.child(div().flex_none().px(12).py(6).border_b_1().border_color(C.line).text_size(11.5).text_color(msg.colour).child(msg.text)))
      .child(this.body(cx));
  }
}
