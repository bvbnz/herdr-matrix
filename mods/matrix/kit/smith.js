// Agent Smith's director: which frame of which clip he shows, 24 times a
// second. Pure logic with no drawing, so it runs under Node for tests.
//
// The footage is twelve short clips (kit/smith-reel.js, built by
// tools/build-smith-reel.py), all lined up to one framing. Each clip is a
// "beat": he starts at rest, makes a gesture, can stay in the middle of it
// (the hold) for as long as the reason lasts, and comes back to rest. The
// director chains beats so that he never jumps:
//
// - He changes clips only where his pose matches: at rest, or at the closest
//   frame of his idle clip. Every change blends over two to eight frames.
// - A gesture he has started and no longer needs plays back the way it came,
//   so his hand goes down the path it went up.
// - While idle or talking, he jumps inside a clip only between frames that
//   look alike, so the same five seconds never play twice in a row.
// - A new status waits 350 ms before it counts, so a status that flickers
//   doesn't make him twitch.

import { REEL } from "./smith-reel.js";

export const FPS = REEL.fps;
const sec = (s) => Math.round(s * FPS);
const BUSY = new Set(["thinking", "writing", "running"]);

/**
 * What he does in each status: seconds at rest between gestures, the
 * gestures by weight, and how long he can stay in a gesture's hold.
 */
export const MOODS = {
  standby: { gap: [6, 15], pick: { agent: 3, look: 2, chin: 1, lean: 1 }, hold: [0.5, 1.5] },
  thinking: { gap: [0.3, 1.5], pick: { chin: 4, agent: 2, look: 1 }, hold: [2.5, 7] },
  writing: { gap: [0, 0.2], pick: { writing: 3, explain: 2 }, hold: [3, 8] },
  running: { gap: [0.3, 2], pick: { running: 4, agent: 1 }, hold: [2.5, 8] },
  waiting: { gap: [0.5, 2], pick: { tap: 3, lean: 2, look: 1 }, hold: [1.5, 4] },
  warning: { gap: [1.5, 5], pick: { warning: 3, agent: 1 }, hold: [1.5, 4] },
};

/** One-off gestures: the beat, how long he holds it, and how soon it can come again. */
export const REACTIONS = {
  nod: { beat: "nod", hold: 0, cool: 1.5 },          // he has heard a prompt
  glare: { beat: "glare", hold: 0.9, cool: 2.5 },    // clicked: he lowers his glasses at you
  look: { beat: "look", hold: 0.4, cool: 2 },        // you moved to another agent
  lean: { beat: "lean", hold: 6, cool: 3 },          // the pointer rests on him
};

/** The one pose he holds for each status in the Still power mode. */
export const STILLS = { standby: "standby", thinking: "chin", writing: "writing", running: "running", waiting: "lean", warning: "glare" };
const REST_HOME = REEL.rest.standby.indexOf(Math.min(...REEL.rest.standby));

const MOOD_WAIT = sec(0.35);   // a new status counts after this long
const BUSY_WAIT = sec(0.9);    // or this long between two working statuses, which flicker
const MIN_BEAT = sec(1.2);     // a gesture for a status lasts at least this long
const HOVER_WAIT = sec(0.3);   // the pointer must rest this long before he leans in
const HOME_EXIT = 6.5;         // he leaves his idle clip only this close to rest (RMS, 0 to 255)
const TALK_EXIT = 4;           // and stops talking only this close to rest
const MAX_WAIT = sec(0.6);     // after this long waiting for a good frame, he blends anyway
const MAX_SEEK = sec(1.4);     // the longest he looks for a frame to stop talking on
const MAX_STEP = 6;            // frames to catch up after a pause; more is skipped

const clipOf = (name) => REEL.clips[name];
const beatOf = (name) => REEL.beats[name];
const restOf = (clip, i) => REEL.rest[clip]?.[i] ?? 99;

/** Frames of blend for a cut that costs `cost` (RMS, 0 to 255). */
function blendFor(cost, sameClip = false) {
  if (sameClip && cost <= 1.2) return 0;
  return Math.max(2, Math.min(8, Math.round(cost / 3)));
}

export class Director {
  constructor({ rng = Math.random } = {}) {
    this.rng = rng;
    this.t = 0;
    this.mood = "standby";
    this.asked = "standby";
    this.askedAt = 0;
    this.queue = [];
    this.cool = {};
    this.hovering = false;
    this.hoverAt = 0;
    this.leanedFor = null;
    this.pos = { clip: "standby", i: Math.floor(rng() * clipOf("standby").n), dir: 1 };
    this.beat = { name: "standby", phase: "home", reason: "mood" };
    this.fade = null;
    this.atHome = 0;
    this.gap = this.sampleGap("standby");
    this.wantOutAt = null;
    this.intro = sec(0.9);
    this.introLen = this.intro;
    this.log = null; // an array to record cuts, for tests
  }

  // ---------------------------------------------------------------------------
  // What the view asks for
  // ---------------------------------------------------------------------------

  /** Sets his status: one of MOODS. */
  want(mood) {
    if (!MOODS[mood] || mood === this.asked) return;
    this.asked = mood;
    this.askedAt = this.t;
  }

  /** Asks for a one-off gesture, unless it ran too recently. */
  react(name, reason = "react") {
    const r = REACTIONS[name];
    if (!r) return false;
    if ((this.cool[name] ?? -1e9) > this.t) return false;
    if (this.queue.some((q) => q.name === name) || (this.beat.name === r.beat && this.beat.reason !== "mood")) return false;
    if (this.queue.length >= 2) this.queue.shift();
    this.queue.push({ name, reason });
    return true;
  }

  /** The pointer came onto him or left him. */
  hover(on) {
    if (on === this.hovering) return;
    this.hovering = on;
    this.hoverAt = this.t;
  }

  /**
   * Holds one pose for a status, with no gesture and no blend, for the Still
   * power mode. When motion comes back, he goes on from that pose.
   */
  hold(mood) {
    if (MOODS[mood]) this.mood = this.asked = mood;
    const name = STILLS[this.mood] ?? "standby";
    this.queue = [];
    this.fade = null;
    this.intro = 0;
    this.wantOutAt = null;
    if (name === "standby") {
      this.beat = { name: "standby", phase: "home", reason: "mood" };
      this.atHome = 0;
      this.gap = this.sampleGap(this.mood);
      this.pos = { clip: "standby", i: REST_HOME, dir: 1 };
      return;
    }
    const def = beatOf(name);
    const [a, b] = def.hold;
    this.beat = {
      name, reason: "mood", react: null, mood: this.mood,
      kind: def.kind === "talk" ? "talk" : "gesture",
      phase: "hold", at: this.t, left: sec(1.5),
    };
    this.pos = { clip: name, i: this.clamp(name, Math.round((a + b) / 2)), dir: 1 };
  }

  /** Plays the materialise ramp again, for when his tile comes back. */
  materialise() {
    this.intro = this.introLen;
  }

  // ---------------------------------------------------------------------------
  // The clock
  // ---------------------------------------------------------------------------

  /**
   * How many frames apart his steps should be: 1 (24 a second) while a
   * gesture moves in or out, during a blend and while he materialises; 2
   * (12 a second) while he is still, holds a gesture or talks. Each frame
   * shown costs Herdr a repaint of the whole window.
   */
  rate() {
    if (this.fade || this.intro > 0) return 1;
    const b = this.beat;
    return b.kind === "gesture" && (b.phase === "in" || b.phase === "out") ? 1 : 2;
  }

  /** Moves on by `frames` frames (1 at full motion, 2 at calm). */
  advance(frames = 1) {
    const n = Math.max(1, Math.min(MAX_STEP, frames | 0));
    for (let k = 0; k < n; k += 1) this.step();
  }

  step() {
    this.t += 1;
    if (this.intro > 0) this.intro -= 1;
    const wait = BUSY.has(this.asked) && BUSY.has(this.mood) ? BUSY_WAIT : MOOD_WAIT;
    if (this.asked !== this.mood && this.t - this.askedAt >= wait) this.setMood(this.asked);
    // One lean for each time the pointer comes to rest on him, tried until it plays.
    if (this.hovering && this.leanedFor !== this.hoverAt && this.t - this.hoverAt >= HOVER_WAIT) {
      if (this.react("lean", "hover") || this.beat.reason === "hover") this.leanedFor = this.hoverAt;
    }
    if (this.fade) {
      this.fade.i = this.clamp(this.fade.clip, this.fade.i + this.fade.dir);
      this.fade.left -= 1;
      if (this.fade.left <= 0) this.fade = null;
    }
    const b = this.beat;
    if (b.phase === "home") this.home();
    else if (b.kind === "talk") this.talk();
    else this.gesture();
  }

  setMood(mood) {
    const before = this.mood;
    this.mood = mood;
    if (this.beat.phase === "home") {
      // A busier status brings him out sooner.
      this.gap = Math.min(this.gap, this.atHome + this.sampleGap(mood));
    }
    if (mood === "warning" && before !== "warning") this.react("glare");
  }

  // ---------------------------------------------------------------------------
  // Beats
  // ---------------------------------------------------------------------------

  /** At rest in his idle clip, wandering between frames that look alike. */
  home() {
    const p = this.pos;
    this.atHome += 1;
    const n = clipOf("standby").n;
    const jumps = REEL.jumps.standby?.[p.i];
    const odds = p.dir < 0 ? 0.3 : 0.05;
    if (jumps?.length && this.rng() < odds) {
      const [j, cost] = jumps[Math.floor(this.rng() * jumps.length)];
      this.cut("standby", j, 1, blendFor(cost, true));
    } else {
      p.i += p.dir;
      if (p.i >= n - 1 || p.i <= 0) {
        p.i = this.clamp("standby", p.i);
        p.dir = -p.dir;
      }
    }
    // Time to do something?
    const wants = this.queue.length > 0 || this.atHome >= this.gap;
    if (!wants) {
      this.wantOutAt = null;
      return;
    }
    if (this.wantOutAt === null) this.wantOutAt = this.t;
    const near = restOf("standby", p.i) <= HOME_EXIT;
    if (near || this.t - this.wantOutAt >= MAX_WAIT) this.next();
  }

  /** A gesture: in to the hold, stay while the reason lasts, back to rest. */
  gesture() {
    const b = this.beat;
    const def = beatOf(b.name);
    const p = this.pos;
    // Leaving a gesture he no longer needs: a little quicker when his status
    // has moved on, and twice as quick when a reaction is waiting.
    const moved = b.reason === "mood" && this.mood !== b.mood && this.t % 2;
    const speed = b.phase === "out" && (this.queue.length || moved) ? 2 : 1;
    for (let s = 0; s < speed; s += 1) {
      if (b.phase === "in") {
        if (!this.keep()) {
          // He no longer needs it: the gesture goes back the way it came.
          b.phase = "out";
          b.back = true;
          p.dir = -1;
        } else {
          p.i += 1;
          if (def.hold && p.i >= def.hold[0]) {
            b.phase = "hold";
          } else if (!def.hold && p.i >= def.out) {
            return this.end();
          }
          continue;
        }
      }
      if (b.phase === "hold") {
        b.left -= 1;
        if (!this.keep() || b.left <= 0) {
          b.phase = "out";
          b.back = def.exit === "reverse";
          p.dir = b.back ? -1 : 1;
        } else {
          this.wander(b.name, def.hold);
          continue;
        }
      }
      if (b.phase === "out") {
        p.i += p.dir;
        if (b.back ? p.i <= def.entry : p.i >= def.out) {
          p.i = b.back ? def.entry : def.out;
          return this.end();
        }
      }
    }
  }

  /** Talking: wander through the talk, then stop on a quiet frame. */
  talk() {
    const b = this.beat;
    const def = beatOf(b.name);
    const p = this.pos;
    if (b.phase === "in") {
      p.i += 1;
      if (p.i >= def.hold[0]) b.phase = "hold";
      return;
    }
    if (b.phase === "hold") {
      b.left -= 1;
      if (this.keep() && b.left > 0) return this.wander(b.name, def.hold, 0.1);
      b.phase = "out";
      b.seek = 0;
    }
    // Looking for a quiet frame to stop on.
    b.seek += 1;
    this.wander(b.name, def.hold, 0.1);
    if (restOf(b.name, p.i) <= TALK_EXIT || b.seek >= MAX_SEEK) this.end();
  }

  /** Moves within a stretch [a, b], jumping between frames that look alike. */
  wander(name, [a, b], odds = 0.12) {
    const p = this.pos;
    const jumps = REEL.jumps[name]?.[p.i];
    if (p.dir > 0 && jumps?.length && this.rng() < odds) {
      const [j, cost] = jumps[Math.floor(this.rng() * jumps.length)];
      return this.cut(name, j, 1, blendFor(cost, true));
    }
    p.i += p.dir;
    const end = Math.min(b, clipOf(name).n - 1);
    if (p.i >= end) {
      const out = REEL.jumps[name]?.[end];
      if (out?.length) {
        const [j, cost] = out[0];
        return this.cut(name, j, 1, blendFor(cost, true));
      }
      p.i = end;
      p.dir = -1;
    } else if (p.i <= a) {
      p.i = a;
      p.dir = 1;
    }
  }

  /** Should he stay in this beat? */
  keep() {
    const b = this.beat;
    if (b.reason === "hover") return this.hovering && !this.queue.length;
    if (b.reason === "react") return true;
    if (this.queue.length) return false;
    return this.mood === b.mood || this.t - b.at < MIN_BEAT;
  }

  end() {
    const b = this.beat;
    if (b.reason !== "mood") this.cool[b.react] = this.t + sec(REACTIONS[b.react]?.cool ?? 0);
    this.next();
  }

  /** Picks the next beat at a frame where he is at rest. */
  next() {
    this.wantOutAt = null;
    const q = this.queue.shift();
    if (q) return this.start(REACTIONS[q.name].beat, q.reason, q.name);
    const mood = MOODS[this.mood];
    const from = this.beat;
    // After a gesture he rests a while, unless his status keeps him busy or
    // has just changed, in which case he goes straight on to the new one.
    if (from.phase !== "home" && !(from.mood && from.mood !== this.mood && this.mood !== "standby")) {
      const gap = this.sampleGap(this.mood);
      if (gap > sec(0.25)) return this.goHome(gap);
    }
    const name = this.pick(mood.pick, from.name);
    if (!name) return this.goHome(this.sampleGap(this.mood));
    this.start(name, "mood");
  }

  start(name, reason, react = null) {
    const def = beatOf(name);
    const mood = MOODS[this.mood];
    const holdS = reason === "mood" ? this.between(mood.hold) : REACTIONS[react]?.hold ?? 0;
    const from = this.pos;
    const cost = restOf(from.clip, from.i) + restOf(name, def.entry);
    this.beat = {
      name, reason, react, mood: this.mood,
      kind: def.kind === "talk" ? "talk" : "gesture",
      phase: "in",
      at: this.t,
      left: Math.max(1, sec(holdS)),
    };
    this.atHome = 0;
    this.cut(name, def.entry, 1, blendFor(cost));
  }

  goHome(gap) {
    const from = this.pos;
    const [g, cost] = REEL.home[from.clip]?.[from.i] ?? [0, 10];
    this.beat = { name: "standby", phase: "home", reason: "mood" };
    this.atHome = 0;
    this.gap = gap;
    this.cut("standby", g, this.rng() < 0.5 ? 1 : -1, blendFor(cost, from.clip === "standby"));
  }

  /** Changes frame, blending the old picture out over `blend` frames. */
  cut(clip, i, dir, blend) {
    if (blend > 0) this.fade = { clip: this.pos.clip, i: this.clamp(this.pos.clip, this.pos.i), dir: this.pos.dir, left: blend, total: blend };
    if (this.log) this.log.push({ t: this.t, from: [this.pos.clip, this.pos.i], to: [clip, i], blend });
    this.pos = { clip, i: this.clamp(clip, i), dir };
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  clamp(clip, i) {
    return Math.max(0, Math.min(clipOf(clip).n - 1, i));
  }

  between([lo, hi]) {
    return lo + this.rng() * (hi - lo);
  }

  sampleGap(mood) {
    return sec(this.between(MOODS[mood]?.gap ?? [6, 15]));
  }

  pick(weights, avoid) {
    const entries = Object.entries(weights ?? {}).filter(([k]) => REEL.beats[k]);
    if (!entries.length) return null;
    // Not the same gesture twice in a row when there is a choice.
    const pool = entries.length > 1 ? entries.filter(([k]) => k !== avoid) : entries;
    const total = pool.reduce((s, [, w]) => s + w, 0);
    let x = this.rng() * total;
    for (const [k, w] of pool) {
      x -= w;
      if (x <= 0) return k;
    }
    return pool[pool.length - 1][0];
  }

  /**
   * What to draw: the picture underneath (fading out) and the one on top,
   * each with its sheet position, and the top's opacity.
   */
  frame() {
    const cell = (clip, i) => {
      const c = clipOf(clip);
      return { file: c.file, col: i % c.cols, row: Math.floor(i / c.cols), cols: c.cols, rows: c.rows };
    };
    const top = cell(this.pos.clip, this.pos.i);
    const intro = this.intro > 0 ? 1 - this.intro / this.introLen : 1;
    if (!this.fade) return { under: null, top, alpha: intro, intro };
    const under = cell(this.fade.clip, this.fade.i);
    const alpha = 1 - this.fade.left / (this.fade.total + 1);
    return { under, top, alpha: alpha * intro, underAlpha: intro, intro };
  }
}
