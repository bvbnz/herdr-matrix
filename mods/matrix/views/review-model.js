// The review panel's text work, kept free of the UI so it can be tested on
// its own: numstat and diff parsing, the message sent to the agent, and plain
// text from GitHub comment bodies.

export const MAX_LINES = 4000;

/**
 * `git diff --numstat -z` as files: { path, old, add, del, binary }.
 * A rename comes as `add\tdel\t\0old\0new\0`.
 */
export function parseNumstatZ(text) {
  const parts = String(text ?? "").split("\0");
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const head = parts[i];
    if (!head) continue;
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(head.replace(/^\n/, ""));
    if (!m) continue;
    let path = m[3];
    let old = null;
    if (path === "") {
      old = parts[i + 1] ?? "";
      path = parts[i + 2] ?? "";
      i += 2;
    }
    const binary = m[1] === "-";
    out.push({ path, old, add: binary ? 0 : Number(m[1]), del: binary ? 0 : Number(m[2]), binary });
  }
  return out;
}

/** `git diff --numstat` of /dev/null against one new file, as {add, binary}. */
export function parseNewFileStat(line) {
  const m = /^(-|\d+)\t(-|\d+)\t/.exec(String(line ?? ""));
  if (!m) return { add: 0, binary: false };
  return { add: m[1] === "-" ? 0 : Number(m[1]), binary: m[1] === "-" };
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/;

/**
 * One file's patch as rows for the viewer:
 * { kind: "hunk" | "ctx" | "add" | "del" | "note", old, new, text }.
 * Stops at `cap` rows and says how many lines were left out.
 */
export function parseDiff(patch, cap = MAX_LINES) {
  const rows = [];
  let oldNo = 0;
  let newNo = 0;
  let inHunk = false;
  let left = 0;
  let binary = false;
  const lines = String(patch ?? "").split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  for (const line of lines) {
    if (!inHunk || line.startsWith("diff --git ")) {
      if (line.startsWith("Binary files ") || line.startsWith("GIT binary patch")) binary = true;
      const h = HUNK.exec(line);
      if (!h) continue;
    }
    const h = line.startsWith("@@") ? HUNK.exec(line) : null;
    if (h) {
      inHunk = true;
      oldNo = Number(h[1]);
      newNo = Number(h[3]);
      if (rows.length >= cap) { left += 1; continue; }
      rows.push({ kind: "hunk", old: null, new: null, text: line, at: h[5] ?? "" });
      continue;
    }
    const mark = line.charAt(0);
    const body = line.slice(1).replace(/\t/g, "  ");
    let row = null;
    if (mark === " ") { row = { kind: "ctx", old: oldNo, new: newNo, text: body }; oldNo += 1; newNo += 1; }
    else if (mark === "-") { row = { kind: "del", old: oldNo, new: null, text: body }; oldNo += 1; }
    else if (mark === "+") { row = { kind: "add", old: null, new: newNo, text: body }; newNo += 1; }
    else if (mark === "\\") row = { kind: "note", old: null, new: null, text: "No newline at the end of the file" };
    else if (line === "") { row = { kind: "ctx", old: oldNo, new: newNo, text: "" }; oldNo += 1; newNo += 1; }
    if (!row) continue;
    if (rows.length >= cap) { left += 1; continue; }
    rows.push(row);
  }
  return { rows, left, binary };
}

/** Where a comment points, as the agent reads it: `path:12`. */
export function place(c) {
  const where = `${c.path}:${c.line}`;
  return c.side === "old" ? `${where} (line before the change)` : where;
}

/** One comment as a line of the message. */
export function commentLine(c) {
  const from = c.source && c.source.startsWith("commit ") ? ` (in ${c.source})` : "";
  return `${place(c)}${from}: ${String(c.text ?? "").replace(/\s+/g, " ").trim()}`;
}

/** Comments in file order, then line order. */
export function sortComments(list) {
  return list.slice().sort((a, b) => (a.path === b.path ? a.line - b.line || (a.at ?? 0) - (b.at ?? 0) : a.path < b.path ? -1 : 1));
}

/** The message the agent gets for a review. */
export function reviewMessage(branch, comments) {
  const lines = [`Review comments on ${branch || "this branch"}:`];
  for (const c of sortComments(comments)) lines.push(commentLine(c));
  return lines.join("\n");
}

/** The message the agent gets for one GitHub review thread. */
export function threadMessage(pr, t) {
  const where = t.path ? `${t.path}${t.line ? `:${t.line}` : ""}` : "";
  const first = `GitHub review comment on PR #${pr.number}${where ? `, ${where}` : ""}, from ${t.author}:`;
  return [first, cleanBody(t.body, 3000), t.url ?? pr.url].filter(Boolean).join("\n");
}

const ENTITIES = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": "\"", "&#39;": "'", "&nbsp;": " " };

/**
 * A GitHub comment body as plain text on one line: HTML comments and
 * folded details go, an image badge keeps its alt text, markdown marks go.
 */
export function cleanBody(body, n = 280) {
  let s = String(body ?? "");
  s = s.replace(/<!--[\s\S]*?-->/g, " ");
  s = s.replace(/<details[\s\S]*?<\/details>/gi, " ");
  s = s.replace(/<img[^>]*\balt="([^"]*)"[^>]*>/gi, " $1 ");
  s = s.replace(/<[^>]+>/g, " ");
  // A heading or paragraph that ends without a stop gets one before the next.
  s = s.replace(/([^\s.!?:;,])[ \t]*\n[ \t]*\n\s*/g, "$1. ");
  s = s.replace(/```[\s\S]*?```/g, " [code] ");
  s = s.replace(/\*\*|__|`/g, "");
  s = s.replace(/^#+\s*/gm, "");
  s = s.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
  s = s.replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (m) => ENTITIES[m] ?? m);
  s = s.replace(/\s+/g, " ").trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

/** A path cut from the left so its end shows: `…/assess/quotes.tsx`. */
export function tailPath(path, n) {
  const s = String(path ?? "");
  if (s.length <= n) return s;
  const parts = s.split("/");
  let out = parts.pop() ?? "";
  while (parts.length && out.length + parts[parts.length - 1].length + 2 <= n) out = `${parts.pop()}/${out}`;
  return out.length >= s.length ? s : `…/${out}`;
}
