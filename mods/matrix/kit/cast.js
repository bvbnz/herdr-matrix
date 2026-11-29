// Agent Smith and the sentinels: who is in a tile, and what he does.
//
// Smith plays at 24 frames a second from twelve clips lined up to one
// framing (kit/smith-reel.js). kit/smith.js decides each frame; this file
// draws it. He changes clips only where his pose matches and blends every
// change, holds a gesture for as long as its reason lasts, and answers the
// pointer: rest it on him and he leans in to the glass, click him and he
// lowers his glasses.
//
// A sentinel plays one of its clips, 61 frames at 12 a second, laid out as an
// 8 x 8 sprite sheet in sheets/.
//
// A small nested view shows each frame on the shared clock, so only that
// view redraws. (An animated image would make Herdr repaint the whole window
// on every display refresh.)

import { View, div, image } from "gpui-kit";
import { C } from "./theme.js";
import { onTick, frameCount } from "./clock.js";
import { power } from "./power.js";
import { Director } from "./smith.js";
import { REEL } from "./smith-reel.js";

const SHEETS = "mods/matrix/sheets";
const MEDIA = "mods/matrix/media";
const FRAMES = 61;
const GRID = 8;
const CELL = 160;
export const BLEND_MS = 450;
const SMITH_FILES = Object.values(REEL.clips).map((c) => c.file);

/** What a sentinel does in each status of its agent. */
export const SENTINEL_SCENES = {
  hover: ["drift", "drift", "peer"],
  think: ["scan"],
  work: ["swim", "grab"],
  speak: ["signal"],
  fail: ["die"],
};

/** The gesture Smith makes when a new prompt arrives. */
export const SMITH_HEARD = "nod";

/** The word written beside a sentinel in each status. */
export const SENTINEL_WORDS = { hover: "Hovering", think: "Scanning", work: "Working", speak: "Writing", fail: "Failed" };

/** Smith's status from what the agent he watches is doing. */
export function smithPose({ working, phase, waiting, warning, agents = 0 }) {
  if (waiting) return "waiting";
  if (!working) return warning ? "warning" : agents > 0 ? "running" : "standby";
  return phase === "writing" ? "writing" : phase === "calling" || phase === "running" ? "running" : "thinking";
}

/** A sentinel's status from its subagent. */
export function sentinelPose(sub) {
  if (!sub) return "hover";
  if (sub.status === "failed" || sub.status === "stopped") return "fail";
  if (sub.status === "done") return "hover";
  const phase = sub.phase ?? "idle";
  return phase === "thinking" ? "think" : phase === "writing" ? "speak" : phase === "calling" ? "work" : "hover";
}

/** The nested view that plays Smith. */
class SmithTile extends View {
  init(props, cx) {
    this.p = props ?? {};
    this.d = new Director();
    this.d.want(this.p.pose ?? "standby");
    this.seen = 0;
    // His sheets load one at a time after he appears, so none of them is
    // still loading the first time he needs it.
    this.loaded = 1;
    this.owed = 0; // frames passed but not yet shown
    this.apply(this.p.cmds);
    onTick(cx, (_cx, moving, frames) => this.advance(moving, frames), { every: 1 });
  }

  update(props) {
    this.p = { ...this.p, ...props };
    if (props?.pose) this.d.want(props.pose);
    this.apply(props?.cmds);
  }

  apply(cmds) {
    for (const c of cmds ?? []) {
      if (!(c.seq > this.seen)) continue;
      this.seen = c.seq;
      if (c.type === "react") this.d.react(c.name);
      else if (c.type === "hover") this.d.hover(Boolean(c.on));
      else if (c.type === "show") this.d.materialise();
    }
  }

  /** One step on the shared clock. Returns true to redraw. */
  advance(moving, frames) {
    if (this.p.active === false) return false;
    const mode = power();
    if (mode === "still") {
      // One pose for each status, set on the clock's quiet step once a second.
      if (this.d.asked === this.stillFor) return false;
      this.stillFor = this.d.asked;
      this.d.hold(this.d.asked);
      return true;
    }
    this.stillFor = null;
    if (!moving) return false;
    this.owed += frames;
    // Full: 24 frames a second while a gesture starts or ends, 12 otherwise.
    // Balanced: 12. Saver: 6. Below 24 he steps on frames the rain also
    // redraws on, so the window repaints once for both.
    const rate = mode === "saver" ? 4 : mode === "balanced" ? 2 : this.d.rate();
    if (rate > 1 && frameCount() % rate) return false;
    if (this.loaded < SMITH_FILES.length && this.d.t % 6 < this.owed) this.loaded += 1;
    this.d.advance(this.owed);
    this.owed = 0;
    return true;
  }

  layer(c, alpha, size) {
    const k = size / REEL.cell;
    return div().absolute().top(0).left(0).w(size).h(size).overflow_hidden().opacity(alpha)
      .child(image(`${SHEETS}/${c.file}`).absolute()
        .left(-c.col * REEL.cell * k).top(-c.row * REEL.cell * k)
        .w(c.cols * REEL.cell * k).h(c.rows * REEL.cell * k));
  }

  render() {
    const size = this.p.size ?? 116;
    const f = this.d.frame();
    const box = div().relative().w(size).h(size).overflow_hidden().bg(C.black)
      // Every sheet, drawn one pixel across and nearly clear, so it is loaded
      // and on the graphics card before he first uses it.
      .children(SMITH_FILES.slice(0, this.loaded).map((file) =>
        image(`${SHEETS}/${file}`).absolute().top(0).left(0).w(1).h(1).opacity(0.01)));
    if (f.under) box.child(this.layer(f.under, f.underAlpha, size));
    box.child(this.layer(f.top, f.alpha, size));
    // He materialises out of the code: a green wash that clears as he forms.
    if (f.intro < 1) box.child(div().absolute().top(0).left(0).w(size).h(size).bg(C.green).opacity(0.2 * (1 - f.intro)));
    return box;
  }
}

/** The nested view that plays a sentinel's clips. */
class SentinelTile extends View {
  init(props, cx) {
    this.p = props ?? {};
    this.pose = this.p.pose ?? "hover";
    this.step = 0;
    this.frame = 0;
    this.keys = 1;
    this.layers = [{ clip: SENTINEL_SCENES[this.pose]?.[0] ?? "drift", key: 0, shown: 1, at: Date.now() }];
    this.dead = false;
    onTick(cx, (_cx, moving, frames) => this.advance(moving, frames));
  }

  update(props) {
    const next = { ...this.p, ...props };
    if (next.pose && next.pose !== this.pose) {
      this.pose = next.pose;
      this.step = 0;
      this.dead = false;
      this.swap(SENTINEL_SCENES[this.pose]?.[0] ?? this.top().clip);
    }
    this.p = next;
  }

  top() {
    return this.layers[this.layers.length - 1];
  }

  swap(clip) {
    if (clip === this.top().clip && this.frame < 4) return;
    this.layers.push({ clip, key: this.keys++, shown: 0, at: Date.now() });
    this.frame = 0;
  }

  /** One step on the shared clock. Returns true to redraw. */
  advance(moving = true, frames = 2) {
    if (this.p.active === false) return false;
    const now = Date.now();
    for (const l of this.layers) if (l.shown === 0 && now - l.at > 30) l.shown = 1;
    const top = this.top();
    if (this.layers.length > 1 && now - top.at > BLEND_MS + 80) this.layers = [top];
    if (this.dead) return false;
    if (!moving) return this.layers.length > 1;
    // Its clips are 12 frames a second: one for every two clock frames.
    this.frame += Math.max(1, Math.round(frames / 2));
    if (this.frame >= FRAMES) {
      if (this.pose === "fail") {
        // It dies once and stays dead.
        this.dead = true;
        this.frame = FRAMES - 1;
        return true;
      }
      const list = SENTINEL_SCENES[this.pose] ?? [];
      this.step = (this.step + 1) % Math.max(1, list.length);
      const next = list[this.step] ?? top.clip;
      this.frame = 0;
      if (next !== top.clip) this.layers = [{ clip: next, key: this.keys++, shown: 1, at: now }];
    }
    return true;
  }

  cell(clip, frame, size, key, shown, fading) {
    const k = size / CELL;
    const x = (frame % GRID) * CELL * k;
    const y = Math.floor(frame / GRID) * CELL * k;
    return div().id(`tile-${this.p.id ?? "t"}-${key}`).absolute().top(0).left(0).w(size).h(size).overflow_hidden()
      .opacity(shown)
      .when(fading, (el) => el.transition("opacity", { duration: BLEND_MS, easing: "ease-in-out" }))
      .child(image(`${SHEETS}/sentinel-${clip}.jpg`).absolute().left(-x).top(-y).w(CELL * GRID * k).h(CELL * GRID * k));
  }

  render() {
    const size = this.p.size ?? 116;
    const box = div().relative().w(size).h(size).overflow_hidden().bg(C.black);
    if (this.dead) {
      return box.child(image(`${MEDIA}/sentinel-dead.png`).absolute().top(0).left(0).w(size).h(size).opacity(0.6));
    }
    const many = this.layers.length > 1;
    // Under a crossfade the old clip holds its frame while the new one fades in.
    return box.children(this.layers.map((l, i) => this.cell(l.clip, i === this.layers.length - 1 ? this.frame : Math.min(this.frame + 40, FRAMES - 1), size, l.key, l.shown, many && i === this.layers.length - 1)));
  }
}

/**
 * One tile's stage. Keep one per tile on the view, `mount(cx)` it in init,
 * call `want(pose)`, `react(name)` and `show(on)` from a timer or a handler
 * (not from render), and draw `element(size)`.
 */
export class Stage {
  constructor(kind = "smith", id = "stage") {
    this.kind = kind;
    this.id = id;
    this.pose = kind === "smith" ? "standby" : "hover";
    this.entity = null;
    this.size = 116;
    this.active = true;
    this.seq = 0;
    this.cmds = [];
  }

  mount(cx, size = 116) {
    this.size = size;
    if (this.entity) return;
    const Tile = this.kind === "smith" ? SmithTile : SentinelTile;
    // Commands sent before the tile existed go in with it, so they play once, now.
    this.entity = cx.new(Tile, { kind: this.kind, id: this.id, pose: this.pose, size, active: this.active, cmds: this.cmds });
  }

  /** Asks for a status. Smith moves to it at his next good frame. */
  want(pose) {
    if (pose === this.pose) return false;
    this.pose = pose;
    this.entity?.set_props({ pose });
    return true;
  }

  /** Smith: asks for a one-off gesture (nod, glare, look or lean). */
  react(name) {
    if (this.kind === "smith") this.send({ type: "react", name });
  }

  /** Kept for older callers: a cue is a reaction. */
  cue(clip) {
    this.react(clip);
  }

  /** Smith: the pointer came onto his tile or left it. */
  hover(on) {
    if (this.kind === "smith") this.send({ type: "hover", on: Boolean(on) });
  }

  /** Starts or stops the tile, for when another tile takes its place. */
  show(on) {
    if (on === this.active) return;
    this.active = on;
    this.entity?.set_props({ active: on });
    if (on) this.send({ type: "show" });
  }

  send(cmd) {
    this.seq += 1;
    this.cmds = [...this.cmds.slice(-5), { ...cmd, seq: this.seq }];
    this.entity?.set_props({ cmds: this.cmds });
  }

  /** Sets the tile's size in px, for a view whose height changes. */
  resize(size) {
    if (!size || size === this.size) return;
    this.size = size;
    this.entity?.set_props({ size });
  }

  /** Kept for older callers; the tile steps itself. */
  tick() {
    return false;
  }

  element(size = this.size, { rounded = 6, border = C.line } = {}) {
    let box = div().id(`${this.id}-box`).relative().flex_none().w(size).h(size).rounded(rounded).overflow_hidden().bg(C.black).border_1().border_color(border);
    if (this.kind === "smith") {
      box = box.cursor_pointer().hover((s) => s.border_color(C.edgeHi))
        .on_hover((on) => this.hover(on))
        .on_click(() => this.react("glare"));
    }
    return this.entity ? box.child(this.entity) : box;
  }
}
