// Words and figures, as a person reads them. Ported from the Claude app's Matrix
// mod (hud.js) so both read the same.

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const two = (n) => String(n).padStart(2, "0");

/** A count of tokens: 950, 231k, 1.0M. */
export function tokens(count) {
  if (count === undefined || count === null || Number.isNaN(count)) return "--";
  if (count >= 999_500) return `${(count / 1_000_000).toFixed(count >= 9_950_000 ? 0 : 1)}M`;
  return count >= 1000 ? `${Math.round(count / 1000)}k` : String(Math.round(count));
}

/** A length of time in its two largest units: 45s, 1m 12s, 2h 05m, 3d 04h. */
export function span(ms) {
  const seconds = Math.max(0, Math.round((ms ?? 0) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${two(seconds % 60)}s`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h ${two(minutes % 60)}m` : `${Math.floor(hours / 24)}d ${two(hours % 24)}h`;
}

/** A length of time as a short cell has room for: 45s, 4m, 1h 05m, 2d. */
export function brief(ms) {
  const seconds = Math.max(0, Math.round((ms ?? 0) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${two(minutes % 60)}m`;
  return `${Math.floor(hours / 24)}d`;
}

/** How long ago, briefly: 12s ago, 4m ago, 3h ago, 2d ago. */
export function ago(at, now = Date.now()) {
  if (!at) return "";
  return `${brief(now - at)} ago`;
}

/** A moment as weekday, date and time. `isBrief` leaves the date out. */
export function moment(when, isBrief = false) {
  const date = new Date(when);
  if (Number.isNaN(date.getTime())) return undefined;
  const h = date.getHours();
  const time = `${h % 12 === 0 ? 12 : h % 12}.${two(date.getMinutes())}${h < 12 ? "am" : "pm"}`;
  return `${DAYS[date.getDay()]} ${isBrief ? "" : `${date.getDate()} ${MONTHS[date.getMonth()]} `}${time}`;
}

/** A model id as a short name: `claude-fable-5-2[1m]` is `Fable 5.2 · 1M`. */
export function modelName(id) {
  if (typeof id !== "string" || id === "") return "Unknown";
  const win = /\[(\w+)\]\s*$/.exec(id);
  const plain = id.replace(/\[\w+\]\s*$/, "");
  const named = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{6,})?$/.exec(plain);
  // An alias such as "sonnet" reads as "Sonnet".
  const bare = plain.replace(/^claude-/, "").slice(0, 18);
  const name = named === null
    ? `${bare.charAt(0).toUpperCase()}${bare.slice(1)}`
    : `${named[1].charAt(0).toUpperCase()}${named[1].slice(1)} ${named[2]}${named[3] === undefined ? "" : `.${named[3]}`}`;
  return win === null ? name : `${name} · ${win[1].toUpperCase()}`;
}

/** A model's family as a word: `claude-sonnet-5-5` is `Sonnet`. */
export function family(id) {
  if (typeof id !== "string" || id === "") return "";
  return modelName(id).split(" ")[0] ?? "";
}

/** A percentage as a whole number with its sign. */
export function pct(n) {
  if (n === undefined || n === null || Number.isNaN(n)) return "--";
  return `${Math.round(n)}%`;
}

/** Money in US dollars, as the API prices it. */
export function dollars(n) {
  if (n === undefined || n === null || Number.isNaN(n)) return "--";
  if (n >= 100) return `$${Math.round(n).toLocaleString("en-NZ")}`;
  return `$${n.toFixed(2)}`;
}

/** The last part of a path. */
export function base(path) {
  if (!path) return "";
  const parts = String(path).split("/").filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** A path with the home folder written as ~. */
export function tilde(path, home) {
  if (!path) return "";
  return home && path.startsWith(home) ? `~${path.slice(home.length)}` : path;
}

/** Text cut to n characters with an ellipsis. */
export function cut(text, n) {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  return s.length > n ? `${s.slice(0, Math.max(0, n - 1))}…` : s;
}

/** A tool's name as a person reads it: the last part of a long one. */
export function toolName(name) {
  const plain = String(name ?? "").split("__").pop() ?? "";
  return plain.length > 24 ? `${plain.slice(0, 23)}…` : plain;
}

function windowMs(kind) {
  if (kind.startsWith("five_hour")) return 5 * HOUR_MS;
  return kind.startsWith("seven_day") || kind.startsWith("weekly") ? 7 * DAY_MS : undefined;
}

/**
 * How use compares with an even spend of the window: the share of the window
 * gone by, how far use is ahead of it, the share use reaches by the reset at
 * the same rate, and when the window runs out if that is before the reset.
 */
export function pace(limit, now = Date.now()) {
  const length = windowMs(limit.kind ?? "");
  const resets = limit.resetsAt ? new Date(limit.resetsAt).getTime() : Number.NaN;
  if (length === undefined || Number.isNaN(resets)) return undefined;
  const leftMs = Math.max(0, resets - now);
  const goneMs = Math.max(0, length - leftMs);
  const expected = Math.min(100, Math.max(0, (goneMs / length) * 100));
  const run = { expected, ahead: limit.percent - expected, leftMs };
  if (expected < 5 || limit.percent <= 0) return run;
  const projected = (limit.percent / goneMs) * length;
  return projected > 100 && limit.percent < 100
    ? { ...run, projected, outAt: now + ((100 - limit.percent) / limit.percent) * goneMs }
    : { ...run, projected };
}

/** Singular or plural: plural(3, "agent") is "3 agents". */
export function plural(n, word, many = `${word}s`) {
  return `${n} ${n === 1 ? word : many}`;
}
