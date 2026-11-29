// The context panel: what fills an agent's context window, when Claude Code
// compacts it, and a button to compact it now. It shows the agent the HUD
// follows unless you pick another one.

import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { agents, hc, checking } from "herdr";
import { C, FONT, tone, statusColour } from "../kit/theme.js";
import { attach, detach, sessions, followed, refreshFeed, modDir } from "../kit/store.js";
import { tokens, moment, family, cut, plural, pct } from "../kit/format.js";
import { title, heading, muted, bar, tag, dot, spinner, button, link, empty, scroll, icon, glass, Arm } from "../kit/ui.js";
import { runPython, PYTHON_MISSING } from "../kit/platform.js";
import { sendText } from "../kit/send.js";

const RUN_GAP_MS = 10_000; // the breakdown runs at most this often for one session
const SWITCH_GAP_MS = 2000; // and this soon after you pick another session
const PICK_KEY = "matrix.context.pick";
const STALE_MS = 180_000; // how long Compact now waits to see the compaction

// What fills the window, in the order the panel lists it.
const CATS = [
  { key: "system", name: "System prompt and tools", colour: C.dim },
  { key: "summary", name: "Summary of earlier work", colour: "#3fc1c9" },
  { key: "prompts", name: "Your prompts", colour: C.mint },
  { key: "replies", name: "Claude's replies", colour: C.bright },
  { key: "thinking", name: "Thinking", colour: C.blue },
  { key: "calls", name: "Tool calls", colour: C.pale },
  { key: "results", name: "Tool results", colour: C.green, parts: "results" },
  { key: "extras", name: "Attachments and reminders", colour: C.violet, parts: "extras" },
];

/**
 * Turns the helper's character counts into tokens that add up to the
 * measured total. One ratio of characters to tokens fits everything; it is
 * solved from the total, because Claude's output tokens are known exactly and
 * the hidden thinking is the part of them the visible text doesn't explain.
 */
export function toTokens(res, total) {
  if (!res?.ok || !total) return null;
  const th = res.thinking ?? { shown: 0, outTokens: 0, visibleOut: 0 };
  const chars = res.total ?? 0;
  let ratio = total > th.outTokens ? (chars - th.visibleOut) / (total - th.outTokens) : 0;
  if (!(ratio >= 1.5 && ratio <= 8)) ratio = 3.5;
  const raw = {};
  for (const c of CATS) {
    raw[c.key] = c.key === "thinking"
      ? Math.max(th.shown / ratio, th.outTokens - th.visibleOut / ratio, 0)
      : (res.chars?.[c.key] ?? 0) / ratio;
  }
  const sum = Object.values(raw).reduce((a, b) => a + b, 0);
  if (sum <= 0) return null;
  const k = total / sum;
  const out = { cats: {}, parts: { results: [], extras: [] } };
  for (const c of CATS) out.cats[c.key] = raw[c.key] * k;
  for (const p of ["results", "extras"]) {
    out.parts[p] = Object.entries(res[p] ?? {}).map(([name, n]) => [name, (n / ratio) * k])
      .filter(([, n]) => n >= 500).sort((a, b) => b[1] - a[1]);
  }
  return out;
}

export default class Context {
  init(_p, cx) {
    this.w = 420;
    this.open = false; // the session list
    this.pick = null; // { address, sessionId } when you picked a session
    this.results = new Map(); // transcript -> { res, lastAt, at }
    this.busy = false;
    this.ranAt = 0;
    this.ranFor = null;
    this.shown = null;
    this.sent = null; // the last Compact now
    this.arm = new Arm();
    try {
      const saved = JSON.parse(localStorage.getItem(PICK_KEY) ?? "null");
      if (saved?.address && saved?.sessionId) this.pick = saved;
    } catch (_e) { /* no saved pick */ }
    attach(this, cx);
    if (checking()) return;
    cx.timer.every(2000, (cx) => this.tick(cx));
    cx.timer.after(300, (cx) => this.tick(cx));
  }

  close() {
    detach(this);
  }

  savePick() {
    try {
      localStorage.setItem(PICK_KEY, JSON.stringify(this.pick));
    } catch (_e) { /* the pick lasts until the panel closes */ }
  }

  tick(cx) {
    const now = Date.now();
    if (this.arm.key && now >= this.arm.until) {
      this.arm.key = null;
      cx.notify();
    }
    const s = this.shown;
    if (!s?.transcript || this.busy) return;
    const have = this.results.get(s.transcript);
    if (have && have.lastAt === s.lastAt) return;
    const gap = !have ? 0 : this.ranFor === s.transcript ? RUN_GAP_MS : SWITCH_GAP_MS;
    if (now - this.ranAt < gap) return;
    this.runBreakdown(s.transcript, s.lastAt, cx);
  }

  runBreakdown(transcript, lastAt, cx) {
    this.busy = true;
    this.ranAt = Date.now();
    this.ranFor = transcript;
    cx.spawn(async (cx) => {
      let res;
      try {
        const r = await runPython(`${modDir()}/helpers/context-breakdown.py`, [transcript], { timeout: 20_000 });
        res = r.stderr === PYTHON_MISSING ? { ok: false, error: PYTHON_MISSING }
          : JSON.parse(r.stdout || "null") ?? { ok: false, error: (r.stderr || "The breakdown stopped without output.").trim().split("\n").pop() };
      } catch (e) {
        res = { ok: false, error: String(e?.message ?? e) };
      }
      this.results.set(transcript, { res, lastAt, at: Date.now() });
      if (this.results.size > 12) this.results.delete(this.results.keys().next().value);
      this.busy = false;
      cx.notify();
    });
  }

  /** The session to show, and why: picked, followed, or the latest. */
  current(list) {
    if (this.pick) {
      const s = list.find((x) => x.address === this.pick.address && x.sessionId === this.pick.sessionId);
      if (s) return { s, how: "picked" };
      // Before the first feed the list is empty: keep the pick until the feed says the session ended.
      if (list.length) {
        this.pick = null;
        this.savePick();
      }
    }
    const f = followed();
    const s = f ? list.find((x) => x.address === f.address) : null;
    if (s) return { s, how: "followed" };
    const latest = list.slice().sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0))[0];
    return latest ? { s: latest, how: "latest" } : null;
  }

  // ---------------------------------------------------------------------------
  // Drawing
  // ---------------------------------------------------------------------------

  picker(list, got, statusOf) {
    const s = got.s;
    const how = got.how === "picked" ? "Picked by you" : got.how === "followed" ? "Following the agent in view" : "The latest session";
    const row = h_flex().id("ctx-picker").gap(8).items_center().px(10).py(8).rounded(6).cursor_pointer()
      .bg(this.open ? C.selected : C.glass).border_1().border_color(this.open ? C.green : C.line)
      .hover((st) => st.bg(C.hover))
      .tooltip(list.length > 1 ? "Pick the agent to show" : "The only Claude Code session")
      .on_click((_e, cx) => { this.open = !this.open; cx.notify(); })
      .child(dot(statusColour(statusOf(s.address)), statusOf(s.address) === "working"))
      .child(v_flex().flex_1().min_w(0).gap(1)
        .child(div().truncate().text_size(12.5).text_color(C.white).child(s.name || "Unnamed session"))
        .child(div().truncate().text_size(10.5).text_color(C.dim).child(`${how} · ${family(s.model) || "Claude"} · ${s.address}`)))
      .child(icon(this.open ? "down" : "chevron", 12, C.pale));
    const out = v_flex().gap(4).child(row);
    if (!this.open) return out;
    const sorted = list.slice().sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0));
    const rows = sorted.map((x) => {
      const on = x.address === s.address;
      return h_flex().id(`ctx-pick-${x.address}`).gap(8).items_center().px(10).h(30).rounded(4).cursor_pointer()
        .bg(on ? C.selected : C.clear).hover((st) => st.bg(C.hover))
        .on_click((_e, cx) => {
          this.pick = { address: x.address, sessionId: x.sessionId };
          this.savePick();
          this.open = false;
          cx.notify();
        })
        .child(dot(statusColour(statusOf(x.address)), false, 6))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(on ? C.green : C.white).child(x.name || "Unnamed session"))
        .child(div().flex_none().font_family(FONT.mono).text_size(10).text_color(C.pale).child(family(x.model)))
        .child(div().flex_none().w(36).text_right().font_family(FONT.mono).text_size(10).text_color(tone(x.context?.percent)).child(pct(x.context?.percent)));
    });
    let box = glass().p(4).gap(1).children(rows);
    if (this.pick) {
      box = box.child(h_flex().px(10).pt(4).pb(4).child(link("ctx-follow", "Follow the agent in view", (_e, cx) => {
        this.pick = null;
        this.savePick();
        this.open = false;
        cx.notify();
      })));
    }
    return out.child(box);
  }

  windowCard(s, inner) {
    const ctx = s.context ?? {};
    const T = ctx.tokens;
    const markPct = ctx.window ? (100 * ctx.compactAt) / ctx.window : undefined;
    const nearness = T && ctx.compactAt ? (100 * T) / ctx.compactAt : undefined;
    const colour = tone(nearness);
    const card = glass("ctx-window").p(12).gap(8);
    if (!T) {
      return card
        .child(h_flex().items_baseline().gap(6)
          .child(div().font_family(FONT.mono).text_size(26).text_color(C.dim).child("--"))
          .child(div().text_size(12).text_color(C.pale).child(`of ${tokens(ctx.window)} tokens`)))
        .child(bar(0, { w: inner, h: 12, mark: markPct }))
        .child(muted(ctx.compactions ? "The size shows after the agent's next reply." : "The size shows after Claude's first reply.", 11.5));
    }
    const exactHint = ctx.exact
      ? "Claude Code's status line reports the window size and the token count."
      : "Claude Code's status line doesn't report to the Matrix mod. The window size comes from the model and the largest context this session has held.";
    return card
      .child(h_flex().items_end().justify_between()
        .child(h_flex().items_baseline().gap(6)
          .child(div().font_family(FONT.mono).text_size(26).text_color(C.white).child(tokens(T)))
          .child(div().text_size(12).text_color(C.pale).child(`of ${tokens(ctx.window)} tokens`)))
        .child(div().font_family(FONT.mono).text_size(18).text_color(colour).child(pct(ctx.percent))))
      .child(bar(ctx.percent, { w: inner, h: 12, mark: markPct, colour }))
      .child(h_flex().gap(6).items_center()
        .child(div().w(2).h(10).rounded(1).bg(C.mint))
        .child(muted(`Auto-compaction starts at about ${tokens(ctx.compactAt)} tokens.`, 11.5)))
      .child(h_flex().gap(6).items_center().flex_wrap()
        .child(h_flex().id("ctx-exact").child(tag(ctx.exact ? "Exact" : "Estimated window", ctx.exact ? C.green : C.pale)).tooltip(exactHint))
        .child(tag(!ctx.compactions ? "Not compacted yet" : ctx.compactions === 1 ? "Compacted once" : `Compacted ${ctx.compactions} times`, C.pale)));
  }

  forecast(s, res) {
    const ctx = s.context ?? {};
    const T = ctx.tokens;
    const box = v_flex().gap(4);
    if (!T) return null;
    if (T >= ctx.compactAt) {
      return box.child(div().text_size(12.5).text_color(C.amber).child("The context is past the auto-compaction mark."))
        .child(muted("Claude Code compacts it before its next request.", 11.5));
    }
    const since = res?.ok ? res.since : null;
    if (!since && ctx.compactions) {
      return box.child(muted(res && !res.ok ? "The forecast needs the transcript, and it couldn't be read." : "Working out the forecast.", 11.5));
    }
    const base = since?.firstTokens ?? 0;
    const turns = since ? since.prompts : s.turn?.count ?? 0;
    const calls = since ? since.calls : s.calls?.total ?? 0;
    const growth = Math.max(0, T - base);
    let per;
    let unit;
    if (turns >= 4 && growth > 0) {
      per = growth / turns;
      unit = "turn";
    } else if (calls > 0 && growth > 0) {
      per = growth / calls;
      unit = "tool call";
    } else {
      return box.child(muted("To forecast, the agent needs a few more turns or tool calls.", 11.5));
    }
    const toCompact = Math.max(0, Math.floor((ctx.compactAt - T) / per));
    const toFull = Math.max(0, Math.floor((ctx.window - T) / per));
    const where = since?.boundary ? "Since the last compaction" : res?.partial ? "In the part of the transcript read" : "Since the session started";
    const urgent = toCompact <= 2 ? C.red : toCompact <= 5 ? C.amber : C.green;
    return box
      .child(h_flex().gap(8).items_baseline()
        .child(div().w(52).flex_none().text_right().font_family(FONT.mono).text_size(18).text_color(urgent).child(String(toCompact)))
        .child(div().flex_1().text_size(12.5).text_color(C.white).child(`${toCompact === 1 ? unit : `${unit}s`} until auto-compaction`)))
      .child(h_flex().gap(8).items_baseline()
        .child(div().w(52).flex_none().text_right().font_family(FONT.mono).text_size(18).text_color(C.pale).child(String(toFull)))
        .child(div().flex_1().text_size(12.5).text_color(C.white).child(`${toFull === 1 ? unit : `${unit}s`} until the window is full`)))
      .child(div().pt(4).text_size(11).text_color(C.dim).child(`${where}: ${plural(turns, "turn")} and ${plural(calls, "tool call")}.`))
      .child(div().text_size(11).text_color(C.dim).child(`Each ${unit} adds about ${tokens(per)} tokens.`));
  }

  compactCard(s, statusOf) {
    const status = statusOf(s.address);
    const key = `compact-${s.address}`;
    const armed = this.arm.armed(key);
    const sent = this.sent && this.sent.address === s.address && this.sent.sessionId === s.sessionId ? this.sent : null;
    const compacted = sent && (s.context?.compactions ?? 0) > sent.compactions;
    let why = "";
    if (status === "working") why = "The agent is working. To compact, wait until it finishes its turn.";
    else if (status === "blocked") why = "The agent is waiting for you. Answer it first, then compact.";
    else if (!status) why = "Herdr doesn't see an agent in this terminal.";
    // A compaction that hasn't shown up after three minutes stops the wait.
    const stale = Boolean(sent && !compacted && sent.state === "sent" && Date.now() - sent.at > STALE_MS);
    const busy = Boolean(sent && !compacted && !stale && (sent.state === "sending" || sent.state === "sent"));
    if (busy) why = "";
    const card = glass("ctx-compact").p(12).gap(8)
      .child(h_flex().gap(10).items_center()
        .child(button("ctx-compact-btn", armed ? "Click again" : "Compact now", (_e, cx) => {
          if (this.arm.press(key)) this.compact(s, cx);
          cx.notify();
        }, { kind: armed ? "primary" : "plain", disabled: Boolean(why) || busy, title: "Sends /compact to the agent. Claude Code replaces the conversation with a summary." }))
        .child(div().flex_1().min_w(0).text_size(11.5).text_color(why ? C.amber : C.pale)
          .child(why || (busy ? "Waiting for Claude Code to compact." : armed ? "The second click sends /compact." : "Two clicks send /compact to the agent."))));
    if (!sent) return card;
    const lines = [];
    const at = moment(sent.at, true);
    if (sent.state === "failed") {
      lines.push(div().text_size(11.5).text_color(C.red).child(`/compact didn't reach the agent: ${cut(sent.error || "no reason given", 120)}`));
    } else if (stale) {
      lines.push(div().text_size(11.5).text_color(C.amber).child(`Sent /compact at ${at}, and no compaction has shown up since. Check the agent's terminal.`));
    } else if (!compacted) {
      lines.push(h_flex().gap(6).items_center().child(spinner())
        .child(div().text_size(11.5).text_color(C.pale).child(sent.state === "sending" ? "Sending /compact." : `Sent /compact at ${at}. Claude Code is compacting.`)));
      lines.push(muted(`Before: ${tokens(sent.before)} tokens.`, 11.5));
    } else {
      const before = s.context?.preCompact ?? sent.before;
      const after = s.context?.tokens;
      lines.push(div().text_size(11.5).text_color(C.green).child("Claude Code compacted the context."));
      lines.push(muted(`Before: ${tokens(before)} tokens. After: ${after ? `${tokens(after)} tokens.` : "shows after the agent's next reply."}`, 11.5));
    }
    return card.children(lines);
  }

  compact(s, cx) {
    const sent = { address: s.address, sessionId: s.sessionId, before: s.context?.tokens, compactions: s.context?.compactions ?? 0, at: Date.now(), state: "sending", error: "" };
    this.sent = sent;
    cx.spawn(async (cx) => {
      try {
        const r = await sendText(s.address, "/compact");
        sent.state = r.code === 0 ? "sent" : "failed";
        if (r.code !== 0) sent.error = (r.stderr || r.stdout || "").trim().split("\n").pop();
      } catch (e) {
        sent.state = "failed";
        sent.error = String(e?.message ?? e);
      }
      refreshFeed();
      cx.notify();
    });
  }

  breakdownCard(s, entry, inner) {
    const T = s.context?.tokens;
    const card = glass("ctx-breakdown").p(12).gap(6);
    if (!T) return card.child(muted("The breakdown shows after the agent's next reply.", 11.5));
    if (!entry) return card.child(h_flex().gap(6).items_center().child(spinner()).child(muted("Reading the transcript.", 11.5)));
    const res = entry.res;
    if (res?.error === PYTHON_MISSING) return card.child(div().text_size(11.5).text_color(C.amber).child(PYTHON_MISSING));
    if (!res?.ok) return card.child(div().text_size(11.5).text_color(C.amber).child(`The transcript couldn't be read: ${cut(res?.error || "no reason given", 140)}`));
    const b = toTokens(res, T);
    if (!b) return card.child(muted("The transcript has nothing to count yet.", 11.5));
    // One stacked bar over the whole window, then a row for each part.
    const shown = CATS.filter((c) => b.cats[c.key] >= 500);
    const win = Math.max(s.context.window ?? T, T);
    const free = win - T;
    const scale = inner / win;
    const segs = shown.map((c) => div().flex_none().h(14).w(Math.max(2, b.cats[c.key] * scale)).bg(c.colour));
    const markAt = s.context.compactAt ? Math.min(inner - 2, (inner * s.context.compactAt) / win) : null;
    const stacked = div().relative().w(inner).h(14)
      .child(h_flex().w(inner).h(14).rounded(3).overflow_hidden().bg(C.track).children(segs))
      .when(markAt !== null, (e) => e.child(div().absolute().top(-3).left(markAt).w(1.6).h(20).rounded(1).bg(C.mint)));
    const row = (swatch, name, n, sub) => h_flex().gap(8).items_center().h(sub ? 17 : 20).when(sub, (e) => e.pl(17))
      .when(Boolean(swatch), (e) => e.child(swatch))
      .child(div().flex_1().min_w(0).truncate().text_size(sub ? 11 : 12).text_color(sub ? C.pale : C.white).child(name))
      .child(div().flex_none().w(52).text_right().font_family(FONT.mono).text_size(sub ? 10.5 : 11).text_color(sub ? C.pale : C.white).child(tokens(n)))
      .child(div().flex_none().w(36).text_right().font_family(FONT.mono).text_size(sub ? 10.5 : 11).text_color(C.dim).child(pct((100 * n) / win)));
    const rows = [];
    for (const c of shown) {
      rows.push(row(div().flex_none().w(9).h(9).rounded(2).bg(c.colour), c.name, b.cats[c.key], false));
      for (const [name, m] of c.parts ? b.parts[c.parts] : []) rows.push(row(null, name, m, true));
    }
    rows.push(row(div().flex_none().w(9).h(9).rounded(2).bg(C.track).border_1().border_color(C.edge), "Free space", free, false));
    const notes = [];
    notes.push(res.since?.boundary ? "Counted from the transcript since the last compaction, then scaled to the measured total." : "Counted from the transcript, then scaled to the measured total.");
    if (res.partial) notes.push("The transcript is long, so only its last 24 MB is counted.");
    if (!res.systemFound) notes.push("This version of Claude Code doesn't record its system prompt, so that row is missing.");
    return card
      .child(stacked)
      .child(v_flex().pt(4).children(rows))
      .children(notes.map((n) => div().pt(2).text_size(10.5).text_color(C.dim).child(n)));
  }

  render() {
    const list = sessions();
    const got = this.current(list);
    this.shown = got?.s ?? null;
    const all = agents();
    const statusOf = (address) => all.find((a) => a.address === address)?.status ?? null;
    const inner = Math.max(200, this.w - 24 - 24);
    const root = v_flex().id("ctx").size_full().bg(C.black)
      .on_size_change((size, cx) => {
        if (Math.abs(size.width - this.w) >= 1) {
          this.w = size.width;
          cx.notify();
        }
      })
      .child(title("Context window"));
    if (!got) {
      return root.child(empty("No Claude Code session to show.", "When Claude Code runs in a terminal, its context shows here."));
    }
    const s = got.s;
    const entry = s.transcript ? this.results.get(s.transcript) : null;
    const fc = this.forecast(s, entry?.res);
    return root.child(scroll("ctx-scroll").px(12).pb(16)
      .child(div().pt(12).child(this.picker(list, got, statusOf)))
      .child(heading("Window"))
      .child(this.windowCard(s, inner))
      .when(Boolean(fc), (el) => el.child(heading("Forecast")).child(glass("ctx-forecast").p(12).child(fc)))
      .child(heading("Compact now"))
      .child(this.compactCard(s, statusOf))
      .child(heading("What fills the window", tag("Estimate", C.pale)))
      .child(this.breakdownCard(s, entry, inner)));
  }
}
