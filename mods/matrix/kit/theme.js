// The Matrix palette and type. Every view takes its colours from here, so the
// whole window reads as one system: true black, white glass, white and grey
// text, and Matrix green kept for headings, status and focus. Red, amber and
// green keep their meaning: danger, warning and success.
//
// The names pale, mint, dim, faint, line, edge, hover and selected once held
// greens. They now hold the neutral values, so every view that uses them
// follows the rule without changes of its own.

export const C = {
  black: "#000000",
  white: "#ffffff",
  // Matrix green: headings, status, focus.
  green: "#00ff41",
  bright: "#5cff8a",
  // Text that is not a heading, lightest first.
  mint: "#eef1ef",
  pale: "#d6dbd8",
  dim: "#8c928e",
  faint: "#3b403d",
  // Tracks, lines and edges in white glass, and the glass the panels are made of.
  track: "#1e2220",
  line: "#ffffff17",
  edge: "#ffffff2e",
  edgeHi: "#ffffff4d", // the edge of a chosen option, or of one under the pointer
  glass: "#010603b8",
  glassHi: "#03120899",
  hover: "#ffffff0d",
  selected: "#ffffff17",
  // Names for the same values, for code that says what it means.
  soft: "#d6dbd8",
  mute: "#8c928e",
  rule: "#ffffff17",
  veil: "#ffffff0d",
  veilHi: "#ffffff17",
  // Fills for washes and clear backgrounds, so views don't write raw hex.
  clear: "#00000000",
  amberWash: "#ffb0001a",
  redWash: "#ff4d3d14",
  redEdge: "#ff4d3d66",
  // An agent's logo when it is idle or finished: Matrix green, switched off.
  offGreen: "#1f4f2c",
  // Kept as they are everywhere, so a warning still looks like one.
  amber: "#ffb000",
  red: "#ff4d3d",
  ok: "#00ff41",
  blue: "#4aa8ff",
  violet: "#d07cff",
};

export const FONT = {
  ui: "Geist",
  mono: "JetBrains Mono",
  rain: "Matrix Rain",
};

// Agent statuses as Herdr reports them, and the colour each one shows in.
export const STATUS = {
  working: C.green,
  blocked: C.amber,
  done: C.mint,
  idle: C.dim,
};

// A limit past the first share is a warning; past the second it is urgent.
export const WARN_AT = 85;
export const URGENT_AT = 95;
export const CONTEXT_WARN_AT = 90;

/** The colour a meter shows at this share used. */
export function tone(percent, warn = WARN_AT, urgent = URGENT_AT) {
  if (percent === undefined || percent === null || Number.isNaN(percent)) return C.dim;
  if (percent >= urgent) return C.red;
  if (percent >= warn) return C.amber;
  return C.green;
}

/** The colour for a status word. */
export function statusColour(status) {
  return STATUS[status] ?? C.dim;
}
