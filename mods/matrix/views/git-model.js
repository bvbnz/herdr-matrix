// The git panel's arithmetic, kept free of the UI so it can be tested on its
// own: the commit log and its lanes, ref labels, CI counts and pull request
// stacks.

const US = "\x1f";

/** `git log --format=%H%x1f%P%x1f%D%x1f%s%x1f%an%x1f%ct` as commits. */
export function parseLog(text) {
  const out = [];
  for (const line of String(text ?? "").split("\n")) {
    if (!line.includes(US)) continue;
    const [sha, parents, refs, subject, author, ct] = line.split(US);
    out.push({
      sha,
      parents: parents ? parents.split(" ").filter(Boolean) : [],
      refs: parseRefs(refs),
      subject: subject ?? "",
      author: author ?? "",
      at: Number(ct) * 1000 || 0,
    });
  }
  return out;
}

/**
 * `%D` as labels: `HEAD -> main, origin/main, tag: v1` gives
 * [{name: "main", kind: "head"}, {name: "origin/main", kind: "remote"}, {name: "v1", kind: "tag"}].
 * `origin/HEAD` and a detached `HEAD` are left out.
 */
export function parseRefs(d) {
  const out = [];
  for (const raw of String(d ?? "").split(", ")) {
    const r = raw.trim();
    if (!r) continue;
    if (r.startsWith("HEAD -> ")) out.push({ name: r.slice(8), kind: "head" });
    else if (r === "HEAD") out.push({ name: "HEAD", kind: "detached" });
    else if (r.startsWith("tag: ")) out.push({ name: r.slice(5), kind: "tag" });
    else if (/\/HEAD$/.test(r)) continue;
    else if (r.includes("/")) out.push({ name: r, kind: "maybe-remote" });
    else out.push({ name: r, kind: "branch" });
  }
  return out;
}

/** Marks which `maybe-remote` labels are remote branches, given the remotes' names. */
export function settleRefs(commits, remotes) {
  const set = new Set(remotes);
  for (const c of commits) {
    for (const r of c.refs) {
      if (r.kind !== "maybe-remote") continue;
      r.kind = set.has(r.name.split("/")[0]) ? "remote" : "branch";
    }
  }
  return commits;
}

/**
 * Lanes for a topo-ordered log. Each row gets the commit's lane, the lanes
 * that run into the row from above, the lanes that leave it below, and the
 * sideways joins at the row's middle (a merge's second parent, or branches
 * that meet at their fork point). Colours are slot numbers, given out as
 * lanes open.
 */
export function layoutGraph(commits) {
  const lanes = []; // sha each lane waits for, or null
  const colour = []; // colour slot of each lane
  let nextColour = 0;
  let width = 0;
  const rows = [];
  const open = (j) => { colour[j] = nextColour++; };
  for (const c of commits) {
    const top = lanes.map((s) => s !== null && s !== undefined);
    const topColour = colour.slice();
    const waiting = [];
    lanes.forEach((s, j) => { if (s === c.sha) waiting.push(j); });
    let lane;
    if (waiting.length) lane = waiting[0];
    else {
      lane = lanes.findIndex((s) => s === null || s === undefined);
      if (lane < 0) lane = lanes.length;
      lanes[lane] = null;
      open(lane);
    }
    const joins = [];
    for (const j of waiting) {
      if (j === lane) continue;
      joins.push({ from: j, to: lane, colour: colour[j] });
      lanes[j] = null;
    }
    const [first, ...rest] = c.parents;
    lanes[lane] = first ?? null;
    for (const p of rest) {
      let k = lanes.findIndex((s) => s === p);
      if (k < 0) {
        k = lanes.findIndex((s, j) => (s === null || s === undefined) && j !== lane);
        if (k < 0) k = lanes.length;
        lanes[k] = p;
        open(k);
      }
      joins.push({ from: lane, to: k, colour: colour[k] });
    }
    while (lanes.length && (lanes[lanes.length - 1] === null || lanes[lanes.length - 1] === undefined)) lanes.pop();
    const bottom = lanes.map((s) => s !== null && s !== undefined);
    const row = {
      lane,
      colour: colour[lane],
      merge: c.parents.length > 1,
      top: top.map((on, j) => (on ? topColour[j] : -1)),
      bottom: bottom.map((on, j) => (on ? colour[j] : -1)),
      joins,
    };
    width = Math.max(width, row.top.length, row.bottom.length, lane + 1, ...joins.map((x) => Math.max(x.from, x.to) + 1));
    rows.push(row);
  }
  return { rows, width };
}

/**
 * A statusCheckRollup as counts: passing, failing, running, and skipped or
 * neutral checks that count as neither.
 */
export function ciCounts(rollup) {
  const n = { pass: 0, fail: 0, run: 0, skip: 0 };
  for (const c of rollup ?? []) {
    if (c.__typename === "StatusContext" || (c.state && !c.status)) {
      const s = String(c.state ?? "").toUpperCase();
      if (s === "SUCCESS") n.pass += 1;
      else if (s === "FAILURE" || s === "ERROR") n.fail += 1;
      else n.run += 1;
      continue;
    }
    const status = String(c.status ?? "").toUpperCase();
    if (status && status !== "COMPLETED") {
      n.run += 1;
      continue;
    }
    const k = String(c.conclusion ?? "").toUpperCase();
    if (k === "SUCCESS") n.pass += 1;
    else if (k === "SKIPPED" || k === "NEUTRAL" || k === "STALE") n.skip += 1;
    else if (k === "") n.run += 1;
    else n.fail += 1;
  }
  return n;
}

/**
 * Pull requests as stacks. A PR whose base is another open PR's head sits
 * under it, unless that head is the default branch (`trunk`). Children sit
 * one step in from their root. A straight chain stays at that step, and
 * each sibling after the first starts one step deeper, so an eight-long
 * chain still fits a narrow panel.
 *
 * Returns groups, newest first: { root, size, rows: [{ pr, depth, parent,
 * last }] } where `parent` is the PR it is stacked on and `last` says no
 * PR in its chain follows it.
 */
export function stackPulls(prs, trunk) {
  // The default branch is never a stack's parent, even when a PR merges it
  // somewhere else (a release PR from main, say).
  const trunks = new Set(["main", "master", trunk].filter(Boolean));
  const byHead = new Map();
  for (const p of prs) if (!trunks.has(p.headRefName)) byHead.set(p.headRefName, p);
  const kids = new Map();
  const roots = [];
  for (const p of prs) {
    const parent = p.baseRefName !== p.headRefName ? byHead.get(p.baseRefName) : undefined;
    if (parent && parent !== p) {
      if (!kids.has(parent.number)) kids.set(parent.number, []);
      kids.get(parent.number).push(p);
    } else roots.push(p);
  }
  // A loop of bases (A on B, B on A) leaves PRs nobody reaches: show them as roots.
  const seen = new Set();
  const groups = [];
  const walk = (p, depth, parent, rows) => {
    if (seen.has(p.number)) return;
    seen.add(p.number);
    const children = (kids.get(p.number) ?? []).slice().sort((a, b) => a.number - b.number);
    rows.push({ pr: p, depth, parent, last: children.length === 0 });
    children.forEach((k, i) => walk(k, Math.max(1, depth) + (i > 0 ? 1 : 0), p, rows));
  };
  const newest = (p) => {
    let best = p.number;
    for (const k of kids.get(p.number) ?? []) best = Math.max(best, newest(k));
    return best;
  };
  const ordered = roots.slice().sort((a, b) => newest(b) - newest(a));
  for (const r of ordered) {
    const rows = [];
    walk(r, 0, null, rows);
    groups.push({ root: r, size: rows.length, rows });
  }
  for (const p of prs) {
    if (seen.has(p.number)) continue;
    const rows = [];
    walk(p, 0, null, rows);
    groups.push({ root: p, size: rows.length, rows });
  }
  return groups;
}

/** A review decision as words and a tone: approved, changes, required. */
export function reviewState(decision) {
  switch (decision) {
    case "APPROVED": return { word: "Approved", tone: "ok" };
    case "CHANGES_REQUESTED": return { word: "Changes requested", tone: "warn" };
    case "REVIEW_REQUIRED": return { word: "Review required", tone: "dim" };
    default: return null;
  }
}

/** Why `gh` failed, as one of: missing, signed-out, no-github, other. */
export function ghTrouble(err, stderr) {
  const text = `${err ?? ""} ${stderr ?? ""}`.toLowerCase();
  if (/not found|no such file|cannot start|could not start|failed to start|enoent|not installed/.test(text) && !/no pull requests found/.test(text)) return "missing";
  if (/no git remotes|none of the git remotes|not a github|could not determine|no github remote|unable to determine/.test(text)) return "no-github";
  if (/gh auth login|not logged in|authentication|http 401|bad credentials/.test(text)) return "signed-out";
  return "other";
}
