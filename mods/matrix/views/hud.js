// The HUD: a bar under the terminals with Agent Smith, the usage meters, a
// rotating row of facts, Smith's line, status tags and the agents at work.
// It follows the agent you're looking at: the focused pane's agent, else the
// one that changed last.

import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { agents, terminals, panes, focused, run, hc, shared, setShared, openOverlay, closeOverlay, nextCommand, checking, layout } from "herdr";
import { C, FONT, tone, WARN_AT, CONTEXT_WARN_AT } from "../kit/theme.js";
import { Rain, rainSettings, setRain, nextAmount } from "../kit/rain.js";
import { Stage, smithPose, sentinelPose, SMITH_HEARD, SENTINEL_WORDS } from "../kit/cast.js";
import { startBackdrop, notePointer } from "../kit/backdrop.js";
import { attach, detach, followed, sessionFor, limits, week, store, ensureLoop, homeDir } from "../kit/store.js";
import { tokens, span, moment, modelName, family, pace, toolName, cut, plural, dollars, base, tilde } from "../kit/format.js";
import { meter, sparkline, tag, dot, sentinelIcon, label, Arm, icon } from "../kit/ui.js";
import { findNode } from "../kit/tree.js";
import { keepClock } from "../kit/clock.js";
import { POWERS, POWER_NAMES, power, chosenPower, setPower, nextPower, batteryOverride, watchBattery } from "../kit/power.js";
import { togglePresent, presentOff, shownSpace } from "../kit/present.js";

const FACTS_MS = 30_000;
const DYING_MS = 5200;

const STEPS = {
  thinking: { word: "Thinking", says: "Thinking" },
  writing: { word: "Writing", says: "Writing a reply" },
  calling: { word: "Running", says: "Running" },
  running: { word: "Running", says: "Running" },
  idle: { word: "Working", says: "Working" },
};

// An optional rule for subagents (Matrix settings, off unless turned on): one
// that researches runs on a lighter model, and only the one that writes the
// report runs on the session's.
const RESEARCHER = /research/i;
const WRITER = /report|writer/i;
const LIGHT = /sonnet|haiku/i;

export function isOffRule(model, ...words) {
  if (shared("matrix.researchRule") !== true) return false;
  const said = words.filter((w) => typeof w === "string");
  return Boolean(model) && !LIGHT.test(model) && said.some((w) => RESEARCHER.test(w)) && !said.some((w) => WRITER.test(w));
}

/** The panes of the tab on screen. */
function tabPanes() {
  const tab = focused()?.tab;
  return tab ? panes().filter((p) => p.tab === tab) : [];
}

/** The panes a zoomed tab hides whose agent needs the person. */
export function hiddenNeedy(mates) {
  if (!mates.some((p) => p.zoomed)) return [];
  return mates.filter((p) => !p.zoomed && p.status === "blocked").map((p) => p.pane);
}

/** The pane one step on from the focused one (the zoomed one when a mod has the focus). */
export function stepPane(mates, step) {
  if (mates.length < 2) return null;
  let i = mates.findIndex((p) => p.focused);
  if (i < 0) i = mates.findIndex((p) => p.zoomed);
  if (i < 0) return mates[0].pane;
  return mates[(i + step + mates.length) % mates.length].pane;
}

const EFFORT_NAMES = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" };

export default class Hud {
  init(_p, cx) {
    this.size = { width: 1200, height: 148 };
    this.rain = new Rain({ id: "hud-rain" });
    this.smith = new Stage("smith", "hud-smith");
    this.sentinel = new Stage("sentinel", "hud-sent");
    this.rain.mount(cx);
    this.smith.mount(cx, 116);
    this.sentinel.show(false);
    this.sentinel.mount(cx, 116);
    // The HUD is always in the Matrix layout, so it runs the rain behind the chat window.
    startBackdrop(cx);
    this.watch = null; // a subagent id, or an hc terminal address
    this.dying = null; // { id, until }
    this.factsPage = 0;
    this.factsAt = Date.now();
    this.turns = new Map();
    this.ended = new Map(); // sub id -> first seen ended
    this.arm = new Arm();
    attach(this, cx);
    cx.timer.every(250, (cx) => this.tick(cx));
    // Keys: bind "matrix.<command>" in keys.json (see the README).
    if (!checking()) {
      cx.spawn(async (cx) => {
        for (;;) {
          const c = await nextCommand();
          this.command(c);
          cx.notify();
        }
      });
    }
  }

  command(c) {
    const { amount } = rainSettings();
    if (c === "rain") setRain({ amount: nextAmount(amount) });
    else if (/^rain-(off|few|some|full)$/.test(c)) setRain({ amount: c.slice(5) });
    else if (c === "dim" || c === "normal" || c === "bright") setRain({ brightness: c });
    else if (c === "power") setPower(nextPower(chosenPower()));
    else if (c.startsWith("power-") && POWERS.includes(c.slice(6))) setPower(c.slice(6));
    else if (c === "settings") {
      // Opens the settings window, or closes it when this command opened it.
      if (this.settingsId) {
        closeOverlay(this.settingsId);
        this.settingsId = null;
      } else {
        this.settingsId = openOverlay({ mod: "matrix", props: { view: "settings" }, kind: "window", key: "matrix-settings", width: 560, height: 560 });
      }
    }
    else if (c === "present") togglePresent(focused()?.space ?? null);
    else if (c === "present-off") presentOff();
    else if (c === "pane-next" || c === "pane-prev") {
      // Steps through the panes of the tab on screen. A zoomed tab stays
      // zoomed: Herdr moves the zoom with the focus.
      const pane = stepPane(tabPanes(), c === "pane-next" ? 1 : -1);
      if (pane) run("pane.focus", { pane });
    } else if (c === "watch-next") {
      const r = this.reading();
      const ids = r.subs.map((x) => x.id);
      const i = ids.indexOf(this.watch);
      this.watch = ids.length ? (i + 1 < ids.length ? ids[i + 1] : null) : null;
    } else if (c === "watch-off") this.watch = null;
    else if (c === "recent-read" || c === "recent-edit") {
      // Commands reach only views on screen, so the HUD (always shown) opens
      // the editor panel and passes the jump on once it shows.
      const shown = findNode(layout(), "panel-body")?.active === "editor" && !findNode(layout(), "panel")?.hidden;
      if (!shown) {
        run("layout.select", { stack: "panel-body", child: "editor" });
        run("layout.show", { id: "panel" });
        this.pending = `open-${c}`;
      }
    }
  }

  close() {
    detach(this);
  }

  tick(cx) {
    const now = Date.now();
    let changed = false;
    ensureLoop(cx);
    keepClock(cx);
    startBackdrop(cx);
    notePointer();
    watchBattery(cx);
    if (this.pending) {
      run(`matrix.${this.pending}`);
      this.pending = null;
    }
    // Who is in the tile and what they do: set here, never from render.
    const r = this.reading();
    const watching = this.watched(r);
    // Only the tile on screen plays; the other waits.
    this.smith.show(!watching);
    this.sentinel.show(Boolean(watching));
    if (watching) {
      this.sentinel.want(sentinelPose(watching));
    } else {
      this.smith.want(smithPose({ working: r.working, phase: r.s?.turn?.phase, waiting: r.waiting, warning: Boolean(r.warnLimit || r.warnCtx), agents: r.crew }));
      // He glances across when you move to another agent.
      const followed = r.ag?.address ?? null;
      if (followed && this.followed && followed !== this.followed) this.smith.react("look");
      this.followed = followed;
      // He glances across too when an agent in a pane the zoom hides starts to need you.
      const needy = hiddenNeedy(tabPanes());
      if (needy.some((pane) => !this.needy?.includes(pane))) this.smith.react("look");
      this.needy = needy;
      // He nods when a new prompt arrives.
      if (r.ag && r.s) {
        const before = this.turns.get(r.ag.address);
        const count = r.s.turn.count;
        this.turns.set(r.ag.address, count);
        if (before !== undefined && count > before) this.smith.react(SMITH_HEARD);
      }
    }
    const shownId = watching?.id ?? null;
    if (shownId !== this.shownId) {
      this.shownId = shownId;
      changed = true;
    }
    if (now - this.factsAt >= FACTS_MS && !shared("matrix.factPin")) {
      this.factsAt = now;
      this.factsPage += 1;
      changed = true;
    }
    if (this.dying && now >= this.dying.until) {
      this.dying = null;
      changed = true;
    }
    if (this.arm.key && now >= this.arm.until) {
      this.arm.key = null;
      changed = true;
    }
    if (this.stopping && now >= this.stopping.until) {
      this.stopping = null;
      changed = true;
    }
    if (changed) cx.notify();
  }

  // ---------------------------------------------------------------------------
  // What the HUD reads
  // ---------------------------------------------------------------------------

  reading() {
    const ag = followed();
    const s = sessionFor(ag?.address);
    const lim = limits();
    const working = ag?.status === "working";
    const waiting = ag?.status === "blocked";
    const ctx = s?.context ?? {};
    const warnLimit = lim.slice().sort((a, b) => b.percent - a.percent).find((l) => l.percent >= WARN_AT);
    const warnCtx = (ctx.percent ?? 0) >= CONTEXT_WARN_AT;
    const now = Date.now();
    const subs = (s?.subagents ?? []).filter((x) => {
      if (x.status === "running") return true;
      if (x.status === "failed" || x.status === "stopped") {
        if (!this.ended.has(x.id)) this.ended.set(x.id, now);
        return now - this.ended.get(x.id) < DYING_MS + 1500;
      }
      return false;
    });
    const kids = ag ? terminals().filter((t) => t.parent === ag.address && (t.state ?? "live") === "live") : [];
    const crew = subs.length + kids.length;
    return { ag, s, lim, working, waiting, ctx, warnLimit, warnCtx, subs, kids, crew, now };
  }

  stepOf(r) {
    return STEPS[r.s?.turn?.phase] ?? STEPS.idle;
  }

  word(r) {
    if (!r.ag) return "Standby";
    if (r.waiting) return "Waiting";
    if (r.warnLimit || r.warnCtx) return r.working ? this.stepOf(r).word : "Warning";
    if (r.working) return this.stepOf(r).word;
    return r.crew > 0 ? "Directing" : "Standby";
  }

  line(r) {
    if (!r.ag) return "No agent in view. Start one from the + menu in the tab bar.";
    if (r.waiting) return r.s?.asking ? "Waiting for your answer to a question." : "Waiting for your permission.";
    if (!r.working) {
      if (r.warnLimit) return `The ${r.warnLimit.name.toLowerCase()} limit is at ${Math.round(r.warnLimit.percent)}%.`;
      if (r.warnCtx) return `The context is ${Math.round(r.ctx.percent)}% full.`;
      return r.crew > 0 ? `Directing ${plural(r.crew, "agent")}.` : "I am watching the system.";
    }
    const step = this.stepOf(r);
    const t = r.s?.turn ?? {};
    const tool = t.phase === "calling" ? toolName(t.tool) : "";
    const elapsed = t.startedAt ? ` · ${span(r.now - t.startedAt)}` : "";
    const crew = r.crew > 0 ? ` · ${plural(r.crew, "agent")} at work` : "";
    return `${step.says}${tool ? ` ${tool}` : ""}${elapsed}${crew}`;
  }

  detail(r) {
    const t = r.s?.turn ?? {};
    if (r.working && t.phase === "calling" && t.toolDetail) return t.toolDetail;
    return "";
  }

  /** The meters: context first with the compaction mark, then the limits. */
  meters(r) {
    const list = [];
    const ctx = r.ctx;
    const mark = ctx.window ? (100 * ctx.compactAt) / ctx.window : undefined;
    // The window's size, as Claude Code's status line gave it: 1M or 200k.
    const size = !ctx.window ? "" : ctx.window >= 1_000_000 ? `${+(ctx.window / 1_000_000).toFixed(1)}M` : `${Math.round(ctx.window / 1000)}k`;
    list.push({ id: "m-ctx", name: size ? `Context ${size}` : "Context", percent: ctx.percent ?? undefined, mark, about: !ctx.exact && ctx.percent !== undefined && ctx.percent !== null });
    const fam = family(r.s?.model).toLowerCase();
    const weekly = r.lim.find((l) => l.kind === "weekly_all" || l.kind === "seven_day");
    const scoped = r.lim.filter((l) => l !== weekly && !l.kind.startsWith("five"));
    const mine = scoped.find((l) => l.name.toLowerCase().startsWith(fam)) ?? scoped.sort((a, b) => b.percent - a.percent)[0];
    const five = r.lim.find((l) => l.kind.startsWith("five"));
    const tickOf = (l) => (l ? pace(l)?.expected : undefined);
    list.push({ id: "m-week", name: "Weekly", percent: weekly?.percent, tick: tickOf(weekly) });
    if (mine) list.push({ id: "m-model", name: mine.name, percent: mine.percent, tick: tickOf(mine) });
    list.push({ id: "m-five", name: "5-hour", percent: five?.percent, tick: tickOf(five) });
    return list;
  }

  /** The facts for the rotating row, most wanted first. */
  facts(r) {
    const list = [];
    const now = r.now;
    const weekly = r.lim.find((l) => l.kind === "weekly_all" || l.kind === "seven_day");
    if (weekly) {
      const run = pace(weekly, now);
      const at = weekly.resetsAt ? moment(weekly.resetsAt, true) : undefined;
      if (run) {
        list.push({ key: "week-reset", text: `Weekly limit resets ${at ?? ""} · ${span(run.leftMs)} left` });
        if (run.outAt) list.push({ key: "week-pace", text: `At this rate the week runs out ${moment(run.outAt, true)}`, colour: C.amber });
        else if (run.projected !== undefined) list.push({ key: "week-pace", text: `On track for ${Math.round(Math.min(100, run.projected))}% by the reset` });
      }
    }
    const scopedHigh = r.lim.filter((l) => l.kind === "weekly_scoped" && l.percent >= WARN_AT);
    for (const l of scopedHigh) {
      const run = pace(l, now);
      list.push({ key: `scoped-${l.name}`, text: `${l.name} limit at ${Math.round(l.percent)}%${run ? ` · resets in ${span(run.leftMs)}` : ""}`, colour: tone(l.percent) });
    }
    const ctx = r.ctx;
    if (ctx.tokens && r.s?.turn?.count) {
      const toCompact = Math.max(0, ctx.compactAt - ctx.tokens);
      const toFull = Math.max(0, ctx.window - ctx.tokens);
      if (r.s.turn.count >= 4) {
        const per = ctx.tokens / r.s.turn.count;
        list.push({ key: "ctx-turns", text: `About ${Math.round(toCompact / per)} turns until auto-compaction, ${Math.round(toFull / per)} until the window is full` });
      } else if (r.s.calls?.total) {
        // A few long turns say little; tool calls say more.
        const per = ctx.tokens / r.s.calls.total;
        list.push({ key: "ctx-turns", text: `About ${Math.round(toCompact / per)} tool calls until auto-compaction, at ${tokens(per)} tokens a call` });
      }
    }
    const s = r.s;
    if (s?.cost) {
      const share = s.cost > 0 ? Math.round((100 * (s.agentsCost ?? 0)) / s.cost) : 0;
      list.push({ key: "agents-session", text: `Agents used ${share}% of this session's spend` });
    }
    const w = week();
    if (w?.cost) {
      const share = Math.round((100 * (w.agentsCost ?? 0)) / w.cost);
      list.push({ key: "agents-week", text: `Agents used ${share}% of the week's spend` });
    }
    if (s?.byModel) {
      const parts = Object.entries(s.byModel).filter(([, v]) => v.cost > 0.005).sort((a, b) => b[1].cost - a[1].cost)
        .slice(0, 3).map(([m, v]) => `${family(m)} ${dollars(v.cost)}`);
      if (parts.length) list.push({ key: "models-session", text: `This session at API prices: ${parts.join(" · ")}` });
    }
    if (w?.byModel) {
      const parts = Object.entries(w.byModel).filter(([, v]) => v.cost > 0.5).sort((a, b) => b[1].cost - a[1].cost)
        .slice(0, 3).map(([m, v]) => `${family(m)} ${dollars(v.cost)}`);
      if (parts.length) list.push({ key: "models-week", text: `This week at API prices: ${parts.join(" · ")}` });
    }
    const five = r.lim.find((l) => l.kind.startsWith("five"));
    if (five?.resetsAt) {
      const run = pace(five, now);
      if (run) list.push({ key: "five-reset", text: `5-hour limit resets in ${span(run.leftMs)}` });
    }
    if (ctx.tokens) list.push({ key: "ctx-tokens", text: `${tokens(ctx.tokens)} of ${tokens(ctx.window)} tokens in context` });
    if (s?.turn?.lastMs) list.push({ key: "last-turn", text: `The last turn took ${span(s.turn.lastMs)}` });
    return list;
  }

  // ---------------------------------------------------------------------------
  // Drawing
  // ---------------------------------------------------------------------------

  watched(r) {
    return this.dying ? r.subs.find((x) => x.id === this.dying.id) : r.subs.find((x) => x.id === this.watch);
  }

  tile(r) {
    const watching = this.watched(r);
    if (watching) return this.sentinel.element(this.sentinel.size, { border: watching.status === "failed" ? C.red : C.edge });
    return this.smith.element(this.smith.size, { border: r.waiting ? C.amber : C.edge });
  }

  cells(r) {
    const frames = ["▮▯▯▯▯▯▯▯", "▮▮▯▯▯▯▯▯", "▮▮▮▯▯▯▯▯", "▮▮▮▮▯▯▯▯", "▮▮▮▮▮▯▯▯", "▮▮▮▮▮▮▯▯", "▮▮▮▮▮▮▮▯", "▮▮▮▮▮▮▮▮", "▯▮▮▮▮▮▮▮", "▯▯▮▮▮▮▮▮", "▯▯▯▮▮▮▮▮", "▯▯▯▯▮▮▮▮", "▯▯▯▯▯▮▮▮", "▯▯▯▯▯▯▮▮", "▯▯▯▯▯▯▯▮", "▯▯▯▯▯▯▯▯"];
    const el = div().font_family(FONT.mono).text_size(10).text_color(r.working ? C.green : C.faint);
    return r.working ? el.frames(frames, 220) : el.child("▯▯▯▯▯▯▯▯");
  }

  statusRow(r, w) {
    const word = this.word(r);
    const warn = word === "Warning" || word === "Waiting";
    const metersW = Math.max(90, Math.min(170, Math.floor((w - 420) / 4)));
    const ms = this.meters(r);
    const shown = w < 760 ? ms.slice(0, 2) : ms;
    const calls = r.s?.calls ?? { total: 0, buckets: [] };
    return h_flex().gap(16).items_center().min_w(0)
      .child(v_flex().gap(3).w(132).flex_none()
        .child(h_flex().gap(6).items_center()
          .child(div().font_family(FONT.mono).text_size(9.5).text_color(C.dim).child("SMITH"))
          .child(div().font_family(FONT.mono).text_size(13).font_semibold().text_color(warn ? C.amber : C.green).child(word.toUpperCase())))
        .child(this.cells(r)))
      .child(h_flex().gap(14).items_center().flex_1().min_w(0)
        .children(shown.map((m) => meter({ ...m, w: metersW }))))
      .when(w >= 980, (el) => el.child(h_flex().gap(10).items_center().flex_none()
        .child(v_flex().items_end()
          .child(label("Tool calls", C.dim))
          .child(div().font_family(FONT.mono).text_size(13).text_color(C.white).child(String(calls.total ?? 0))))
        .child(sparkline(calls.buckets ?? [], { w: 72, h: 22 }))
        .child(v_flex().items_end()
          .child(label("Model", C.dim))
          .child(div().font_family(FONT.mono).text_size(12).text_color(C.mint).child(r.s?.model ? modelName(r.s.model).toUpperCase() : "--")))));
  }

  factsRow(r, w) {
    const all = this.facts(r);
    const pin = shared("matrix.factPin");
    const per = w >= 1300 ? 3 : w >= 900 ? 2 : 1;
    let page = [];
    let pages = Math.max(1, Math.ceil(all.length / per));
    if (pin) {
      const pinned = all.find((f) => f.key === pin);
      page = pinned ? [pinned, ...all.filter((f) => f.key !== pin)].slice(0, per) : all.slice(0, per);
      pages = 1;
    } else {
      const i = this.factsPage % pages;
      page = all.slice(i * per, i * per + per);
    }
    const step = (by) => (_e, cx) => {
      this.factsPage = (this.factsPage + by + pages) % pages;
      this.factsAt = Date.now();
      cx.notify();
    };
    return h_flex().h(18).gap(14).items_center().min_w(0)
      .child(h_flex().gap(4).items_center().flex_none()
        .child(div().id("facts-prev").text_size(11).text_color(C.dim).cursor_pointer().hover((s) => s.text_color(C.white)).on_click(step(-1)).child("◂"))
        .child(div().font_family(FONT.mono).text_size(9.5).text_color(C.dim).child(`${(this.factsPage % pages) + 1}/${pages}`))
        .child(div().id("facts-next").text_size(11).text_color(C.dim).cursor_pointer().hover((s) => s.text_color(C.white)).on_click(step(1)).child("▸")))
      .children(page.map((f) => h_flex().id(`fact-${f.key}`).gap(5).items_center().min_w(0).flex_shrink(1)
        .cursor_pointer().tooltip(pin === f.key ? "Unpin this fact" : "Pin this fact")
        .on_click((_e, cx) => { setShared("matrix.factPin", pin === f.key ? null : f.key); cx.notify(); })
        .child(div().flex_none().w(5).h(5).rounded(1).bg(pin === f.key ? C.mint : (f.colour ?? C.mute)))
        .child(div().min_w(0).truncate().text_size(11.5).text_color(f.colour ?? C.pale).child(f.text))))
      .when(page.length === 0, (el) => el.child(div().text_size(11.5).text_color(C.dim).child("Facts appear once Claude Code reports its usage.")));
  }

  lineRow(r) {
    const watching = r.subs.find((x) => x.id === this.watch);
    let words;
    let extra = "";
    if (watching) {
      words = watching.lastWords || `${SENTINEL_WORDS[sentinelPose(watching)]}: ${watching.description || watching.type}`;
    } else {
      words = this.line(r);
      extra = this.detail(r);
    }
    return h_flex().gap(8).items_center().min_w(0)
      .child(div().flex_none().font_family(FONT.mono).text_size(11).text_color(watching ? C.red : C.green).child(watching ? "SENTINEL ›" : "SMITH ›"))
      .child(div().min_w(0).truncate().text_size(12.5).text_color(C.white).child(cut(words, 220)))
      .when(Boolean(extra), (el) => el.child(div().min_w(0).flex_shrink(1).truncate().font_family(FONT.mono).text_size(11).text_color(C.dim).child(extra)));
  }

  tagsRow(r, w) {
    const s = r.s;
    const need = agents().filter((a) => a.status === "blocked" && shownSpace(a.space));
    const state = !r.ag ? ["Standby", C.dim] : r.working ? ["Active", C.green] : r.crew > 0 ? ["Agents at work", C.green] : r.waiting ? ["Waiting", C.amber] : ["Standby", C.dim];
    const lint = s?.lint;
    const changed = s?.files?.changed?.length ?? 0;
    const { amount } = rainSettings();
    const lit = { off: 0, few: 1, some: 2, full: 3 }[amount] ?? 2;
    // What Claude Code's status line showed, now that it stays quiet in
    // Herdr: the folder, the model and the output style. The status row
    // shows the model from 980 px up, so the tag shows only under that.
    const folder = base(s?.cwd);
    const model = w < 980 && s?.model ? modelName(s.model) : "";
    const style = s?.outputStyle && s.outputStyle.toLowerCase() !== "default" ? s.outputStyle : "";
    // Claude's effort level, between the model and the output style.
    const effort = typeof s?.effort === "string" ? EFFORT_NAMES[s.effort] ?? s.effort : "";
    // The tags give way at a narrow width, and the rain and settings stay.
    // The tags that need you come first, so they are the last to go.
    const tags = h_flex().gap(6).items_center().flex_1().min_w(0)
      .child(tag(state[0], state[1], r.working))
      .when(need.length > 0, (el) => el.child(h_flex().id("needs-you").flex_none().gap(5).items_center().px(7).h(18).rounded(3).bg(C.amber).cursor_pointer()
        .child(div().font_family(FONT.mono).text_size(9).text_color(C.black).frames(["●", "○"], 600))
        .on_click(() => run("agent.focus", { terminal: need[0].address }))
        .child(div().font_family(FONT.mono).text_size(9.5).font_semibold().text_color(C.black)
          .child(need.length === 1 ? `${need[0].space_name.toUpperCase()} NEEDS YOU` : `${need.length} AGENTS NEED YOU`))))
      .when(Boolean(store.feed.error), (el) => el.child(div().id("feed-error").flex_none().tooltip(`The data feed failed: ${cut(store.feed.error, 160)}`)
        .child(tag("Feed error", C.red))))
      .when(Boolean(s), (el) => el
        .child(tag(`Turn ${s.turn.count}`, C.pale))
        .child(tag(`${changed} ${changed === 1 ? "file" : "files"} changed`, C.pale))
        .when(Boolean(folder), (e) => e.child(div().id("tag-folder").flex_none().tooltip(tilde(s.cwd, homeDir())).child(tag(folder, C.pale))))
        .when(Boolean(s.branch && s.branch !== "HEAD"), (e) => e.child(tag(s.branch, C.mint)))
        .when(Boolean(model), (e) => e.child(tag(model, C.mint)))
        .when(Boolean(effort), (e) => e.child(div().id("tag-effort").flex_none().tooltip(`Effort level: ${effort.toLowerCase()}. Higher levels think longer and use more of your limits.`).child(tag(`${effort} effort`, C.mint))))
        .when(Boolean(style), (e) => e.child(div().id("tag-style").flex_none().tooltip("Output style").child(tag(style, C.pale)))))
      // The LINT light shows only when the session reports a lint state. That
      // state comes from an optional writing linter.
      .when(lint === "checked" || lint === "unchecked", (el) => el.child(h_flex().id("lint-light").flex_none().gap(4).items_center().px(6).h(18).rounded(3).border_1().border_color(C.line)
        .tooltip(lint === "checked" ? "The last draft went through the writing linter." : "A draft was written and has not been linted since.")
        .child(dot(lint === "checked" ? C.green : C.amber, lint === "unchecked"))
        .child(div().font_family(FONT.mono).text_size(9.5).text_color(C.pale).child("LINT"))));
    return h_flex().gap(6).items_center().min_w(0)
      .child(tags)
      .child(h_flex().id("rain-toggle").flex_none().gap(2).items_end().h(18).px(5).rounded(3).cursor_pointer()
        .tooltip(`Rain: ${amount}. Click to change.`)
        .hover((st) => st.bg(C.hover))
        .on_click((_e, cx) => { setRain({ amount: nextAmount(amount) }); cx.notify(); })
        .child(div().w(2).h(8).rounded(1).bg(lit >= 1 ? C.green : C.faint))
        .child(div().w(2).h(13).rounded(1).bg(lit >= 2 ? C.green : C.faint))
        .child(div().w(2).h(10).rounded(1).bg(lit >= 3 ? C.green : C.faint)))
      .child(this.powerButton())
      .child(div().id("hud-settings").flex_none().px(4).h(18).flex().items_center().cursor_pointer().rounded(3).hover((st) => st.bg(C.hover))
        .tooltip("Matrix settings")
        .on_click(() => openOverlay({ mod: "matrix", props: { view: "settings" }, kind: "window", key: "matrix-settings", width: 560, height: 560 }))
        .child(icon("gear", 13, C.dim)));
  }

  /** A small battery: three cells for Full, two for Balanced, one for Saver, none for Still. */
  powerButton() {
    const now = power();
    const chosen = chosenPower();
    const lit = { full: 3, balanced: 2, saver: 1, still: 0 }[now] ?? 3;
    const forced = batteryOverride();
    const colour = forced ? C.amber : C.green;
    const tip = forced
      ? `Power: ${POWER_NAMES[now]}, because the computer is on battery. You chose ${POWER_NAMES[chosen]}. Click for ${POWER_NAMES[nextPower(chosen)]}.`
      : `Power: ${POWER_NAMES[now]}. Click for ${POWER_NAMES[nextPower(chosen)]}.`;
    const cell = (k) => div().w(3).h(5).rounded(0.5).bg(lit >= k ? colour : C.faint);
    return h_flex().id("power-toggle").flex_none().items_center().h(18).px(5).rounded(3).cursor_pointer()
      .tooltip(tip)
      .hover((st) => st.bg(C.hover))
      .on_click((_e, cx) => { setPower(nextPower(chosenPower())); cx.notify(); })
      .child(h_flex().gap(1).items_center().p(1).h(9).rounded(2).border_1().border_color(forced ? C.amber : C.dim)
        .child(cell(1)).child(cell(2)).child(cell(3)))
      .child(div().w(1.5).h(4).rounded(0.5).bg(forced ? C.amber : C.dim));
  }

  agentRows(r, w) {
    const rows = [];
    r.subs.forEach((x, i) => {
      const off = isOffRule(x.model, x.type, x.description);
      const dead = x.status === "failed" || x.status === "stopped";
      if (dead && !this.dying && this.ended.get(x.id) && Date.now() - this.ended.get(x.id) < 500) this.dying = { id: x.id, until: Date.now() + DYING_MS };
      rows.push({
        key: `s-${x.id}`, n: i + 1, task: x.description || x.type || "Agent", model: family(x.model), off,
        tool: dead ? (x.status === "failed" ? "Failed" : "Stopped") : x.tool ? toolName(x.tool) : SENTINEL_WORDS[sentinelPose(x)],
        tokens: x.context ?? x.tokens, calls: x.calls, dead, watch: () => { this.watch = this.watch === x.id ? null : x.id; },
        // Claude Code stops background agents only all at once (ctrl+x ctrl+k,
        // twice). Esc ends the session's turn, which stops a foreground agent.
        stop: x.background
          ? { key: `stop-${x.id}`, all: true, label: "Stop every background agent in this session", act: (cx) => this.stopBackground(cx, r.ag.address) }
          : { key: `stop-${x.id}`, label: "Stop the turn, and this agent with it", act: () => hc(["interrupt", r.ag.address]) },
      });
    });
    r.kids.forEach((t, j) => {
      rows.push({
        key: `t-${t.address}`, n: r.subs.length + j + 1, task: t.name || t.title || t.address, model: t.report?.app ?? t.program?.name ?? "",
        tool: t.status?.state ?? (typeof t.status === "string" ? t.status : ""), tokens: undefined, calls: undefined,
        watch: () => run("terminal.peek", { terminal: t.address }),
        stop: { key: `stop-${t.address}`, label: "Stop", act: () => run("terminal.kill", { terminal: t.address }) },
      });
    });
    return rows;
  }

  /** Presses ctrl+x ctrl+k twice in the session, which stops all its background agents. */
  stopBackground(cx, address) {
    cx.spawn(async (cx) => {
      try {
        await hc(["keys", address, "ctrl+x", "ctrl+k"]);
        await cx.sleep(800);
        await hc(["keys", address, "ctrl+x", "ctrl+k"]);
      } catch (_e) { /* the row stops showing Stopping after 10 seconds */ }
    });
  }

  agentsPanel(r, w) {
    const rows = this.agentRows(r, w);
    const watching = this.watch && r.subs.some((x) => x.id === this.watch);
    const head = h_flex().h(20).items_center().justify_between()
      .child(label(rows.length ? `Agents at work · ${rows.length}` : "Agents", C.green))
      .when(watching, (el) => el.child(div().id("all-agents").text_size(10.5).text_color(C.green).cursor_pointer()
        .on_click((_e, cx) => { this.watch = null; cx.notify(); }).child("All agents")));
    if (!rows.length) {
      return v_flex().gap(4).child(head).child(div().text_size(11).text_color(C.dim).child(r.ag ? "No agents at work in this session." : "No agent in view."));
    }
    return v_flex().gap(2).min_h(0).child(head).children(rows.slice(0, 4).map((row) => {
      const armed = this.arm.armed(row.stop.key);
      const stopping = !row.dead && this.stopping?.key === row.stop.key && Date.now() < this.stopping.until;
      return h_flex().id(row.key).h(22).gap(6).items_center().px(4).rounded(3).cursor_pointer()
        .bg(this.watch && row.key === `s-${this.watch}` ? C.selected : C.clear)
        .hover((s) => s.bg(C.hover))
        .on_click((_e, cx) => { row.watch(); cx.notify(); })
        .child(sentinelIcon(row.n, row.dead ? C.red : C.green, 18))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(row.dead ? C.red : C.white).child(row.task))
        .child(div().id(`${row.key}-model`).flex_none().font_family(FONT.mono).text_size(9.5).text_color(row.off ? C.amber : C.pale)
          .when(row.off, (e) => e.tooltip("This research agent doesn't run on Sonnet or Haiku. The research rule in Matrix settings asks for one of them."))
          .child(row.off ? `${row.model} ⚠` : row.model))
        .child(div().flex_none().w(58).truncate().font_family(FONT.mono).text_size(9.5).text_color(stopping ? C.red : C.dim).child(stopping ? "Stopping" : row.tool ?? ""))
        .when(w >= 1650, (e) => e
          .child(div().flex_none().w(36).font_family(FONT.mono).text_size(9.5).text_color(C.dim).child(row.tokens ? tokens(row.tokens) : ""))
          .child(div().flex_none().w(26).font_family(FONT.mono).text_size(9.5).text_color(C.dim).child(row.calls !== undefined ? String(row.calls) : "")))
        .when(!row.dead && !stopping, (e) => e.child(div().id(`${row.stop.key}-b`).flex_none().px(4).h(16).flex().items_center().rounded(2)
          .border_1().border_color(armed ? C.red : C.line)
          .font_family(FONT.mono).text_size(8.5).text_color(armed ? C.red : C.dim)
          .tooltip(armed ? (row.stop.all ? "Click again to stop every background agent in this session" : "Click again to stop") : row.stop.label)
          .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
          .on_click((_ev, cx) => {
            if (this.arm.press(row.stop.key)) {
              row.stop.act(cx);
              this.stopping = { key: row.stop.key, until: Date.now() + 10_000 };
            }
            cx.notify();
          })
          .child(armed ? (row.stop.all ? "ALL?" : "SURE?") : "STOP")));
    }));
  }

  render(cx) {
    const r = this.reading();
    const w = this.size.width;
    const showAgents = w >= 1100;
    const agentsW = w >= 1650 ? 430 : w >= 1400 ? 380 : 330;
    const panel = v_flex().flex_1().min_w(0).h_full().justify_between().py(9).px(12).bg(C.glass).border_1().border_color(C.line).rounded(6)
      .child(this.statusRow(r, showAgents ? w - agentsW - 160 : w - 160))
      .child(this.factsRow(r, showAgents ? w - agentsW - 160 : w - 160))
      .child(this.lineRow(r))
      .child(this.tagsRow(r, showAgents ? w - agentsW - 160 : w - 160));
    return div().id("hud").relative().size_full().bg(C.black).overflow_hidden()
      .on_size_change((size, cx) => {
        this.size = size;
        this.rain.resize(size.width, size.height);
        // Smith's tile fills the bar's height inside its 10 px padding, so it
        // stands as tall as the panels beside it.
        const tile = Math.max(80, Math.round(size.height - 20));
        this.smith.resize(tile);
        this.sentinel.resize(tile);
        cx.notify();
      })
      .child(this.rain.element())
      .child(h_flex().absolute().top(0).left(0).size_full().p(10).gap(10)
        .child(this.tile(r))
        .child(panel)
        .when(showAgents, (el) => el.child(v_flex().w(agentsW).flex_none().h_full().py(8).px(10).bg(C.glass).border_1().border_color(C.line).rounded(6)
          .child(this.agentsPanel(r, w)))));
  }
}
