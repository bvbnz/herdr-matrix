// A pane's header: what runs in it, its branch and agent status, and for a
// Claude Code pane how full its context is (⛁ 16% (41k)) and what it cost.
// The buttons split, zoom and close this pane. Code rain falls behind it, as
// behind the spaces and agents headers, with each item on a dark backing.
//
// A tab with several panes shows a tile for each pane in every header. A
// zoomed tab shows one pane and hides the rest, so the tiles are how you see
// that the others are there, and how you go to one: a click on a tile focuses
// its pane, and Herdr moves the zoom with the focus.

import { div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { panes, run, props } from "herdr";
import { C, FONT, tone, statusColour } from "../kit/theme.js";
import { attach, detach, sessionFor } from "../kit/store.js";
import { tokens, family, dollars, cut, base } from "../kit/format.js";
import { programIcon, dot, icon, bar } from "../kit/ui.js";
import { Rain } from "../kit/rain.js";
import { logo, logoKind } from "../kit/dance.js";

const BTN = [
  ["split-right", "Split right", (pane) => run("pane.split", { pane, direction: "right" })],
  ["split-down", "Split down", (pane) => run("pane.split", { pane, direction: "down" })],
  ["zoom", "Zoom", (pane) => run("pane.zoom", { pane })],
  ["close", "Close", (pane) => run("pane.close", { pane })],
];

const STATUS_WORD = { blocked: "needs you", done: "your turn", working: "working", idle: "idle" };
const TILES = 6; // pane tiles shown at once

/** The panes to show tiles for: all of them, or the six around this pane. */
export function tileWindow(mates, at, most = TILES) {
  if (most <= 0) return { shown: [], before: 0, after: 0 };
  if (mates.length <= most) return { shown: mates, before: 0, after: 0 };
  const start = Math.max(0, Math.min(at - Math.floor(most / 2), mates.length - most));
  return { shown: mates.slice(start, start + most), before: start, after: mates.length - start - most };
}

export default class Header {
  init(_p, cx) {
    attach(this, cx);
    this.rain = new Rain({ id: `hdr-rain-${(props() ?? {}).pane ?? "pane"}` });
    this.rain.mount(cx);
  }

  close() {
    detach(this);
  }

  render() {
    const p = props() ?? {};
    const me = panes().find((x) => x.pane === p.pane);
    if (!me) return div().size_full().bg(C.black);
    const s = me.terminal ? sessionFor(me.terminal) : null;
    const ctx = s?.context;
    const title = s?.name || me.title || me.program?.name || "";
    const status = me.status;
    const glyph = (name) => (name === "split-right" ? "terminal" : name === "split-down" ? "terminal" : name === "zoom" ? "eye" : "close");
    const backing = (el) => el.bg(C.glass).rounded(3);
    // The other panes of this tab, and whether the tab shows only one of them.
    const mates = panes().filter((x) => x.tab === me.tab);
    const at = Math.max(0, mates.findIndex((x) => x.pane === me.pane));
    const zoomedPane = mates.find((x) => x.zoomed)?.pane ?? null;
    const stop = (_e, cx) => cx.stop_propagation();
    const tile = (x) => {
      const here = x.pane === me.pane;
      const session = x.terminal ? sessionFor(x.terminal) : null;
      const name = cut(session?.name || x.title || x.program?.name || "Pane", 40);
      const word = STATUS_WORD[x.status];
      const last = session?.lastWords ? ` Last words: ${cut(session.lastWords, 60)}` : "";
      const colour = here ? C.white : x.status ? statusColour(x.status) : C.mute;
      const kind = logoKind(x.program);
      return div().id(`hdr-pane-${x.pane}`).w(20).h(20).flex().flex_none().items_center().justify_center().rounded(3)
        .border_1().border_color(here ? C.edgeHi : x.status === "blocked" ? C.amber : C.line).bg(here ? C.selected : C.glass)
        .cursor_pointer().hover((st) => st.bg(C.veilHi))
        .tooltip(here ? `${name}: this pane.` : `${name}${word ? `: ${word}` : ""}.${last}`)
        .on_mouse_down("left", stop)
        .on_click(() => { if (!here) run("pane.focus", { pane: x.pane }); })
        .child(kind ? logo(kind, 12, colour) : icon("terminal", 11, colour));
    };
    // A narrow pane keeps its title: the tiles show from 560 px, and in a
    // narrower pane only a zoomed tab's count shows.
    const roomy = (this.w ?? 0) >= 560;
    const win = tileWindow(mates, at, roomy ? TILES : 0);
    const more = (n) => div().flex_none().px(2).font_family(FONT.mono).text_size(9.5).text_color(C.mute).child(`+${n}`);
    const tiles = mates.length > 1 && (roomy || zoomedPane)
      ? backing(h_flex().flex_none().h(24).px(2).gap(3).items_center())
        .when(win.before > 0, (el) => el.child(more(win.before)))
        .children(win.shown.map(tile))
        .when(win.after > 0, (el) => el.child(more(win.after)))
        .when(Boolean(zoomedPane), (el) => el.child(div().id("hdr-zoomed").flex_none().ml(2).h(18).px(5).flex().items_center().rounded(3)
          .border_1().border_color(C.amber).bg(C.amberWash).font_family(FONT.mono).text_size(9.5).text_color(C.amber)
          .cursor_pointer().hover((st) => st.bg(C.veilHi))
          .tooltip(`This tab is zoomed in on one of its ${mates.length} panes. To show all of them, click this count.`)
          .on_mouse_down("left", stop)
          .on_click(() => run("pane.zoom", { pane: zoomedPane }))
          .child(`${at + 1} OF ${mates.length}`)))
      : null;
    const row = h_flex().absolute().top(0).left(0).size_full().px(8).gap(6).items_center()
      .child(backing(h_flex().min_w(0).flex_shrink(1).h(20).px(5).gap(7).items_center()
        .child(programIcon(me.program, 14))
        .when(Boolean(status), (el) => el.child(dot(statusColour(status), status === "working" || status === "blocked", 6)))
        .child(div().min_w(40).flex_shrink(1).truncate().text_size(12).text_color(me.focused ? C.white : C.soft).child(cut(title, 80)))))
      .when(Boolean(me.branch) || Boolean(me.cwd), (el) => el.child(backing(div().flex_none().px(4).font_family(FONT.mono).text_size(10.5).text_color(C.mute)
        .child(me.branch || base(me.cwd)))))
      .when(Boolean(tiles), (el) => el.child(tiles))
      .child(div().flex_1())
      .when(Boolean(ctx?.tokens), (el) => el.child(backing(h_flex().id("hdr-ctx").h(20).px(5).gap(5).items_center().flex_none()
        .tooltip(`${tokens(ctx.tokens)} of ${tokens(ctx.window)} tokens in context${ctx.exact ? "" : " (estimate)"}. Auto-compaction starts near ${tokens(ctx.compactAt)}.`)
        .child(div().font_family(FONT.mono).text_size(10.5).text_color(tone(ctx.percent, 80, 90))
          .child(`⛁ ${Math.round(ctx.percent ?? 0)}% (${tokens(ctx.tokens)})`))
        .child(bar(ctx.percent, { w: 46, h: 4, mark: ctx.window ? (100 * ctx.compactAt) / ctx.window : undefined, colour: tone(ctx.percent, 80, 90) })))))
      .when(Boolean(s?.model) || Boolean(s?.cost), (el) => el.child(backing(h_flex().h(20).px(5).gap(8).items_center().flex_none()
        .when(Boolean(s?.model), (e) => e.child(div().font_family(FONT.mono).text_size(10).text_color(C.soft).child(family(s.model).toUpperCase())))
        .when(Boolean(s?.cost), (e) => e.child(div().id("hdr-cost").font_family(FONT.mono).text_size(10).text_color(C.mute)
          .tooltip("This session's spend at API prices, subagents included").child(dollars(s.cost)))))))
      .child(backing(h_flex().gap(2).px(2).flex_none().children(BTN.map(([name, hint, act]) => div().id(`hdr-${name}`).w(20).h(20).flex().items_center().justify_center().rounded(3)
        .cursor_pointer().hover((st) => st.bg(C.veil)).tooltip(name === "zoom" && zoomedPane ? "Show all panes" : hint)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click(() => act(p.pane))
        .child(name === "split-right" ? div().text_size(12).text_color(C.mute).child("◫")
          : name === "split-down" ? div().text_size(12).text_color(C.mute).child("⊟")
            : icon(glyph(name), 12, name === "zoom" && zoomedPane ? C.amber : C.mute))))));
    return div().id("hdr").relative().size_full().overflow_hidden().bg(C.black)
      .border_b_1().border_color(me.focused ? C.edge : C.rule)
      .on_size_change((size, cx) => {
        this.rain.resize(size.width, size.height);
        const was = (this.w ?? 0) >= 560;
        this.w = size.width;
        if (was !== size.width >= 560) cx.notify();
      })
      .child(this.rain.element())
      .child(row);
  }
}
