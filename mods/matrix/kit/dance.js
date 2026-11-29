// The Claude and Codex logos in Matrix green, dancing while their agent works.
//
// Each logo is a few vector poses in icons/agent-<kind>-<n>.svg, drawn in
// currentColor. A small nested view steps through them on the shared clock,
// one pose every 167 ms, so a dance costs one tiny redraw on a frame the rain
// already redraws on. Idle, in the Saver or Still power mode, or with another
// app in front, the logo rests on its first pose.
//
// Use: `const d = new Dance(kind)`, then `d.mount(cx)` from init, an event
// handler or a timer (never from render), `d.set({ active, colour, size })`
// when the agent changes, `d.element()` in render, and `d.stop()` when the
// agent goes away.

import { View, svg } from "gpui-kit";
import { onTick } from "./clock.js";
import { power } from "./power.js";
import { C } from "./theme.js";

const ICONS = "mods/matrix/icons";
const STEP_TICKS = 1; // steps come every fourth frame of the clock (167 ms), with the rain

// The poses each logo steps through while it works.
const ROUTINE = {
  claude: ["0", "1", "0", "2", "0", "1", "3", "2"],
  codex: ["0", "1", "0", "2"],
};

/** The kind of logo for a Herdr program, or null for any other program. */
export function logoKind(program) {
  const key = program?.key ?? "";
  return key === "claude" || key === "codex" ? key : null;
}

/** A still logo in one colour: pose 0 of the dance. */
export function logo(kind, size = 14, colour = C.green) {
  return svg(`${ICONS}/agent-${kind}-0.svg`).w(size).h(size).flex_none().text_color(colour);
}

class Dancer extends View {
  init(props, cx) {
    this.p = props ?? {};
    this.i = 0;
    this.n = 0;
    onTick(cx, (_cx, moving) => this.advance(moving), { every: 4 });
  }

  update(props) {
    this.p = { ...this.p, ...props };
  }

  advance(moving) {
    if (this.p.stopped) return "stop";
    // In Saver mode the logos hold still, like an idle agent's.
    if (!this.p.active || !moving || power() === "saver") {
      if (this.i === 0) return false;
      this.i = 0;
      return true;
    }
    this.n += 1;
    if (this.n % STEP_TICKS) return false;
    const steps = ROUTINE[this.p.kind] ?? ["0"];
    this.i = (this.i + 1) % steps.length;
    return true;
  }

  render() {
    const steps = ROUTINE[this.p.kind] ?? ["0"];
    const size = this.p.size ?? 18;
    return svg(`${ICONS}/agent-${this.p.kind}-${steps[this.i] ?? "0"}.svg`).w(size).h(size).flex_none().text_color(this.p.colour ?? C.green);
  }
}

/** One dancing logo, kept on the view that shows it. */
export class Dance {
  constructor(kind) {
    this.kind = kind;
    this.entity = null;
    this.p = { kind, active: false, colour: C.green, size: 18 };
  }

  mount(cx) {
    if (!this.entity) this.entity = cx.new(Dancer, this.p);
  }

  set(props) {
    const next = { ...this.p, ...props };
    if (next.active === this.p.active && next.colour === this.p.colour && next.size === this.p.size) return;
    this.p = next;
    this.entity?.set_props(props);
  }

  /** Ends the dancer's clock loop. Call it when its agent goes away. */
  stop() {
    this.p = { ...this.p, stopped: true };
    this.entity?.set_props({ stopped: true });
  }

  /** The dancer, or the still logo before it is mounted. */
  element() {
    return this.entity ?? logo(this.kind, this.p.size, this.p.colour);
  }
}
