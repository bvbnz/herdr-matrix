// Code rain behind the chat window.
//
// Herdr draws a terminal as one surface and shows only a colour or a still
// picture behind it, and a mod can't draw there. With the layout's
// terminal_opacity below 1, that picture shows faintly through the blank
// parts of every terminal. So this steps the pane background through ten
// pictures of the rain (media/rain-bg/<amount>-NN.jpg) with layout.set. Each
// picture is three loop frames on from the last, and one shows every 300 ms.
//
// The picture follows the time, not the count of ticks, so the rain falls at
// one speed however often the clock steps. It moves only in the Full power
// mode. In the other modes, or with another app in front, the picture holds.
// A changed rain amount still shows at once, with one write. The layout is
// written only when the picture changes, and only the tab block's pane
// background changes: the live layout and the file are the same tree.
//
// It is a setting (shared "matrix.backdrop"), off for a new install because
// it rewrites layouts/matrix.json about three times a second. A layout that
// already shows the rain keeps it on. Off, the pane background goes back to
// plain once.
//
// On macOS a change to the layout rebuilds Herdr's menu bar, and that closes
// a menu the person has open. So the rain holds while the pointer is outside
// the window or near its edge, which it passes on the way to the menu bar.

import { layout, run, shared, setShared, checking } from "herdr";
import { onTick } from "./clock.js";
import { power } from "./power.js";
import { rainSettings } from "./rain.js";
import { findNode as find } from "./tree.js";

const PICTURES = 10;
const STEP_MS = 300;
const FOLDER = "mods/matrix/media/rain-bg";
const PLAIN = "background";
const PREVIEW = "layouts/matrix.svg";
const SETTING = "matrix.backdrop";

/** Whether rain falls behind the chat window. */
export function backdropOn() {
  return shared(SETTING) === true;
}

/** Turns the rain behind the chat window on or off. */
export function setBackdrop(on) {
  setShared(SETTING, Boolean(on));
}

let gen = 0;      // which loop is the live one
let stepAt = 0;   // when the live loop last stepped
let migrated = false;
let away = false; // the pointer, last seen: outside the window or near its edge

const EDGE = 32; // px from the window's edge that count as on the way out

/** Whether the pointer is outside the window or near its edge, or null when it can't tell. */
function pointerAway() {
  try {
    const m = window.mouse_position();
    const v = window.viewport_size();
    return m.x < EDGE || m.y < EDGE || m.x > v.width - EDGE || m.y > v.height - EDGE;
  } catch (_e) {
    return null;
  }
}

/** Notes where the pointer is. The HUD calls it from its timer, where the window can always be read. */
export function notePointer() {
  away = pointerAway() ?? away;
}


/** The Matrix layout's tab-block pane settings, or null for any other tree. */
function matrixPane(tree) {
  if (tree?.preview !== PREVIEW || !find(tree, "hud")) return null;
  const pane = find(tree, "main")?.content?.pane;
  return pane && typeof pane === "object" ? pane : null;
}

/** Whether the background a pane has is the one wanted, however Herdr wrote the path. */
function same(bg, want) {
  const have = bg && typeof bg === "object" ? bg.image : bg;
  if (typeof have !== "string") return false;
  return have === want || (want !== PLAIN && have.endsWith(want.replace(/^mods\//, "/")));
}

/**
 * Starts the backdrop, or starts it again if its loop has ended. The loop
 * ends with the view that started it, for example when Herdr switches to
 * another layout and back. Call it from a timer of a view that the Matrix
 * layout always shows.
 */
export function startBackdrop(cx) {
  if (checking() || Date.now() - stepAt < 3000) return;
  const mine = ++gen;
  stepAt = Date.now();
  // First run: a layout that already shows the rain keeps it on.
  if (!migrated && typeof shared(SETTING) !== "boolean") {
    const pane = matrixPane(layout());
    const bg = pane?.background;
    setShared(SETTING, typeof bg === "object" && typeof bg?.image === "string" && bg.image.includes("/rain-bg/"));
  }
  migrated = true;
  let k = Math.floor(Date.now() / STEP_MS) % PICTURES;
  let last = null;
  onTick(cx, (_cx, moving) => {
    if (mine !== gen) return "stop";
    stepAt = Date.now();
    if (shared("layout") !== "matrix") return false;
    const { amount } = rainSettings();
    const on = backdropOn();
    // Only Full mode moves the rain behind the chat window; the others hold its picture.
    if (moving && on && power() === "full") k = Math.floor(Date.now() / STEP_MS) % PICTURES;
    const want = !on || amount === "off" ? PLAIN : `${FOLDER}/${amount}-${String(k).padStart(2, "0")}.jpg`;
    if (want === last) return false;
    // Only in the Matrix layout's own tree, checked again on every write.
    const tree = layout();
    const pane = matrixPane(tree);
    if (!pane) return false;
    // A write now would close a menu bar menu the person may be opening.
    if (pointerAway() ?? away) return false;
    last = want;
    if (same(pane.background, want)) return false;
    pane.background = want === PLAIN ? PLAIN : { image: want, fit: "cover" };
    run("layout.set", { layout: tree });
    return false;
  }, { every: 4 });
}
