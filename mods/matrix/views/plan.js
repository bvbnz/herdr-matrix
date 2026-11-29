// The plan panel (Blueprint): what an agent means to do before it does it.
//
// For the agent you're looking at (or one you pick), it shows the latest plan
// the agent wrote in plan mode, its to-do list with the step in progress, and
// the recent plan files in Claude Code's plans folder (~/.claude/plans, or
// the plans folder in CLAUDE_CONFIG_DIR). When the agent waits for you to
// approve a plan, it says so, takes you to the agent's terminal, and keeps a
// reply ready for when the agent can take one.

import { div } from "gpui-kit";
import { h_flex, v_flex, InputState, TextView } from "gpui-base";
import { exec, hc, run, agents, checking, home, readTextFile, props, layout } from "herdr";
import { C, FONT } from "../kit/theme.js";
import { attach, detach, followed, sessionFor, sessions, store, claudeDir } from "../kit/store.js";
import { title, label, bar, dot, link, empty, scroll, icon, glass, button, field, spinner } from "../kit/ui.js";
import { ago, moment, cut, plural, tilde } from "../kit/format.js";
import { findNode } from "../kit/tree.js";
import { isMac } from "../kit/platform.js";
import { agentName, agentChip, sendError } from "./map-agents.js";
import { sendText } from "../kit/send.js";
import { presenting } from "../kit/present.js";

const FILES_MS = 30_000;
const NOTE_MS = 8000;
const LONG_PLAN = 1600; // characters before a plan folds
const FOLDED_H = 380;

/** Claude Code's plan folder, which follows CLAUDE_CONFIG_DIR. */
function plansDir() {
  return `${claudeDir()}/plans`;
}

/** The newest plan files: [{ path, name, at }], newest first. */
async function readPlanFiles(dir) {
  try {
    // Each file's change time in seconds, a tab, and its path: BSD stat on macOS, GNU stat on Linux.
    const stat = isMac() ? ["stat", "-f", "%m\t%N"] : ["stat", "-c", "%Y\t%n"];
    const r = await exec("find", [dir, "-maxdepth", "1", "-type", "f", "-name", "*.md", "-exec", ...stat, "{}", "+"], { timeout: 8000 });
    if (r.code !== 0 && !r.stdout.trim()) return [];
    return r.stdout.split("\n").filter(Boolean).map((line) => {
      const tab = line.indexOf("\t");
      const path = line.slice(tab + 1);
      return { path, name: path.split("/").pop(), at: Number(line.slice(0, tab)) * 1000 || 0 };
    }).sort((a, b) => b.at - a.at).slice(0, 10);
  } catch (_e) {
    return [];
  }
}

export default class PlanPanel {
  init(_p, cx) {
    this.size = { width: 420, height: 800 };
    this.pick = null; // an address the person picked, or null to follow
    this.picking = false;
    this.files = null;
    this.filesAt = 0;
    this.filesBusy = false;
    this.filesDir = null; // the folder the files came from
    this.opened = null; // { path, name, at, text }: a plan file shown in the panel
    this.full = false; // the plan shown in full
    this.note = null; // a message for the panel
    this.replyNote = null; // what happened to the last reply
    this.draftFor = null; // the plan a typed reply answers
    this.focusedReply = false;
    this.reply = InputState.new({ placeholder: "Tell the agent what to change" });
    this.reply.on("change", (_e, cx) => {
      const r = this.reading();
      this.draftFor = r.session?.planAt ?? null;
      cx.notify();
    });
    this.reply.on("submit", (_e, cx) => this.send(cx));
    this.reply.on("focus", (_e, cx) => { this.focusedReply = true; cx.notify(); });
    this.reply.on("blur", (_e, cx) => { this.focusedReply = false; cx.notify(); });
    this.closed = false;
    attach(this, cx);
    if (checking()) return;
    cx.timer.every(1000, (cx) => this.tick(cx));
    this.tick(cx);
  }

  close() {
    this.closed = true;
    detach(this);
  }

  /** False while the panel is a hidden child of the console's stack. */
  shown() {
    const p = props() ?? {};
    if (p.overlay) return true;
    const stack = findNode(layout(), "panel-body");
    const mine = (stack?.children ?? []).find((c) => c?.content?.props?.view === "plan");
    return !mine || !stack.active || stack.active === mine.id;
  }

  tick(cx) {
    if (this.closed) return;
    const now = Date.now();
    // Read again every 30 seconds, and at once when the plan folder turns out to be another one.
    const due = now - this.filesAt >= FILES_MS || this.filesDir !== plansDir();
    if (!this.filesBusy && due && this.shown()) this.loadFiles(cx);
    for (const k of ["note", "replyNote"]) {
      if (this[k] && !this[k].sticky && now - this[k].at >= NOTE_MS) {
        this[k] = null;
        cx.notify();
      }
    }
  }

  loadFiles(cx) {
    this.filesBusy = true;
    const dir = plansDir();
    cx.spawn(async (cx) => {
      this.files = await readPlanFiles(dir);
      this.filesDir = dir;
      this.filesAt = Date.now();
      this.filesBusy = false;
      cx.notify();
    });
  }

  openFile(cx, f) {
    cx.spawn(async (cx) => {
      let text = null;
      try {
        text = await readTextFile(f.path);
      } catch (_e) {
        text = null;
      }
      if (text === null) {
        this.note = { text: `${f.name} can't be read. It might have moved.`, colour: C.amber, at: Date.now() };
      } else {
        this.opened = { ...f, text };
        this.full = true;
      }
      cx.notify();
    });
  }

  // ---------------------------------------------------------------------------
  // What the panel reads
  // ---------------------------------------------------------------------------

  reading() {
    const list = sessions();
    const has = (a) => Boolean(a) && list.some((s) => s.address === a);
    let address = has(this.pick) ? this.pick : null;
    const ag = followed();
    if (!address && ag && has(ag.address)) address = ag.address;
    const session = address ? sessionFor(address) : null;
    const agent = address ? agents().find((a) => a.address === address) ?? null : null;
    const planAt = session?.planAt ?? 0;
    const turnAt = session?.turn?.startedAt ?? 0;
    const waiting = Boolean(agent && session?.plan && agent.status === "blocked" && planAt > turnAt && !session.asking);
    return { list, address, session, agent, followedAgent: ag, waiting, planAt };
  }

  send(cx) {
    const r = this.reading();
    const text = this.reply.value().trim();
    if (!text || !r.address || this.replyNote?.sticky) return;
    const name = agentName(r.agent) || r.address;
    this.replyNote = { text: `Sending your reply to ${cut(name, 40)}.`, colour: C.pale, at: Date.now(), sticky: true };
    cx.notify();
    cx.spawn(async (cx) => {
      let res;
      try {
        res = await sendText(r.address, text);
      } catch (e) {
        res = { code: -1, stdout: "", stderr: String(e?.message ?? e) };
      }
      if (res.code === 0) {
        this.reply.set_value("");
        this.draftFor = null;
        this.replyNote = { text: `Sent your reply to ${cut(name, 40)}.`, colour: C.green, at: Date.now() };
      } else if (res.code === 9) {
        this.replyNote = { text: "The plan dialog is open in the agent's terminal, so the agent can't take a reply. Reject the plan there, then click Send again.", colour: C.amber, at: Date.now() + 60_000 };
      } else {
        this.replyNote = { text: sendError(res, name, "your reply"), colour: C.amber, at: Date.now() };
      }
      cx.notify();
    });
  }

  // ---------------------------------------------------------------------------
  // Drawing
  // ---------------------------------------------------------------------------

  /** The strip under the title: the agent shown, and the picker. */
  strip(r) {
    const following = !this.pick || this.pick !== r.address;
    return h_flex().flex_none().h(34).px(12).gap(8).items_center().justify_between().border_b_1().border_color(C.line)
      .child(h_flex().gap(8).items_center().min_w(0).flex_1()
        .when(Boolean(r.agent), (el) => el.child(agentChip(`plan-agent-${r.address}`, r.agent, { max: 210 })))
        .when(!r.agent, (el) => el.child(div().text_size(11.5).text_color(C.dim).child("No agent shown")))
        .when(Boolean(r.agent), (el) => el.child(div().flex_none().text_size(10.5).text_color(C.dim).child(following ? "In view" : "Picked"))))
      .child(h_flex().id("plan-picker").flex_none().gap(4).items_center().px(6).h(22).rounded(4).cursor_pointer()
        .border_1().border_color(this.picking ? C.green : C.line).hover((s) => s.bg(C.hover))
        .tooltip("Pick the agent this panel shows")
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { this.picking = !this.picking; cx.notify(); })
        .child(div().font_family(FONT.mono).text_size(9.5).text_color(this.picking ? C.green : C.pale).child(this.picking ? "CLOSE" : `AGENTS ${r.list.length}`))
        .child(icon("down", 10, this.picking ? C.green : C.pale)));
  }

  pickerList(r) {
    const all = agents();
    const rows = r.list.map((s) => {
      const a = all.find((x) => x.address === s.address);
      const done = (s.todos ?? []).filter((t) => t.status === "completed").length;
      const meta = [s.plan ? `Plan ${ago(s.planAt)}` : "No plan", s.todos?.length ? `${done}/${s.todos.length} to-dos` : null].filter(Boolean).join(" · ");
      const on = s.address === r.address;
      return h_flex().id(`pick-${s.address}`).h(30).px(12).gap(8).items_center().cursor_pointer()
        .bg(on ? C.selected : C.clear).hover((st) => st.bg(C.hover))
        .on_click((_e, cx) => {
          this.pick = s.address;
          this.picking = false;
          this.opened = null;
          this.full = false;
          cx.notify();
        })
        .child(dot(a ? (a.status === "blocked" ? C.amber : a.status === "working" ? C.green : C.dim) : C.faint, false, 7))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(on ? C.green : C.white).child(a ? agentName(a) : s.name ?? s.address))
        .child(div().flex_none().text_size(10.5).text_color(C.dim).child(meta));
    });
    return v_flex().flex_none().py(4).border_b_1().border_color(C.line).bg(C.glassHi)
      .when(Boolean(this.pick), (el) => el.child(h_flex().id("pick-follow").h(30).px(12).gap(8).items_center().cursor_pointer()
        .hover((st) => st.bg(C.hover))
        .on_click((_e, cx) => {
          this.pick = null;
          this.picking = false;
          this.opened = null;
          this.full = false;
          cx.notify();
        })
        .child(icon("eye", 12, C.pale))
        .child(div().text_size(12).text_color(C.white).child("Follow the agent in view"))))
      .children(rows)
      .when(rows.length === 0, (el) => el.child(div().px(12).py(6).text_size(11.5).text_color(C.dim).child("No Claude Code sessions are running.")));
  }

  section(name, right) {
    return h_flex().pt(14).pb(8).gap(8).items_center().justify_between()
      .child(label(name, C.white))
      .when(Boolean(right), (el) => el.child(right));
  }

  /** The amber box for a plan that waits for approval, and the reply that goes with it. */
  approval(r, showReply) {
    const name = agentName(r.agent);
    const box = v_flex().mt(12).p(12).gap(8).rounded(6).border_1().border_color(r.waiting ? C.amber : C.edge).bg(r.waiting ? C.amberWash : C.glass);
    const reply = v_flex().gap(6)
      .child(div().text_size(11.5).text_color(C.pale).child(r.waiting
        ? "To ask for changes, reject the plan in the terminal, then send your reply here."
        : "Your reply goes to the agent as its next message."))
      .child(field(this.reply, { focused: this.focusedReply, h: 32 }))
      .child(h_flex().gap(8).items_center()
        .child(button("plan-send", "Send", (_e, cx) => this.send(cx), { kind: "primary", small: true, disabled: !this.reply.value().trim() || Boolean(this.replyNote?.sticky) }))
        .when(Boolean(this.replyNote), (el) => el.child(div().flex_1().min_w(0).text_size(11).text_color(this.replyNote.colour).child(this.replyNote.text))));
    if (!r.waiting) {
      return box.child(label("Reply to the plan", C.pale)).child(reply);
    }
    return box
      .child(h_flex().gap(8).items_center()
        .child(dot(C.amber, true, 8))
        .child(label("Waiting for your approval", C.amber)))
      .child(div().text_size(12.5).text_color(C.white).child(`${cut(name, 48)} wrote this plan and waits for you to approve it.`))
      .child(div().text_size(11.5).text_color(C.pale).child("You approve or reject the plan in the agent's terminal."))
      .child(h_flex().child(button("plan-go", "Go to the agent", () => run("agent.focus", { terminal: r.address }), { kind: "primary", small: true })))
      .when(showReply, (el) => el.child(div().h(1).w_full().bg(C.line)).child(reply));
  }

  planSection(r) {
    const s = r.session;
    const right = s?.plan ? div().text_size(11).text_color(C.dim).child(`Written ${moment(s.planAt)} · ${ago(s.planAt)}`) : null;
    if (!s?.plan) {
      return [this.section("Plan"), empty("No plan in this session.", "Plans appear when an agent leaves plan mode.")];
    }
    const long = s.plan.length > LONG_PLAN;
    const folded = long && !this.full && !r.waiting;
    const md = TextView.markdown(`plan-md-${r.address}-${s.planAt}`, s.plan).selectable(true);
    return [
      this.section("Plan", right),
      glass("plan-card").px(12).py(10).text_size(12.5).text_color(C.white).overflow_hidden()
        .when(folded, (el) => el.max_h(FOLDED_H))
        .child(md),
      ...(long && !r.waiting ? [h_flex().pt(6).child(link("plan-full", this.full ? "Show less of the plan" : "Show the whole plan", (_e, cx) => { this.full = !this.full; cx.notify(); }))] : []),
    ];
  }

  todoSection(r) {
    const todos = r.session?.todos ?? [];
    if (!todos.length) {
      return [this.section("To-dos"), empty("No to-dos in this session.", "To-dos appear when the agent writes a to-do list.")];
    }
    const done = todos.filter((t) => t.status === "completed").length;
    const w = Math.max(120, this.size.width - 24);
    return [
      this.section("To-dos", div().text_size(11.5).text_color(C.pale).child(`${done} of ${plural(todos.length, "to-do")} done`)),
      bar((100 * done) / todos.length, { w, h: 6, colour: done === todos.length ? C.mint : C.green }),
      v_flex().pt(8).gap(2).children(todos.map((t, i) => {
        const now = t.status === "in_progress";
        const finished = t.status === "completed";
        const mark = now
          // A slow native spinner: under 500 ms it would repaint the whole window all the time.
          ? div().flex_none().w(14).h(16).flex().items_center().justify_center().text_size(12).text_color(C.green).frames(["◐", "◓", "◑", "◒"], 500)
          : div().flex_none().mt(2).w(12).h(12).mx(1).rounded(2).border_1().border_color(finished ? C.green : C.edge).bg(finished ? C.green : C.black)
            .flex().items_center().justify_center().text_size(9).font_semibold().text_color(C.black).child(finished ? "✓" : "");
        return h_flex().id(`todo-${i}`).items_start().gap(8).py(4).px(6).rounded(4)
          .border_1().border_color(now ? C.edge : C.clear).bg(now ? C.hover : C.clear)
          .when(now && t.activeForm && t.activeForm !== t.content, (el) => el.tooltip(t.content))
          .child(mark)
          .child(div().flex_1().min_w(0).text_size(12).text_color(now ? C.white : finished ? C.dim : C.pale)
            .when(now, (el) => el.font_semibold())
            .child(now ? (t.activeForm || t.content) : t.content));
      })),
    ];
  }

  filesSection() {
    const right = div().id("plan-files-refresh").p(3).rounded(3).cursor_pointer().hover((s) => s.bg(C.hover))
      .tooltip("Read the plan files again")
      .on_click((_e, cx) => this.loadFiles(cx))
      .child(icon("refresh", 11, C.pale));
    const out = [this.section("Recent plan files", right)];
    if (presenting()) return [...out, div().text_size(11.5).text_color(C.dim).child("Your plan files are hidden in presenter mode.")];
    if (this.files === null) return [...out, h_flex().gap(8).items_center().child(spinner(C.green)).child(div().text_size(11.5).text_color(C.dim).child(`Reading ${tilde(plansDir(), home())}.`))];
    if (!this.files.length) return [...out, div().text_size(11.5).text_color(C.dim).child(`No plan files in ${tilde(plansDir(), home())}.`)];
    return [...out, v_flex().gap(1).children(this.files.map((f, i) => h_flex().id(`plan-file-${i}`).h(28).px(6).gap(8).items_center().rounded(4)
      .cursor_pointer().hover((s) => s.bg(C.hover)).tooltip(`Open ${f.name} in this panel`)
      .on_click((_e, cx) => this.openFile(cx, f))
      .child(icon("plan", 12, C.pale))
      .child(div().flex_1().min_w(0).truncate().font_family(FONT.mono).text_size(11).text_color(C.white).child(f.name))
      .child(div().flex_none().text_size(10.5).text_color(C.dim).child(ago(f.at)))))];
  }

  openedBody() {
    const f = this.opened;
    return [
      h_flex().pt(12).pb(8).gap(8).items_center().justify_between()
        .child(link("plan-back", "Back to the agent's plan", (_e, cx) => { this.opened = null; this.full = false; cx.notify(); }))
        .child(div().text_size(11).text_color(C.dim).child(`Changed ${ago(f.at)}`)),
      h_flex().id("plan-file-path").pb(8).gap(6).items_center().tooltip(tilde(f.path, home()))
        .child(icon("plan", 12, C.pale))
        .child(div().min_w(0).truncate().font_family(FONT.mono).text_size(11.5).text_color(C.white).child(f.name)),
      glass("plan-file-card").px(12).py(10).text_size(12.5).text_color(C.white)
        .child(TextView.markdown(`plan-file-md-${f.path}-${f.at}`, f.text).selectable(true)),
    ];
  }

  render() {
    const r = this.reading();
    const root = v_flex().id("plan").size_full().bg(C.black).overflow_hidden()
      .on_size_change((size, cx) => {
        if (Math.abs(size.width - this.size.width) >= 1) {
          this.size = size;
          cx.notify();
        }
      })
      .child(title("Plan and to-dos"))
      .child(this.strip(r))
      .when(this.picking, (el) => el.child(this.pickerList(r)));
    let body;
    if (this.opened) {
      body = this.openedBody();
    } else if (!r.session) {
      const loading = !checking() && !store.feed.at;
      body = [
        loading
          ? empty("Reading Claude Code's sessions.")
          : empty(r.followedAgent ? "The agent in view isn't a Claude Code session." : "No agent in view.", r.list.length ? "To see another agent's plan, pick it from Agents." : "Plans appear when an agent leaves plan mode."),
        ...this.filesSection(),
      ];
    } else {
      const draft = Boolean(this.reply.value().trim()) && this.draftFor === r.session.planAt;
      const showReply = r.waiting || draft || Boolean(this.replyNote);
      const plan = this.planSection(r);
      const todos = this.todoSection(r);
      body = [
        ...(r.waiting || draft || this.replyNote ? [this.approval(r, showReply)] : []),
        ...(r.waiting ? [...plan, ...todos] : [...todos, ...plan]),
        ...this.filesSection(),
      ];
    }
    return root
      .when(Boolean(this.note), (el) => el.child(div().flex_none().mx(12).mt(8).text_size(11.5).text_color(this.note.colour).child(this.note.text)))
      .child(scroll("plan-scroll").px(12).pb(16).children(body));
  }
}
