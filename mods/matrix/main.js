// The Matrix mod. Every block in the Matrix layout loads this one mod with a
// `view` prop (hud, recap, limits, ...), so all the panels share one store,
// one kit and one look. A view is a plain class with init, render and an
// optional close, run by the copy that shows it.
//
// Under `herdr-app check` there are no props, so the mod draws every view
// once, each in a box of a typical size: one check covers them all.

import { View, div } from "gpui-kit";
import { v_flex } from "gpui-base";
import { props, checking, closeOverlay } from "herdr";
import { C } from "./kit/theme.js";
import VIEWS from "./views/index.js";

class Missing {
  init(p) {
    this.name = p?.view ?? "?";
  }
  render() {
    return div().size_full().bg(C.black).p(16).text_size(12).text_color(C.dim)
      .child(`No view called "${this.name}" in the Matrix mod.`);
  }
}

const CHECK_SIZES = { hud: [1400, 148], header: [800, 30], rail: [420, 64], toast: [380, 80] };

export default class Matrix extends View {
  init(_props, cx) {
    const p = props() ?? {};
    if (checking() && p.view === undefined && p.overlay === undefined) {
      this.all = Object.entries(VIEWS).map(([name, Kind]) => {
        const v = new Kind();
        v.init?.({ view: name }, cx);
        return [name, v];
      });
      return;
    }
    // The layout's toast mod gets a notification's props and no view.
    const name = p.view ?? (p.title !== undefined && p.overlay ? "toast" : "settings");
    const Kind = VIEWS[name] ?? Missing;
    this.inner = new Kind();
    this.service = p.service === true;
    this.inner.init?.(p, cx);
    // A window opened for a look closes itself after `closeAfter` ms.
    if (p.overlay && p.closeAfter) cx.timer.after(p.closeAfter, () => closeOverlay(p.overlay));
  }

  render(cx) {
    // A service copy (a 1 px block in the layout) runs its view's background
    // work from the moment the layout loads, and draws nothing.
    if (this.service) return div().size_full();
    if (this.all) {
      return v_flex().gap(4).children(this.all.map(([name, v]) => {
        const [w, h] = CHECK_SIZES[name] ?? [420, 640];
        return div().id(`check-${name}`).relative().w(w).h(h).flex_none().overflow_hidden().child(v.render(cx));
      }));
    }
    return this.inner.render(cx);
  }

  async close(cx) {
    if (this.inner?.close) await this.inner.close(cx);
  }
}
