// The console's tab rail: one icon for each panel in the stack beside the
// terminals, over a strip of rain. Click one to show that panel.

import { div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { run, layout, agents } from "herdr";
import { C } from "../kit/theme.js";
import { Rain } from "../kit/rain.js";
import { icon } from "../kit/ui.js";
import { attach, detach, limits } from "../kit/store.js";
import { findNode } from "../kit/tree.js";

export const PANELS = [
  ["limits", "Usage and limits", "limits"],
  ["context", "Context window", "context"],
  ["map", "Task map", "map"],
  ["plan", "Plan and to-dos", "plan"],
  ["review", "Code review", "review"],
  ["git", "Git, pull requests and issues", "git"],
  ["editor", "Files and editor", "editor"],
  ["worktrees", "Worktrees and branches", "worktrees"],
  ["ci", "CI and background work", "ci"],
  ["automations", "Scheduled agents", "automations"],
  ["revive", "Revive sessions", "revive"],
  ["remote", "Machines, phone, profiles, skills and mods", "remote"],
  ["files", "Files (Herdr)", "files"],
  ["changes", "Changes (Herdr)", "changes"],
];

export default class RailView {
  init(_p, cx) {
    this.rain = new Rain({ id: "rail-rain" });
    this.rain.mount(cx);
    attach(this, cx);
  }

  close() {
    detach(this);
  }

  render() {
    const active = findNode(layout(), "panel-body")?.active ?? "limits";
    const hot = new Set();
    if (limits().some((l) => l.percent >= 85)) hot.add("limits");
    if (agents().some((a) => a.status === "blocked")) hot.add("plan");
    const tab = ([id, hint, glyph]) => {
      const on = id === active;
      return div().id(`rail-${id}`).relative().w(25).h(24).flex().items_center().justify_center().rounded(4)
        .bg(on ? C.selected : C.glass).border_1().border_color(on ? C.edgeHi : C.line)
        .cursor_pointer().hover((s) => s.bg(C.hover)).tooltip(hint)
        .on_click(() => run("layout.select", { stack: "panel-body", child: id }))
        .child(icon(glyph, 13, on ? C.green : C.pale))
        .when(hot.has(id), (el) => el.child(div().absolute().top(2).right(2).w(5).h(5).rounded(3).bg(C.amber)));
    };
    return div().id("rail").relative().size_full().bg(C.black).overflow_hidden().border_b_1().border_color(C.line)
      .on_size_change((size) => { this.rain.resize(size.width, size.height); })
      .child(this.rain.element())
      .child(h_flex().absolute().top(0).left(0).size_full().px(8).gap(3).items_center()
        .children(PANELS.map(tab))
        .child(div().flex_1())
        .child(div().id("rail-hide").px(4).text_size(10.5).text_color(C.dim).cursor_pointer().hover((s) => s.text_color(C.white))
          .tooltip("Hide the console. The Console button in the tab bar shows it again.")
          .on_click(() => run("layout.hide", { id: "panel" })).child("Hide")));
  }
}
