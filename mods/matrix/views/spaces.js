// The spaces list, drawn in the Matrix look: a header strip of code rain like
// the agents list's, two-line rows (the name, then where the space is in grey
// mono capitals), each space's colour as an outlined glass tile, a status dot
// when an agent in the space works or needs you, and the selected space in
// white glass with a green bar. No scroll bar: the list scrolls by wheel.
//
// The rest is Herdr's own spaces mod (shipped with herdr-app 0.1.16), kept as
// it was: git branches and ahead/behind, worktrees under their checkout,
// machines as groups, drag to reorder, and the right-click menu.

import { div, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { spaces, machines, panes, agents, run, openOverlay, exec, hc, shared, setShared, watchFolder, window, layout } from "herdr";
import { C, FONT } from "../kit/theme.js";
import { Rain } from "../kit/rain.js";
import { dot } from "../kit/ui.js";
import { plural, tilde } from "../kit/format.js";
import { homeDir } from "../kit/store.js";
import { findNode } from "../kit/tree.js";
import { shownSpace, presenting } from "../kit/present.js";

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => (findNode(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

// Where a space is now: its first terminal's live folder, else where it was made.
function place(s, ps) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return ps.find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder;
}
const HEADER_H = 26;
const RAIL_CELL = 32;
const where = (s, ps) => JSON.stringify([s.machine ?? null, place(s, ps)]);
const base = (path) => String(path ?? "").replace(/\/+$/, "").split("/").pop();
const FALLBACK = 60000;
const AT_ONCE = 6;
// How often the status dots look at the agents again.
const ACTIVITY_MS = 1000;
const WORKSPACE_ICONS = "mods/workspace-chrome";

// Whether two counts of agents by space are the same, compared field by field.
function sameActivity(a, b) {
  if (!a || !b) return a === b;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((k) => b[k] && a[k].working === b[k].working && a[k].blocked === b[k].blocked);
}

async function both(a, b) {
  const done = await Promise.allSettled([a, b]);
  const failed = done.find((d) => d.status === "rejected");
  if (failed) throw failed.reason;
  return done.map((d) => d.value);
}

// What a stored colour name looks like on a tile (the same hues Herdr's own
// spaces and tabs use, so a space keeps its colour everywhere).
const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };
const PALETTE = ["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"];
const ANSI = { ansi1: "#ff4d3d", ansi2: "#00ff41", ansi3: "#ffb000", ansi4: "#4aa8ff", ansi5: "#d07cff", ansi6: "#3fe0c8" };

export default class Spaces {
  init(_p, cx) {
    this.git = {};
    this.checked = {};
    this.unsure = new Set();
    this.pending = new Set();
    this.busy = {};
    this.ready = {};
    this.at = {};
    this.watching = new Map();
    this.shown = new Set(spaces().map((s) => s.id));
    this.born = {};
    this.pressed = null;
    this.over = null;
    this.scroll = ScrollHandle.new();
    this.activeAt = -1;
    this.machines = [];
    this.w = 284;
    try {
      this.reconnecting = JSON.parse(localStorage.getItem("machines.reconnecting") ?? "{}");
      if (!this.reconnecting || typeof this.reconnecting !== "object" || Array.isArray(this.reconnecting)) this.reconnecting = {};
      for (const state of Object.values(this.reconnecting)) state.busy = false;
    } catch { this.reconnecting = {}; }
    try { this.folded = new Set(JSON.parse(localStorage.getItem("machines.folded") ?? "[]")); } catch { this.folded = new Set(); }
    this.rain = new Rain({ id: "spaces-rain" });
    this.rain.mount(cx);
    this.refreshMachines(cx);
    cx.timer.every(15000, (cx) => this.refreshMachines(cx));
    cx.timer.every(250, (cx) => this.checkNew(cx));
  }

  checkNew(cx) {
    const now = Date.now();
    const sp = spaces();
    for (const s of sp) if (!this.shown.has(s.id)) this.born[s.id] ??= now;
    const due = this.due(now, sp, panes());
    if (due.size) this.refreshGit(due, cx);
    // Agents change status between git looks: the dots follow them, at most
    // once a second.
    let moved = false;
    if (now - (this.activityAt ?? 0) >= ACTIVITY_MS) {
      this.activityAt = now;
      const live = this.activity();
      moved = !sameActivity(live, this.lastActivity);
      this.lastActivity = live;
    }
    if (moved || sp.some((s) => !this.shown.has(s.id)) || this.orderingDue(now)) cx.notify();
  }

  due(now, sp, ps) {
    const at = {};
    for (const s of sp) at[s.id] = where(s, ps);
    const keys = new Set(Object.values(at).filter((k) => JSON.parse(k)[1]));
    for (const k of Object.keys(this.git)) if (!keys.has(k)) {
      delete this.git[k];
      delete this.checked[k];
      this.unsure.delete(k);
    }
    const repos = new Set(Object.values(this.git).filter(Boolean).map((g) => g.repo));
    for (const [repo, pending] of this.watching) if (!repos.has(JSON.stringify([null, repo]))) {
      this.watching.delete(repo);
      pending.cancel();
    }
    const due = new Set([...keys].filter((k) => !(k in this.git)));
    for (const [id, k] of Object.entries(at)) if (this.at[id] && this.at[id] !== k && keys.has(k)) due.add(k);
    this.at = at;
    const spaceOf = {};
    for (const s of sp) for (const t of s.tabs ?? []) spaceOf[t.id] = s;
    const busy = {};
    for (const p of ps) {
      if (!p.terminal || !spaceOf[p.tab]) continue;
      busy[p.pane] = p.status === "working" || !(p.program?.shell || p.program?.agent);
      if (this.busy[p.pane] && !busy[p.pane]) this.sameRepo(at[spaceOf[p.tab].id], keys).forEach((k) => due.add(k));
    }
    this.busy = busy;
    for (const m of machines()) {
      const ready = m.layout === "ready";
      if (ready && this.ready[m.name] === false) for (const k of keys) if (JSON.parse(k)[0] === m.name) due.add(k);
      this.ready[m.name] = ready;
    }
    if (window().active) {
      for (const k of keys) {
        const asks = this.git[k] || this.unsure.has(k);
        if (asks && !this.folded.has(JSON.parse(k)[0]) && now - (this.checked[k] ?? 0) > FALLBACK) due.add(k);
      }
    }
    return due;
  }

  sameRepo(key, keys) {
    const repo = this.git[key]?.repo;
    return [key, ...(repo ? [...keys].filter((k) => this.git[k]?.repo === repo) : [])];
  }

  refreshMachines(cx) {
    cx.spawn(async (cx) => {
      try { const r = await hc(["machine", "ls", "--json"]); if (r.code === 0) this.machines = (JSON.parse(r.stdout).machines ?? []).filter((m) => !m.temporary); } catch {}
      cx.notify();
    });
  }

  rebuilt(machine) {
    return machine?.state === "unreachable" && /^a different core answers there \("[^"]+"\)$/.test(machine.why ?? "");
  }

  reconnect(machine, cx) {
    const name = machine.name;
    if (this.reconnecting[name]?.busy) return;
    const state = this.reconnecting[name] ??= { machine, removed: false };
    state.busy = true;
    state.error = null;
    localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const ask = async (args) => {
          const r = await hc([...args, "--json"]);
          if (r.code !== 0) {
            let error;
            try { error = JSON.parse(r.stdout || r.stderr).error?.message; } catch {}
            throw new Error(error || r.stderr || r.stdout || "Couldn't connect.");
          }
        };
        if (!state.removed) {
          await ask(["machine", "rm", name]);
          state.removed = true;
          localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
        }
        const args = ["machine", "add"];
        if (machine.via) args.push("--via", machine.target);
        else args.push(machine.target);
        args.push("--name", name);
        if (machine.session) args.push("--session", machine.session);
        if (machine.temporary) args.push("--temp");
        await ask(args);
        this.folded.delete(name);
        localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
        delete this.reconnecting[name];
      } catch (e) {
        state.error = String(e.message ?? e);
        state.busy = false;
      }
      localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
      this.refreshMachines(cx);
      cx.notify();
    });
  }

  refreshGit(keys, cx) {
    for (const k of keys) this.pending.add(k);
    if (this.refreshing) return;
    this.refreshing = true;
    cx.spawn(async (cx) => {
      while (this.pending.size) {
        const list = [...this.pending];
        this.pending.clear();
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(AT_ONCE, list.length) }, async () => {
          while (next < list.length) await this.check(list[next++], cx);
        }));
      }
      this.refreshing = false;
      cx.notify();
    });
  }

  async check(key, cx) {
    const [on, cwd] = JSON.parse(key);
    this.checked[key] = Date.now();
    this.unsure.delete(key);
    try {
      const [r, common] = await both(
        exec("git", ["rev-parse", "--path-format=absolute", "--show-toplevel"], { cwd, on }),
        exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, on }),
      );
      if (r.code !== 0 || common.code !== 0) {
        if (!/not a git repository/i.test(r.code !== 0 ? r.stderr : common.stderr)) {
          this.unsure.add(key);
          this.git[key] ??= null;
        } else this.git[key] = null;
        return;
      }
      const top = r.stdout.replace(/\n$/, ""), repo = common.stdout.replace(/\n$/, "");
      const [branch, counts] = await both(
        exec("git", ["symbolic-ref", "-q", "HEAD"], { cwd, on }),
        exec("git", ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"], { cwd, on }),
      );
      const name = repo.endsWith("/.git") ? base(repo.slice(0, -5)) : base(repo).replace(/\.git$/, "");
      const [ahead, behind] = counts.code === 0 ? counts.stdout.trim().split(/\s+/).map(Number) : [0, 0];
      this.git[key] = { name, branch: branch.code === 0 ? branch.stdout.trim().replace(/^refs\/heads\//, "") : "(detached)", ahead, behind, repo: JSON.stringify([on, repo]), linked: repo !== `${top}/.git` };
      if (!on) this.watch(repo, cx);
    } catch {
      this.git[key] ??= null;
      this.unsure.add(key);
    }
  }

  watch(repo, cx) {
    if (this.watching.has(repo)) return;
    const pending = watchFolder(repo);
    this.watching.set(repo, pending);
    cx.spawn(async () => {
      let current = pending;
      try {
        for (;;) {
          await current;
          if (this.watching.get(repo) !== current) return;
          const mine = JSON.stringify([null, repo]);
          const keys = Object.keys(this.git).filter((k) => this.git[k]?.repo === mine);
          if (!keys.length) break;
          this.refreshGit(keys, cx);
          current = watchFolder(repo);
          this.watching.set(repo, current);
        }
      } catch {}
      if (this.watching.get(repo) === current) this.watching.delete(repo);
    });
  }

  menu(w) {
    openOverlay({ mod: "menu", kind: "popup", width: 200, height: 260, props: { tab: "space", target: { id: w.id } } });
  }

  orderingDue(now) {
    return this.ordering && now - this.ordering.at >= 1000
      && this.ordering.machines.every((name) => machines().some((m) => m.name === name && m.layout === "ready"));
  }

  // Spaces in order, each worktree space moved under its main checkout's.
  ordered() {
    const sp = spaces(), ps = panes();
    const ready = (w) => this.shown.has(w.id) || where(w, ps) in this.git || Date.now() - (this.born[w.id] ??= Date.now()) > 1500;
    for (const w of sp) if (!this.shown.has(w.id) && ready(w)) this.shown.add(w.id);
    // In presenter mode, only the spaces chosen for it (kit/present.js).
    const list = sp.map((w, i) => ({ w, i, g: this.git[where(w, ps)] ?? null, cwd: place(w, ps) })).filter((r) => shownSpace(r.w.id));
    const mains = new Set(list.filter((r) => r.g && !r.g.linked).map((r) => r.g.repo));
    const nested = (r) => r.g?.linked && mains.has(r.g.repo);
    const out = [];
    const placed = new Set();
    for (const r of list) {
      if (nested(r)) continue;
      out.push({ ...r, tree: null });
      if (!r.g || r.g.linked || placed.has(r.g.repo)) continue;
      placed.add(r.g.repo);
      const kids = list.filter((k) => nested(k) && k.g.repo === r.g.repo);
      kids.forEach((k, n) => out.push({ ...k, tree: n === kids.length - 1 ? "└" : "├" }));
    }
    const order = sp.map((w) => w.id);
    const target = out.map((r) => r.w.id);
    const key = JSON.stringify([order, target, machines()]);
    if (order.every((id, i) => id === target[i])) {
      this.ordering = null;
    } else if (this.ordering?.key !== key || this.orderingDue(Date.now())) {
      const moved = new Set();
      this.ordering = { key, at: Date.now(), machines: [] };
      for (let i = 0; i < out.length; i++) {
        const from = order.indexOf(out[i].w.id);
        if (from === i) continue;
        run("space.move", { id: out[i].w.id, index: i + 1 });
        moved.add(out[i].w.machine ?? null);
        order.splice(i, 0, order.splice(from, 1)[0]);
      }
      this.ordering.machines = [...moved];
    }
    return out.filter((r) => this.shown.has(r.w.id));
  }

  // Agents by space: how many work and how many need you.
  activity() {
    const by = {};
    for (const a of agents()) {
      if (!a.space) continue;
      const s = (by[a.space] ??= { working: 0, blocked: 0 });
      if (a.status === "working") s.working += 1;
      if (a.status === "blocked") s.blocked += 1;
    }
    return by;
  }

  // ---------------------------------------------------------------------------
  // Drawing
  // ---------------------------------------------------------------------------

  colourOf(w) {
    const colors = shared("space.colors") ?? {};
    const name = colors[w.id] ?? "ansi6";
    return name.startsWith("#") ? name : (MARK[name] ?? ANSI[name] ?? MARK.ansi6);
  }

  // The space's colour as an outlined glass tile with its first letter.
  tile(w, size = 22) {
    const hue = this.colourOf(w);
    return div().flex_none().w(size).h(size).rounded(4).flex().items_center().justify_center()
      .bg(`${hue}24`).border_1().border_color(`${hue}b3`)
      .font_family(FONT.mono).text_size(11).font_semibold().text_color(hue)
      .child([...w.name][0]?.toUpperCase() ?? "?");
  }

  // A dot when an agent in the space needs you (amber) or works (green).
  status(w, act) {
    const a = act[w.id];
    if (!a || (!a.blocked && !a.working)) return null;
    const words = [a.blocked ? `${plural(a.blocked, "agent")} ${a.blocked === 1 ? "needs" : "need"} you` : "", a.working ? `${plural(a.working, "agent")} working` : ""].filter(Boolean).join(", ");
    return h_flex().id(`space-status-${w.id}`).flex_none().gap(3).items_center().tooltip(`${words}.`)
      .child(dot(a.blocked ? C.amber : C.green, true, 6))
      .when(a.blocked + a.working > 1, (el) => el.child(div().font_family(FONT.mono).text_size(9.5).text_color(a.blocked ? C.amber : C.green).child(String(a.blocked + a.working))));
  }

  // Where the space is, in grey mono capitals: the repo and branch, or the folder.
  // A line that would only repeat the name shows the folder's path instead.
  placeLine(r) {
    const { g, w, tree } = r;
    const same = (a) => String(a ?? "").toLowerCase() === w.name.toLowerCase();
    const path = tilde(r.cwd ?? "", homeDir());
    if (!g) return { text: same(base(r.cwd)) ? path : base(r.cwd), tip: r.cwd ?? "" };
    const raw = g.branch ?? "detached";
    const repo = tree || same(g.name) ? "" : g.name;
    const branch = same(raw) ? "" : raw;
    const text = [repo, branch].filter(Boolean).join(" · ");
    return { text: text || path, tip: `${r.cwd ?? ""}${raw ? ` on ${raw}` : ""}`, ahead: g.ahead, behind: g.behind };
  }

  dragHandlers(el, w, i) {
    const fromIndex = this.pressed === null ? -1 : spaces().findIndex((s) => s.id === this.pressed);
    return el
      .when(this.pressed === w.id && this.over !== w.id, (e) => e.opacity(0.5))
      .when(this.pressed !== null && this.over === w.id && this.pressed !== w.id, (e) => e.child(
        div().absolute().left(0).right(0).h(2).bg(C.green)
          .when(fromIndex < i, (line) => line.bottom(0))
          .when(fromIndex > i, (line) => line.top(0)),
      ))
      .on_mouse_down("left", () => {
        this.pressed = w.id;
        this.over = w.id;
      })
      .on_mouse_move((_e, cx) => {
        const source = spaces().find((s) => s.id === this.pressed);
        const over = source && (source.machine ?? null) === (w.machine ?? null) ? w.id : null;
        if (this.pressed !== null && this.over !== over) {
          this.over = over;
          cx.notify();
        }
      })
      .on_mouse_up("left", (_e, cx) => {
        const from = this.pressed;
        const over = this.over;
        this.pressed = null;
        this.over = null;
        if (from !== null && over === w.id && from !== w.id) {
          const index = spaces().findIndex((s) => s.id === w.id);
          if (index !== -1) run("space.move", { id: from, index: index + 1 });
        } else if (from === w.id) run("space.select", { id: w.id });
        cx.notify();
      })
      .on_mouse_down("right", () => this.menu(w));
  }

  row(r, act) {
    const { w, i, tree } = r;
    const on = w.active;
    const where_ = this.placeLine(r);
    const el = h_flex().relative().id(`space-${w.id}`).w_full().pl(6).pr(8).gap(8).items_center().flex_none()
      .py(tree ? 3 : 5)
      .bg(on ? C.veilHi : C.clear)
      .border_l_2().border_color(on ? C.green : C.clear)
      .when(!on, (e) => e.hover((s) => s.bg(C.veil)));
    const body = tree
      ? h_flex().flex_1().min_w(0).gap(6).items_center()
        .child(div().w(10).h(14).mt(-6).flex_none().border_l(1).border_b(1).rounded_bl(4).border_color(C.rule))
        .child(svg(`${WORKSPACE_ICONS}/branch.svg`).size(12).flex_none().text_color(C.dim))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(on ? C.white : C.soft).child(w.name))
      : v_flex().flex_1().min_w(0).gap(1)
        .child(h_flex().gap(6).items_center().min_w(0)
          .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(on ? C.white : C.soft).child(w.name))
          .child(this.status(w, act) ?? div()))
        .child(h_flex().id(`space-where-${w.id}`).gap(5).items_center().min_w(0).h(13).tooltip(where_.tip || "Not in a folder")
          .child(div().flex_1().min_w(0).truncate().font_family(FONT.mono).text_size(9.5).text_color(C.dim).child((where_.text || "").toUpperCase()))
          .when(where_.ahead > 0, (e) => e.child(div().flex_none().font_family(FONT.mono).text_size(9.5).text_color(C.green).child(`↑${where_.ahead}`)))
          .when(where_.behind > 0, (e) => e.child(div().flex_none().font_family(FONT.mono).text_size(9.5).text_color(C.amber).child(`↓${where_.behind}`))));
    return this.dragHandlers(el, w, i)
      .when(!tree, (e) => e.child(this.tile(w)))
      .child(body)
      .when(Boolean(tree), (e) => e.child(this.status(w, act) ?? div()));
  }

  compact({ w, i }, act) {
    const a = act[w.id];
    const mark = a?.blocked ? C.amber : a?.working ? C.green : null;
    return h_flex().flex_none().justify_center().child(h_flex()
      .id(`space-${w.id}`)
      .relative()
      .w(RAIL_CELL)
      .h(26)
      .rounded(4)
      .justify_center()
      .items_center()
      .when(w.active, (el) => el.bg(C.veilHi).border_1().border_color(C.edge))
      .when(!w.active, (el) => el.hover((s) => s.bg(C.veil)))
      .tooltip(w.name)
      .on_click(() => run("space.select", { id: w.id }))
      .child(div().font_family(FONT.mono).text_size(11).text_color(w.active ? C.green : C.soft).child(String(i + 1)))
      .when(Boolean(mark), (el) => el.child(div().absolute().top(4).right(4).w(5).h(5).rounded(3).bg(mark))));
  }

  machineHead(m, info, collapsed) {
    const { machine, connected, rebuilt, login, folded, repair } = info;
    const icon = svg(`${WORKSPACE_ICONS}/${m ? "server" : "monitor"}.svg`).size(12).flex_none().text_color(C.dim);
    const head = h_flex().id(`machine-${m ?? "local"}`).h(24).flex_none().px(collapsed ? 0 : 10).gap(6).items_center()
      .cursor_pointer().hover((s) => s.bg(C.veil))
      .on_click((_e, cx) => {
        if (collapsed && login) { run("app.settings", { section: "machines" }); return; }
        if (folded) this.folded.delete(m);
        else this.folded.add(m);
        localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
        cx.notify();
      });
    if (collapsed) {
      return h_flex().flex_none().justify_center().child(head.w(RAIL_CELL).justify_center().rounded(4)
        .tooltip(login ? `${m} needs a login. To log in, run ${login}.` : m ? `${m}: ${connected ? "connected" : (machine?.state ?? "asleep").replace(/_/g, " ")}` : "This computer")
        .child(div().relative().flex_none().child(icon)
          .child(div().absolute().right(-3).bottom(-2).size(6).rounded(3).bg(connected ? C.green : C.dim))));
    }
    return head
      .when(machine?.keeps_running_after_logout === false, (el) => el.child(div().id(`machine-logout-${m}`)
        .flex_none().text_color(C.amber).tooltip("Agents on this machine stop when you disconnect. Click to see the fix.")
        .on_click((_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "machine-add", kind: "dialog", width: 560 }); }).child("⚠")))
      .child(icon)
      .child(div().flex_none().font_family(FONT.mono).text_size(10).font_semibold().text_color(C.white).child((m ?? "This computer").toUpperCase()))
      .when(!connected && !rebuilt && !login, (el) => el.child(div().flex_none().font_family(FONT.mono).text_size(9.5).text_color(C.dim)
        .child((machine?.state ?? "asleep").replace(/_/g, " ").toUpperCase())))
      .when(rebuilt, (el) => el.child(h_flex().flex_none().gap(4).items_center()
        .child(div().max_w(120).truncate().text_size(11).text_color(repair?.error ? C.amber : C.dim).child(repair?.error || "Rebuilt"))
        .child(div().id(`machine-connect-${m}`).text_size(11).text_color(C.white).underline().cursor_pointer()
          .tooltip(repair?.error || "This machine was rebuilt or replaced. To connect to the new one, click Connect.")
          .on_click((_e, cx) => { cx.stop_propagation(); this.reconnect(machine, cx); })
          .child(repair?.busy ? "Connecting…" : "Connect"))))
      .child(div().flex_1().h(1).bg(C.rule))
      .when(connected, (el) => el.child(div().id(`machine-add-${m ?? "local"}`).flex_none().px(4).rounded(3).text_size(13).text_color(C.dim)
        .tooltip(`New space on ${m ?? "this computer"}`)
        .hover((s) => s.bg(C.veil).text_color(C.white))
        .on_click((_e, cx) => { cx.stop_propagation(); run("space.new", { machine: m ?? "" }); }).child("+")))
      .child(div().size(6).rounded(3).flex_none().bg(connected ? C.green : C.dim))
      .child(svg(`${WORKSPACE_ICONS}/chevron-${folded ? "right" : "down"}.svg`).size(11).flex_none().text_color(C.dim));
  }

  // The rows, under a heading per machine once one isn't this computer.
  grouped(collapsed) {
    const rows = this.ordered();
    const act = this.activity();
    const draw = (r) => (collapsed ? this.compact(r, act) : this.row(r, act));
    this.activeAt = -1;
    let before = 0;
    const remote = [...new Set([...rows.map((r) => r.w.machine).filter(Boolean), ...this.machines.map((m) => m.name), ...Object.keys(this.reconnecting)])].sort();
    const loading = (m) => {
      const lay = machines().find((k) => k.name === m)?.layout;
      return lay === "loading" || (!lay && this.machines.some((k) => k.name === m && k.state === "connected"))
        || spaces().some((s) => (s.machine ?? null) === m && !this.shown.has(s.id));
    };
    const loadingRow = (m) => h_flex().id(`machine-loading-${m ?? "local"}`).h(28).flex_none().px(collapsed ? 0 : 10).items_center()
      .when(collapsed, (el) => el.justify_center()).text_size(11.5).text_color(C.dim).child(collapsed ? "…" : "Loading the spaces…");
    if (!remote.length) {
      if (loading(null) && !rows.length) return [loadingRow(null)];
      this.activeAt = rows.findIndex((r) => r.w.active);
      return rows.map(draw);
    }
    return [null, ...remote].flatMap((m) => {
      const mine = rows.filter((r) => (r.w.machine ?? null) === m);
      const repair = this.reconnecting[m];
      const machine = this.machines.find((k) => k.name === m) ?? repair?.machine;
      const connected = !m || machine?.state === "connected";
      const rebuilt = this.rebuilt(machine) || !!repair;
      const login = machine?.state === "needs_login" ? `hc machine login ${m}` : null;
      const folded = this.folded.has(m);
      const head = this.machineHead(m, { machine, connected, rebuilt, login, folded, repair }, collapsed);
      const empty = h_flex().id(`machine-new-${m ?? "local"}`).h(28).flex_none().px(collapsed ? 0 : 10).gap(7).items_center()
        .text_size(11.5).text_color(C.dim).cursor_pointer().hover((s) => s.bg(C.veil).text_color(C.white))
        .on_click(() => run("space.new", { machine: m ?? "" }))
        .when(collapsed, (el) => el.w(RAIL_CELL).rounded(4).justify_center().tooltip(`New space on ${m ?? "this computer"}`).child("+"))
        .when(!collapsed, (el) => el.child("+").child("New space on this machine"));
      if (!collapsed && rebuilt) { before += 1; return [head]; }
      const guidance = !collapsed && login ? [v_flex().px(10).pb(6).gap(3).flex_none()
        .child(div().text_size(11).text_color(C.amber).child("This machine needs a login. To log in, run:"))
        .child(h_flex().gap(5).items_center()
          .child(div().flex_1().min_w(0).truncate().tooltip(login).font_family(FONT.mono).text_size(10.5).text_color(C.pale).child(login))
          .child(div().id(`machine-login-copy-${m}`).flex_none().px(6).h(20).flex().items_center().rounded(3)
            .border_1().border_color(C.edge).text_size(10.5).text_color(C.white).cursor_pointer().hover((s) => s.bg(C.veil))
            .on_click((_e, cx) => { cx.stop_propagation(); cx.write_to_clipboard(login); this.copiedLogin = login; cx.notify(); })
            .child(this.copiedLogin === login ? "Copied" : "Copy")))] : [];
      const items = [head, ...guidance, ...(folded ? [] : mine.length ? mine.map(draw) : [loading(m) ? loadingRow(m) : (collapsed ? h_flex().flex_none().justify_center().child(empty) : empty)])];
      const first = folded ? -1 : mine.findIndex((r) => r.w.active);
      if (first >= 0) this.activeAt = before + 1 + guidance.length + first;
      before += items.length;
      return items;
    });
  }

  header(collapsed, count) {
    const backing = (el) => el.bg(C.glass).rounded(3);
    const add = div().id("space-new").w(20).h(18).flex().flex_none().items_center().justify_center().rounded(3)
      .bg(C.glass).cursor_pointer().hover((s) => s.bg(C.veilHi)).tooltip("New space")
      .on_click(() => run("space.new"))
      .child(svg(`${WORKSPACE_ICONS}/plus.svg`).size(12).text_color(C.pale));
    return div().id("spaces-head").relative().w_full().h(HEADER_H).flex_none().overflow_hidden().border_b_1().border_color(C.rule)
      .child(this.rain.element())
      .child(h_flex().absolute().top(0).left(0).size_full().px(collapsed ? 0 : 8).gap(6).items_center()
        .when(collapsed, (el) => el.justify_center().child(add))
        .when(!collapsed, (el) => el
          .child(backing(div().px(4).font_family(FONT.mono).text_size(11).font_semibold().text_color(C.green).child("SPACES")))
          .child(backing(div().id("spaces-count").px(4).font_family(FONT.mono).text_size(10).text_color(C.dim)
            .tooltip(presenting() ? `Presenting: ${plural(count, "space")} shown. To show every space, run matrix.present-off.` : `${plural(count, "space")} open`).child(String(count))))
          .child(div().flex_1())
          .child(add)));
  }

  sized(size, cx) {
    const changed = Math.round(size.width) !== Math.round(this.w);
    this.w = size.width;
    this.rain.resize(size.width, HEADER_H);
    if (changed) cx.notify();
  }

  render() {
    const collapsed = narrow();
    const sp = spaces();
    // Every space gets a colour, spread over the six so neighbours differ.
    const ids = new Set(sp.map((p) => p.id));
    const kept = Object.fromEntries(Object.entries(shared("space.colors") ?? {}).filter(([id]) => ids.has(id)));
    let changed = Object.keys(kept).length !== Object.keys(shared("space.colors") ?? {}).length;
    for (const p of sp) {
      if (kept[p.id] || p.name === "~") continue;
      const uses = (c) => Object.values(kept).filter((v) => v === c).length;
      kept[p.id] = PALETTE.reduce((best, c) => (uses(c) < uses(best) ? c : best));
      changed = true;
    }
    if (changed) setShared("space.colors", kept);
    const list = this.grouped(collapsed);
    const active = sp.find((p) => p.active)?.id;
    if (active !== this.revealed || this.activeAt !== this.revealedAt) {
      this.revealed = active;
      this.revealedAt = this.activeAt;
      if (this.activeAt >= 0) this.scroll.scroll_to_item(this.activeAt);
    }
    return v_flex().id("spaces").size_full().min_h(0).bg(C.black).overflow_hidden()
      .on_size_change((size, cx) => this.sized(size, cx))
      .child(this.header(collapsed, sp.filter((w) => shownSpace(w.id)).length))
      .child(v_flex().id("spaces-list").flex_1().min_h(0).pt(4).pb(10).overflow_y_scroll().track_scroll(this.scroll)
        .on_size_change((_size, cx) => { if (this.activeAt >= 0) { this.scroll.scroll_to_item(this.activeAt); cx.notify(); } })
        .on_mouse_up("left", (_e, cx) => { this.pressed = null; cx.notify(); })
        .children(list));
  }
}
