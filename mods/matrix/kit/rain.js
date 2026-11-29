// Green code rain.
//
// Herdr repaints the whole window on every display refresh while a native
// transition or an animated image is on screen, which costs a third of a CPU.
// So the rain is pre-rendered (helpers/build-rain-sheets.py): three seamless
// three-second loops (few, some, full), 30 frames each, with a smooth glide,
// white heads, fading trails, flicker and mirrored glyphs. A small nested
// view shows the right frame of each tile ten times a second. The tiles
// repeat across the field, each at its own point in the loop.
//
// Use: `this.rain = new Rain({ id })` and `this.rain.mount(cx)` in init,
// `this.rain.resize(w, h)` from `on_size_change`, and `this.rain.element()`
// as the first child of a `relative()` box. `tick()` is kept for older
// callers and does nothing.

import { View, div, image } from "gpui-kit";
import { shared, setShared } from "herdr";
import { onTick } from "./clock.js";

export const AMOUNTS = ["off", "few", "some", "full"];
export const BRIGHTNESS = ["dim", "normal", "bright"];
export const FADE_MS = 900;

const SHEETS = "mods/matrix/sheets";
const TILE_W = 160;
const TILE_H = 150;
const FRAMES = 30;
const ACROSS = 6;
const OPACITY = { dim: 0.5, normal: 0.78, bright: 1 };

/** The rain's settings, kept between sessions and shared by every view. */
export function rainSettings() {
  const s = shared("matrix.rain") ?? {};
  return {
    amount: AMOUNTS.includes(s.amount) ? s.amount : "some",
    brightness: BRIGHTNESS.includes(s.brightness) ? s.brightness : "normal",
  };
}

export function setRain(next) {
  setShared("matrix.rain", { ...rainSettings(), ...next });
}

/** The next amount, as the toggle steps it: off, few, some, full, off. */
export function nextAmount(amount) {
  return AMOUNTS[(AMOUNTS.indexOf(amount) + 1) % AMOUNTS.length];
}

let reduceMotion = false;
/** Set once at start from the system setting (see store.js). */
export function setReduceMotion(on) {
  reduceMotion = Boolean(on);
}

/** The nested view that draws a field of rain tiles. */
class RainField extends View {
  init(props, cx) {
    this.p = props ?? {};
    this.frame = 0;
    this.layers = []; // [{ amount, key, shown }]
    this.keys = 0;
    this.amount = null;
    onTick(cx, (_cx, moving, frames) => this.step(moving, frames));
  }

  update(props) {
    this.p = { ...this.p, ...props };
  }

  /** One step on the shared clock. Returns true to redraw. */
  step(moving = true, frames = 2) {
    const { amount } = rainSettings();
    let changed = false;
    if (amount !== this.amount) {
      // A new amount fades in over the old; off fades the field out.
      this.amount = amount;
      for (const l of this.layers) l.leaving = Date.now();
      if (amount !== "off") this.layers.push({ amount, key: this.keys++, shown: 0, at: Date.now() });
      changed = true;
    }
    const now = Date.now();
    for (const l of this.layers) {
      if (l.shown === 0 && !l.leaving && now - l.at > 30) {
        l.shown = 1;
        changed = true;
      }
    }
    const before = this.layers.length;
    this.layers = this.layers.filter((l) => !(l.leaving && now - l.leaving > FADE_MS + 100));
    if (this.layers.length !== before) changed = true;
    if (moving && !reduceMotion && this.layers.length > 0) {
      // One rain frame for every two clock frames, so the rain keeps its
      // speed when Saver mode steps it half as often.
      this.frame = (this.frame + Math.max(1, Math.round(frames / 2))) % FRAMES;
      changed = true;
    }
    return changed;
  }

  tiles(amount, w, h) {
    const out = [];
    const across = Math.max(1, Math.ceil(w / TILE_W));
    const down = Math.max(1, Math.ceil(h / TILE_H));
    const seed = this.p.seed ?? 0;
    for (let j = 0; j < down; j++) {
      for (let i = 0; i < across; i++) {
        const f = (this.frame + i * 7 + j * 13 + seed) % FRAMES;
        const x = (f % ACROSS) * TILE_W;
        const y = Math.floor(f / ACROSS) * TILE_H;
        out.push(div().absolute().left(i * TILE_W).top(j * TILE_H).w(TILE_W).h(TILE_H).overflow_hidden()
          .child(image(`${SHEETS}/rain-${amount}-2.jpg`).absolute().left(-x).top(-y).w(TILE_W * ACROSS).h(TILE_H * (FRAMES / ACROSS))));
      }
    }
    return out;
  }

  render() {
    const { brightness } = rainSettings();
    const w = this.p.w ?? 0;
    const h = this.p.h ?? 0;
    const peak = OPACITY[brightness] ?? OPACITY.normal;
    return div().relative().size_full().overflow_hidden().children(this.layers.map((l) =>
      div().id(`rain-${this.p.id ?? "f"}-${l.key}`).absolute().top(0).left(0).size_full()
        .opacity(l.leaving ? 0 : l.shown * peak)
        .when(!reduceMotion, (el) => el.transition("opacity", { duration: FADE_MS, easing: "ease-in-out" }))
        .children(this.tiles(l.amount, w, h))));
  }
}

/** One rain field in a view. */
export class Rain {
  constructor({ id = "rain", seed } = {}) {
    this.id = id;
    this.seed = seed ?? Math.floor(Math.random() * FRAMES);
    this.entity = null;
    this.w = 0;
    this.h = 0;
  }

  /** Call once from init. */
  mount(cx) {
    if (!this.entity) this.entity = cx.new(RainField, { id: this.id, seed: this.seed, w: this.w, h: this.h });
  }

  resize(width, height) {
    const w = Math.round(width);
    const h = Math.round(height);
    if (w === this.w && h === this.h) return false;
    this.w = w;
    this.h = h;
    this.entity?.set_props({ w, h });
    return false;
  }

  /** Kept for older callers; the field steps itself. */
  tick() {
    return false;
  }

  element() {
    const box = div().absolute().top(0).left(0).size_full().overflow_hidden();
    return this.entity ? box.child(this.entity) : box;
  }
}
