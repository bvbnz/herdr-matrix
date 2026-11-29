// Notifications in Matrix style: Herdr's own (an agent needs you, finished)
// and every notify() from a mod. A click runs the toast's action.

import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { run, closeOverlay } from "herdr";
import { C, FONT } from "../kit/theme.js";
import { presenting, shownTerminal } from "../kit/present.js";

const LEVEL = { info: C.green, success: C.green, warning: C.amber, error: C.red };

export default class Toast {
  init(p, cx) {
    this.p = p ?? {};
    // In presenter mode a toast about a terminal in another space never shows.
    const about = this.p.action?.args?.terminal ?? this.p.terminal ?? null;
    this.hidden = Boolean(presenting()) && !shownTerminal(about);
    if (this.hidden) {
      cx.timer.after(0, () => closeOverlay(this.p.overlay));
      return;
    }
    const ms = this.p.timeout ?? (this.p.level === "error" ? 9000 : 6000);
    if (ms > 0) cx.timer.after(ms, () => closeOverlay(this.p.overlay));
  }

  render() {
    if (this.hidden) return div();
    const p = this.p;
    const colour = LEVEL[p.level] ?? C.green;
    return h_flex().id("toast").w(360).gap(10).p(12).bg(C.black).border_1().border_color(colour).rounded(6)
      .cursor_pointer()
      .on_click(() => {
        closeOverlay(p.overlay);
        if (p.action?.name) run(p.action.name, p.action.args ?? {});
      })
      .child(div().w(3).h_full().min_h(30).rounded(2).bg(colour).flex_none())
      .child(v_flex().flex_1().min_w(0).gap(3)
        .child(div().font_family(FONT.mono).text_size(11).text_color(colour).child(String(p.title ?? "").toUpperCase()))
        .when(Boolean(p.body), (el) => el.child(div().text_size(12).text_color(C.white).child(p.body))))
      .child(div().id("toast-x").flex_none().text_size(12).text_color(C.dim).hover((s) => s.text_color(C.white))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { cx.stop_propagation(); closeOverlay(p.overlay); }).child("×"));
  }
}
