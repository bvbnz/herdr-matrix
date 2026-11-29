// The parts every Matrix view is built from: glass panels, labels, meters,
// tags, buttons and small charts. Views compose these instead of styling
// their own, so the window stays one system.

import { div, image, svg } from "gpui-kit";
import { h_flex, v_flex, Input } from "gpui-base";
import { C, FONT, tone } from "./theme.js";
import { logo, logoKind } from "./dance.js";

const MEDIA = "mods/matrix/media";
const ICONS = "mods/matrix/icons";

/** A frosted-glass panel: near-black, a white glass edge, rounded corners. */
export function glass(id) {
  const el = v_flex().bg(C.glass).border_1().border_color(C.line).rounded(6);
  return id ? el.id(id) : el;
}

/** A small mono label in grey capitals, as the HUD writes its names. */
export function label(text, colour = C.dim) {
  return div().font_family(FONT.mono).text_size(10).text_color(colour).child(String(text).toUpperCase());
}

/** A panel's title row: the title, and optional controls on the right. */
export function title(text, right) {
  const row = h_flex().h(30).flex_none().px(12).items_center().justify_between().border_b_1().border_color(C.line)
    .child(div().font_family(FONT.mono).text_size(11).font_semibold().text_color(C.green).child(String(text).toUpperCase()));
  return right ? row.child(right) : row;
}

/** A section heading inside a panel, in white: only the panel title is green. */
export function heading(text, right) {
  const row = h_flex().pt(12).pb(6).items_center().justify_between()
    .child(label(text, C.white));
  return right ? row.child(right) : row;
}

/** Plain body text. */
export function text(value, colour = C.white, size = 12.5) {
  return div().text_size(size).text_color(colour).child(String(value ?? ""));
}

/** Secondary text, in light grey. */
export function muted(value, size = 12) {
  return div().text_size(size).text_color(C.pale).child(String(value ?? ""));
}

/** A figure in mono. */
export function figure(value, colour = C.white, size = 12) {
  return div().font_family(FONT.mono).text_size(size).text_color(colour).child(String(value ?? ""));
}

/**
 * A bar for a share used. `mark` draws a thin line at a share (where
 * auto-compaction starts); `tick` draws where an even pace would be.
 */
export function bar(percent, { w = 120, h = 6, colour, mark, tick } = {}) {
  const has = percent !== undefined && percent !== null && !Number.isNaN(percent);
  const share = has ? Math.min(100, Math.max(0, percent)) / 100 : 0;
  const fill = colour ?? tone(percent);
  const el = div().relative().w(w).h(h).rounded(h / 2).bg(C.track).flex_none();
  const kids = [];
  if (share > 0) kids.push(div().absolute().left(0).top(0).h(h).w(Math.max(h, w * share)).rounded(h / 2).bg(fill));
  if (tick !== undefined && tick !== null) {
    kids.push(div().absolute().top(-2).h(h + 4).w(1.5).left(Math.max(0, Math.min(w - 1.5, (w * tick) / 100))).bg(C.white).opacity(0.55));
  }
  if (mark !== undefined && mark !== null) {
    kids.push(div().absolute().top(-3).h(h + 6).w(1.6).left(Math.max(0, Math.min(w - 1.6, (w * mark) / 100))).rounded(1).bg(C.mint).opacity(0.9));
  }
  return el.children(kids);
}

/**
 * A meter: its name and figure on one line, the bar under them. `about`
 * marks an estimate with ~.
 */
export function meter({ id, name, percent, mark, tick, w = 150, about = false, detail, colour }) {
  const has = percent !== undefined && percent !== null && !Number.isNaN(percent);
  const fig = has ? `${about ? "~" : ""}${Math.round(percent)}%` : "--";
  const el = v_flex().gap(4).w(w).flex_none()
    .child(h_flex().items_center().justify_between()
      .child(label(name, C.pale))
      .child(div().font_family(FONT.mono).text_size(11).text_color(has ? (colour ?? tone(percent)) : C.dim).child(fig)))
    .child(bar(percent, { w, h: 6, mark, tick, colour }))
    .when(Boolean(detail), (e) => e.child(div().text_size(10.5).text_color(C.dim).truncate().child(detail)));
  return id ? el.id(id) : el;
}

/** A small tag: a word in a coloured outline. */
export function tag(value, colour = C.green, filled = false) {
  return div().flex_none().px(6).h(18).flex().items_center().rounded(3).border_1().border_color(colour)
    .bg(filled ? colour : "#00000000")
    .font_family(FONT.mono).text_size(9.5).text_color(filled ? C.black : colour)
    .child(String(value).toUpperCase());
}

/**
 * A status dot; `pulse` makes it blink natively on a slow shared clock.
 * (A smooth `loop` would wake the whole view 30 times a second.)
 */
export function dot(colour, pulse = false, size = 7) {
  if (pulse) {
    return div().flex_none().w(size + 2).h(size + 2).flex().items_center().justify_center()
      .text_size(size + 3).line_height(size + 2).text_color(colour).frames(["●", "◌"], 700);
  }
  return div().flex_none().w(size).h(size).rounded(size).bg(colour);
}

/** A spinner that turns natively, slowly, so the view wakes only a few times a second. */
export function spinner(colour = C.green) {
  return div().flex_none().w(12).text_size(12).text_color(colour).frames(["⠋", "⠙", "⠸", "⠴", "⠦", "⠇"], 250);
}

/**
 * A button in white glass. `kind`: "primary" (a lighter glass fill), "danger"
 * (red outline), or plain (outline only). The click gets (event, cx).
 */
export function button(id, value, onClick, { kind = "plain", small = false, disabled = false, title: hint } = {}) {
  const danger = kind === "danger";
  const primary = kind === "primary";
  const border = disabled ? C.faint : danger ? C.red : primary ? "#ffffff66" : C.edge;
  const el = h_flex().id(id).flex_none().h(small ? 22 : 28).px(small ? 8 : 12).items_center().justify_center().rounded(4)
    .border_1().border_color(border)
    .bg(primary && !disabled ? "#ffffff1f" : "#00000000")
    .font_family(FONT.mono).text_size(small ? 10 : 11)
    .text_color(disabled ? C.faint : danger ? C.red : C.white)
    .when(primary, (e) => e.font_semibold())
    .child(String(value).toUpperCase());
  if (disabled) return el;
  const live = el.cursor_pointer()
    .hover((st) => st.bg(danger ? "#ff4d3d1f" : primary ? "#ffffff33" : C.hover).border_color(danger ? C.red : "#ffffff80"))
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click((e, cx) => onClick(e, cx));
  return hint ? live.tooltip(hint) : live;
}

/** A text link: white and underlined, green under the pointer. */
export function link(id, value, onClick, colour = C.white) {
  return div().id(id).flex_none().text_size(11.5).text_color(colour).underline().cursor_pointer()
    .hover((s) => s.text_color(C.green))
    .on_click((e, cx) => onClick(e, cx)).child(value);
}

/** A key and a value on one line. */
export function kv(key, value, colour = C.white) {
  return h_flex().gap(8).items_center().justify_between().min_w(0)
    .child(div().flex_none().text_size(11.5).text_color(C.pale).child(key))
    .child(div().min_w(0).truncate().font_family(FONT.mono).text_size(11.5).text_color(colour).child(String(value ?? "--")));
}

/** What a panel says when it has nothing to show. */
export function empty(value, hint) {
  return v_flex().p(16).gap(6).items_center().justify_center()
    .child(div().text_size(12).text_color(C.pale).child(value))
    .when(Boolean(hint), (el) => el.child(div().text_size(11).text_color(C.dim).child(hint)));
}

/** A row of bars: a small chart of counts, newest on the right. */
export function sparkline(values, { w = 84, h = 22, colour = C.green } = {}) {
  const list = values.length ? values : [0];
  const max = Math.max(1, ...list);
  const bw = Math.max(1, (w - (list.length - 1)) / list.length);
  return h_flex().w(w).h(h).items_end().gap(1).flex_none()
    .children(list.map((v) => div().w(bw).h(Math.max(1, Math.round((v / max) * h))).bg(v > 0 ? colour : C.track)));
}

/** A scrolling column. Give it a definite height through its parent. */
export function scroll(id) {
  return v_flex().id(id).flex_1().min_h(0).overflow_y_scrollbar();
}

/** The numbered sentinel icon that marks an agent. */
export function sentinelIcon(n, colour = C.green, size = 22) {
  return div().relative().flex_none().w(size).h(size)
    .child(image(`${MEDIA}/sentinel-icon.png`).w(size).h(size).rounded(3))
    .when(n !== undefined && n !== null, (el) => el.child(
      div().absolute().right(-3).bottom(-3).min_w(12).h(12).px(2).rounded(6).bg(C.black).border_1().border_color(colour)
        .flex().items_center().justify_center()
        .font_family(FONT.mono).text_size(8).text_color(colour).child(String(n))));
}

/** A program's icon, as Herdr's program table gives it. Claude and Codex show their logos in Matrix green. */
export function programIcon(program, size = 14, colour = C.green) {
  const kind = logoKind(program);
  if (kind) return logo(kind, size, C.green);
  if (!program?.icon) return div().w(size).h(size).flex_none();
  return program.tint
    ? svg(program.icon).w(size).h(size).flex_none().text_color(colour)
    : image(program.icon).w(size).h(size).flex_none();
}

/** One of the mod's own one-colour icons, tinted. */
export function icon(name, size = 14, colour = C.pale) {
  return svg(`${ICONS}/${name}.svg`).w(size).h(size).flex_none().text_color(colour);
}

/** A text field over an InputState. */
export function field(state, { focused = false, w, h = 30, mono = false } = {}) {
  const el = Input.new(state).h(h).px(8).rounded(4).border_1().border_color(focused ? C.green : C.edge)
    .bg(C.black).text_size(12).text_color(C.white);
  const sized = w ? el.w(w) : el.w_full();
  return mono ? sized.font_family(FONT.mono) : sized;
}

/**
 * Two clicks to act: the first arms the control, the second within four
 * seconds acts. Keep one Arm on the view.
 */
export class Arm {
  constructor() {
    this.key = null;
    this.until = 0;
  }
  armed(key) {
    return this.key === key && Date.now() < this.until;
  }
  /** Returns true when this click should act. */
  press(key) {
    if (this.armed(key)) {
      this.key = null;
      return true;
    }
    this.key = key;
    this.until = Date.now() + 4000;
    return false;
  }
}

/** A horizontal rule. */
export function rule() {
  return div().h(1).w_full().flex_none().bg(C.line);
}
