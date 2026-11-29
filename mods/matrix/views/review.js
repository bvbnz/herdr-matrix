// The review panel: read the focused repo's changes, comment on lines, and
// send the comments to the agent as one message. Unresolved review threads
// on the branch's pull request show here too, and each one can go to the
// agent the same way. It only reads git and GitHub: it never commits,
// pushes, checks out or deletes anything.

import { div } from "gpui-kit";
import { h_flex, v_flex, v_virtual_list, Scrollbar, InputState, VirtualListScrollHandle } from "gpui-base";
import { exec, checking, readTextFile, writeTextFile } from "herdr";
import { createHash } from "crypto";
import { C, FONT } from "../kit/theme.js";
import { attach, detach, dataDir } from "../kit/store.js";
import { title, tag, icon, spinner, empty, scroll, link, Arm, field, button } from "../kit/ui.js";
import { cut, plural } from "../kit/format.js";
import { openUrl } from "../kit/platform.js";
import {
  parseNumstatZ, parseNewFileStat, parseDiff, reviewMessage, threadMessage, cleanBody, tailPath, sortComments, MAX_LINES,
} from "./review-model.js";
import { ghTrouble, reviewState } from "./git-model.js";
import {
  RepoFollow, git, gh, agentChoices, chosen, agentPicker, agentName, sendTo, isShown, quiet, countLabel, armButton, noRepoHint,
} from "./git-repo.js";

const FILES_MS = 20_000;
const GITHUB_MS = 90_000;
const MAX_FILES = 300;
const MAX_NEW = 200; // untracked files counted line by line
const LINE_H = 18;
const HUNK_H = 22;
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const SOURCES = [["work", "Uncommitted"], ["branch", "This branch"], ["commit", "One commit"]];
const PR_FIELDS = "number,url,title,state,reviewDecision,reviews,baseRefName,headRefName";
const THREADS_QUERY = `query($owner: String!, $repo: String!, $n: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $n) {
      reviewThreads(first: 100) {
        nodes { isResolved isOutdated path line originalLine comments(first: 1) { nodes { author { login } body url } } }
      }
    }
  }
}`;

const TINT = { add: "#00ff4117", del: C.redWash, hunk: "#06180d" };
const INK = { add: "#9dffbb", del: "#ff9a90", ctx: "#d6e6da", hunk: C.dim, note: C.dim };
const REVIEW_WORDS = { APPROVED: "approved", CHANGES_REQUESTED: "asked for changes", COMMENTED: "commented", DISMISSED: "was dismissed" };

function firstLine(text) {
  return String(text ?? "").trim().split("\n").filter(Boolean).pop() ?? "";
}

const norm = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

/** Text broken into lines of at most n characters, at spaces where it can. */
function wrap(text, n) {
  const out = [];
  let rest = String(text ?? "");
  while (rest.length > n) {
    let at = rest.lastIndexOf(" ", n);
    if (at < n / 2) at = n;
    out.push(rest.slice(0, at));
    rest = rest.slice(at).replace(/^ /, "");
  }
  out.push(rest);
  return out;
}

let serial = 0;
function newId() {
  serial += 1;
  return `${Date.now().toString(36)}${serial.toString(36)}`;
}

export default class Review {
  init(props, cx) {
    this.viewName = props?.view ?? "review";
    this.repo = new RepoFollow();
    this.arm = new Arm();
    this.pick = null;
    this.size = { width: 420, height: 800 };
    this.source = "work";
    this.input = InputState.new({ placeholder: "Write a comment, then press Enter" });
    this.input.on("submit", (_e, cx) => { this.saveEdit(cx); cx.notify(); });
    this.listScroll = VirtualListScrollHandle.new();
    this.dirMade = false;
    this.reset();
    attach(this, cx);
    if (checking()) return;
    cx.timer.every(1000, (cx) => this.tick(cx));
    this.tick(cx);
  }

  close() {
    detach(this);
  }

  /** Everything that belongs to one repo. */
  reset() {
    this.files = null;
    this.filesError = null;
    this.filesAt = 0;
    this.filesBusy = false;
    this.base = null; // { name, ref, mb, from: "pr" | "default" }
    this.commits = null;
    this.commit = null;
    this.picking = false;
    this.file = null;
    this.diff = null;
    this.items = [];
    this.sizes = [];
    this.wantLine = null;
    this.comments = [];
    this.saved = { path: null, text: null };
    this.edit = null; // { id, where: "diff" | "list", path, side, line, code }
    this.note = null; // { text, colour }
    this.gh = { state: "unknown" };
    this.ghAt = 0;
  }

  tick(cx) {
    // Hidden, the panel neither follows the focus nor reads anything.
    if (!isShown(this.viewName)) return;
    this.repo.tick(cx, (cx) => {
      this.reset();
      this.onRepo(cx);
    });
    if (!this.repo.root) return;
    const now = Date.now();
    if (!this.filesBusy && now - this.filesAt >= FILES_MS) this.autoFiles(cx);
    if (!this.gh.loading && now - this.ghAt >= GITHUB_MS) this.loadGithub(cx);
  }

  /**
   * The timed refresh. Uncommitted changes are read again each time; a
   * branch only when its last commit moved (its diff can be large); one
   * commit never changes.
   */
  autoFiles(cx) {
    this.filesAt = Date.now();
    if (this.source === "work") {
      this.loadFiles(cx);
      return;
    }
    if (this.source !== "branch") return;
    const root = this.repo.root;
    cx.spawn(async (cx) => {
      const head = await git(root, ["rev-parse", "HEAD"], 5000);
      if (root === this.repo.root && head.ok && head.out.trim() !== this.filesHead) this.loadFiles(cx);
    });
  }

  onRepo(cx) {
    if (!this.repo.root) return;
    cx.spawn(async (cx) => {
      await this.loadComments();
      cx.notify();
    });
    this.loadFiles(cx);
    this.loadGithub(cx);
  }

  refreshAll(cx) {
    this.base = null;
    this.commits = null;
    this.loadFiles(cx);
    this.loadGithub(cx);
    if (this.source === "commit") this.loadCommits(cx);
    cx.notify();
  }

  // ---------------------------------------------------------------------------
  // Reading the changes
  // ---------------------------------------------------------------------------

  sourceLabel() {
    if (this.source === "branch") return "branch";
    if (this.source === "commit") return this.commit ? `commit ${this.commit.slice(0, 7)}` : "commit";
    return "uncommitted";
  }

  async findBase(root) {
    let name = null;
    let from = "default";
    const pr = await gh(root, ["pr", "view", "--json", "baseRefName"], 20_000);
    if (pr.ok) {
      try {
        name = JSON.parse(pr.out).baseRefName || null;
        if (name) from = "pr";
      } catch (_e) { name = null; }
    }
    if (!name) name = await this.repo.trunk();
    if (!name) return null;
    const remote = await git(root, ["rev-parse", "--verify", "-q", `refs/remotes/origin/${name}`]);
    const ref = remote.ok ? `origin/${name}` : name;
    const mb = await git(root, ["merge-base", "HEAD", ref]);
    return { name, ref, mb: mb.ok ? mb.out.trim() : null, from };
  }

  /** What the chosen source compares: [from, to] for git diff, or null for one root commit. */
  range() {
    if (this.source === "branch") return this.base?.mb ? [this.base.mb, "HEAD"] : null;
    if (this.source === "commit") return this.commit ? (this.commitRoot ? null : [`${this.commit}^`, this.commit]) : null;
    return [this.headless ? EMPTY_TREE : "HEAD"];
  }

  async readFiles(root, source, commit) {
    if (source === "work") {
      let d = await git(root, ["diff", "HEAD", "--numstat", "-z", "-M"]);
      this.headless = false;
      if (!d.ok && /ambiguous argument 'HEAD'|unknown revision|bad revision/i.test(d.err)) {
        this.headless = true;
        d = await git(root, ["diff", EMPTY_TREE, "--numstat", "-z", "-M"]);
      }
      if (!d.ok) return { error: firstLine(d.err) || "git diff stopped without output." };
      const files = parseNumstatZ(d.out);
      const u = await git(root, ["ls-files", "--others", "--exclude-standard", "-z"]);
      const fresh = u.ok ? u.out.split("\0").filter(Boolean) : [];
      const counted = fresh.slice(0, MAX_NEW);
      const stats = new Map();
      if (counted.length) {
        try {
          const r = await exec("sh", ["-c", 'for f in "$@"; do git diff --no-index --numstat -- /dev/null "$f"; done', "sh", ...counted],
            { cwd: root, timeout: 30_000 });
          for (const line of r.stdout.split("\n")) {
            const at = line.indexOf(" => ");
            if (at > 0) stats.set(line.slice(at + 4), parseNewFileStat(line));
          }
        } catch (_e) { /* the counts stay empty */ }
      }
      for (const path of fresh) {
        const s = stats.get(path) ?? { add: 0, binary: false };
        files.push({ path, old: null, add: s.add, del: 0, binary: s.binary, untracked: true, counted: stats.has(path) });
      }
      return { files };
    }
    if (source === "branch") {
      if (!this.base) this.base = await this.findBase(root);
      if (!this.base) return { error: "This repo has no main or master branch and no pull request, so there is no base to compare with." };
      if (!this.base.mb) return { error: `Git found no common commit with ${this.base.ref}.` };
      const head = await git(root, ["rev-parse", "HEAD"], 5000);
      this.filesHead = head.ok ? head.out.trim() : null;
      const d = await git(root, ["diff", "--numstat", "-z", "-M", this.base.mb, "HEAD"]);
      return d.ok ? { files: parseNumstatZ(d.out) } : { error: firstLine(d.err) };
    }
    if (!commit) return { files: [] };
    const parent = await git(root, ["rev-parse", "--verify", "-q", `${commit}^`]);
    this.commitRoot = !parent.ok;
    const d = parent.ok
      ? await git(root, ["diff", "--numstat", "-z", "-M", `${commit}^`, commit])
      : await git(root, ["show", "--numstat", "-z", "--format=", commit]);
    return d.ok ? { files: parseNumstatZ(d.out) } : { error: firstLine(d.err) };
  }

  loadFiles(cx) {
    const root = this.repo.root;
    if (!root) return;
    const source = this.source;
    const commit = this.commit;
    this.filesBusy = true;
    this.filesAt = Date.now();
    cx.spawn(async (cx) => {
      let res;
      try {
        res = await this.readFiles(root, source, commit);
      } catch (e) {
        res = { error: String(e?.message ?? e) };
      }
      this.filesBusy = false;
      if (root !== this.repo.root || source !== this.source || commit !== this.commit) return;
      if (res.error) {
        this.filesError = res.error;
        this.files = this.files ?? [];
      } else {
        const before = this.files;
        this.files = res.files;
        this.filesError = null;
        if (this.file) {
          const was = before?.find((f) => f.path === this.file);
          const now = res.files.find((f) => f.path === this.file);
          if (now && (!was || was.add !== now.add || was.del !== now.del)) this.loadDiff(cx, this.file, true);
        }
      }
      cx.notify();
    });
    cx.notify();
  }

  loadCommits(cx) {
    const root = this.repo.root;
    cx.spawn(async (cx) => {
      const r = await git(root, ["log", "-n", "30", "--format=%H%x1f%s%x1f%an%x1f%ct"]);
      if (root !== this.repo.root) return;
      this.commits = r.ok
        ? r.out.split("\n").filter(Boolean).map((l) => {
          const [sha, subject, author, ct] = l.split("\x1f");
          return { sha, subject, author, at: Number(ct) * 1000 };
        })
        : [];
      cx.notify();
    });
  }

  diffArgs(f) {
    const paths = f.old ? [f.old, f.path] : [f.path];
    if (f.untracked) return ["diff", "--no-index", "--", "/dev/null", f.path];
    if (this.source === "commit" && this.commitRoot) return ["show", "--format=", this.commit, "--", f.path];
    const range = this.range() ?? ["HEAD"];
    return ["diff", "-M", ...range, "--", ...paths];
  }

  openFile(path, cx, at = null) {
    const f = this.files?.find((x) => x.path === path);
    if (!f) {
      this.note = { text: `${path} has no changes in this view. To see it, choose the changes it was written on.`, colour: C.amber };
      cx.notify();
      return;
    }
    if (this.edit?.where === "list") this.edit = null;
    this.file = path;
    this.wantLine = at;
    this.loadDiff(cx, path, false);
    cx.notify();
  }

  closeFile(cx) {
    this.file = null;
    this.diff = null;
    if (this.edit?.where === "diff") this.edit = null;
    this.items = [];
    this.sizes = [];
    cx.notify();
  }

  loadDiff(cx, path, keep) {
    const f = this.files?.find((x) => x.path === path);
    if (!f) return;
    const root = this.repo.root;
    if (!keep || !this.diff) {
      this.diff = { path, rows: [], left: 0, binary: false, loading: true };
      this.buildItems();
    }
    const args = this.diffArgs(f);
    cx.spawn(async (cx) => {
      const r = await git(root, args, 30_000);
      if (root !== this.repo.root || this.file !== path) return;
      if (!r.out && r.code !== 0 && r.code !== 1) this.diff = { path, rows: [], left: 0, binary: false, error: firstLine(r.err) };
      else this.diff = { path, ...parseDiff(r.out, MAX_LINES), loading: false };
      this.buildItems();
      if (this.wantLine) {
        const at = this.wantLine;
        this.wantLine = null;
        const idx = this.items.findIndex((it) => it.kind === "line" && (at.side === "old" ? it.row.old === at.line && it.row.kind === "del" : it.row.new === at.line));
        if (idx >= 0) this.listScroll.scroll_to_item(idx, "center");
      }
      cx.notify();
    });
  }

  // ---------------------------------------------------------------------------
  // Comments
  // ---------------------------------------------------------------------------

  storePath(root) {
    return `${dataDir()}/review-${String(createHash("sha1").update(root).digest("hex")).slice(0, 12)}.json`;
  }

  async loadComments() {
    const root = this.repo.root;
    const path = this.storePath(root);
    let text = null;
    try {
      text = await readTextFile(path);
    } catch (_e) { text = null; }
    if (root !== this.repo.root) return;
    this.saved = { path, text };
    try {
      const data = text ? JSON.parse(text) : null;
      this.comments = Array.isArray(data?.comments) ? data.comments : [];
    } catch (_e) {
      this.comments = [];
    }
    if (this.diff) this.buildItems();
  }

  persist(cx) {
    const root = this.repo.root;
    if (!root) return;
    const path = this.storePath(root);
    const text = `${JSON.stringify({ repo: root, comments: this.comments }, null, 1)}\n`;
    const expected = this.saved.path === path ? this.saved.text : null;
    cx.spawn(async (cx) => {
      if (!this.dirMade) {
        try { await exec("mkdir", ["-p", dataDir()], { timeout: 5000 }); } catch (_e) { /* the write says */ }
        this.dirMade = true;
      }
      try {
        await writeTextFile(path, text, expected);
        this.saved = { path, text };
      } catch (_e) {
        // Another copy of the panel wrote the file first: write over what is there now.
        try {
          const now = await readTextFile(path);
          await writeTextFile(path, text, now);
          this.saved = { path, text };
        } catch (e2) {
          this.note = { text: `The comments weren't saved: ${firstLine(String(e2?.message ?? e2))}`, colour: C.red };
          cx.notify();
        }
      }
    });
  }

  startEdit(edit, text, cx) {
    const same = this.edit && this.edit.where === edit.where && this.edit.id === edit.id && this.edit.path === edit.path
      && this.edit.side === edit.side && this.edit.line === edit.line;
    if (!same) {
      this.edit = edit;
      this.input.set_value(text);
      if (this.diff) this.buildItems();
    }
    cx.notify();
    // Focus once the field is drawn.
    cx.timer.after(60, () => this.input.focus());
  }

  saveEdit(cx) {
    const e = this.edit;
    if (!e) return;
    const text = this.input.value().trim();
    if (text) {
      const old = e.id ? this.comments.find((c) => c.id === e.id) : null;
      if (old) {
        old.text = text;
        old.at = Date.now();
      } else {
        this.comments.push({ id: newId(), path: e.path, side: e.side, line: e.line, code: e.code, text, source: this.sourceLabel(), at: Date.now() });
      }
      this.persist(cx);
    }
    this.edit = null;
    this.input.set_value("");
    if (this.diff) this.buildItems();
  }

  cancelEdit() {
    this.edit = null;
    this.input.set_value("");
    if (this.diff) this.buildItems();
  }

  removeComment(id, cx) {
    this.comments = this.comments.filter((c) => c.id !== id);
    if (this.edit?.id === id) this.cancelEdit();
    else if (this.diff) this.buildItems();
    this.persist(cx);
  }

  onItem(key, cx) {
    if (key.startsWith("l:")) {
      const row = this.diff?.rows[Number(key.slice(2))];
      if (!row || row.kind === "note" || row.kind === "hunk") return;
      const side = row.kind === "del" ? "old" : "new";
      this.startEdit({ id: null, where: "diff", path: this.diff.path, side, line: side === "old" ? row.old : row.new, code: row.text }, "", cx);
    } else if (key.startsWith("c:")) {
      const c = this.comments.find((x) => x.id === key.slice(2));
      if (c) this.startEdit({ id: c.id, where: "diff", path: c.path, side: c.side, line: c.line, code: c.code }, c.text, cx);
    } else if (key === "edit") {
      this.input.focus();
    }
  }

  // ---------------------------------------------------------------------------
  // Sending
  // ---------------------------------------------------------------------------

  send(text, what, cx, after) {
    const choices = agentChoices(this.repo.root);
    const address = chosen(choices, this.pick);
    if (!address) return;
    const who = agentName(address);
    this.note = { text: `Sending ${what} to ${who}…`, colour: C.pale };
    cx.spawn(async (cx) => {
      const err = await sendTo(address, text);
      this.note = err
        ? { text: `The message didn't reach ${who}: ${err}`, colour: C.red }
        : { text: `Sent ${what} to ${who} at ${clock(new Date())}.`, colour: C.green };
      if (!err && after) after();
      cx.notify();
    });
  }

  // ---------------------------------------------------------------------------
  // GitHub
  // ---------------------------------------------------------------------------

  loadGithub(cx) {
    const root = this.repo.root;
    if (!root) return;
    this.ghAt = Date.now();
    this.gh = { ...this.gh, loading: true };
    cx.spawn(async (cx) => {
      const next = await this.readGithub(root);
      if (root !== this.repo.root) return;
      this.gh = next;
      cx.notify();
    });
  }

  async readGithub(root) {
    const r = await gh(root, ["pr", "view", "--json", PR_FIELDS]);
    if (!r.ok) {
      if (r.missing) return { state: "trouble", trouble: "missing" };
      if (/no pull requests? found|no open pull requests/i.test(r.err)) return { state: "none" };
      return { state: "trouble", trouble: ghTrouble("", r.err), error: firstLine(r.err) };
    }
    let pr;
    try {
      pr = JSON.parse(r.out);
    } catch (_e) {
      return { state: "trouble", trouble: "other", error: "GitHub sent an answer the panel can't read." };
    }
    const m = /github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(pr.url ?? "");
    let threads = [];
    let partial = false;
    if (m) {
      const t = await gh(root, ["api", "graphql", "-f", `query=${THREADS_QUERY}`, "-F", `owner=${m[1]}`, "-F", `repo=${m[2]}`, "-F", `n=${pr.number}`]);
      let nodes = null;
      try {
        nodes = t.ok ? JSON.parse(t.out)?.data?.repository?.pullRequest?.reviewThreads?.nodes : null;
      } catch (_e) { nodes = null; }
      if (nodes) {
        threads = nodes.filter((n) => !n.isResolved).map((n) => {
          const c = n.comments?.nodes?.[0] ?? {};
          return { path: n.path, line: n.line ?? n.originalLine, outdated: n.isOutdated, author: c.author?.login ?? "someone", body: c.body ?? "", url: c.url };
        });
      } else {
        // Without GraphQL, the REST list has every first comment but not which are resolved.
        const rest = await gh(root, ["api", `repos/${m[1]}/${m[2]}/pulls/${pr.number}/comments`, "--paginate",
          "--jq", ".[] | select(.in_reply_to_id == null) | {path, line, original_line, user: .user.login, body, html_url}"]);
        if (rest.ok) {
          partial = true;
          for (const line of rest.out.split("\n")) {
            if (!line.trim()) continue;
            try {
              const c = JSON.parse(line);
              threads.push({ path: c.path, line: c.line ?? c.original_line, outdated: c.line === null, author: c.user ?? "someone", body: c.body ?? "", url: c.html_url });
            } catch (_e) { /* skip a line it can't read */ }
          }
        }
      }
    }
    const latest = new Map();
    for (const rv of pr.reviews ?? []) if (rv.author?.login) latest.set(rv.author.login, rv.state);
    const reviewers = [...latest.entries()].map(([who, st]) => `${who} ${REVIEW_WORDS[st] ?? st.toLowerCase()}`);
    return { state: "ok", pr, threads, partial, reviewers };
  }

  // ---------------------------------------------------------------------------
  // The diff list
  // ---------------------------------------------------------------------------

  buildItems() {
    const d = this.diff;
    if (!d) {
      this.items = [];
      this.sizes = [];
      return;
    }
    const items = [];
    const mine = this.comments.filter((c) => c.path === d.path);
    const w = this.size.width;
    const textChars = Math.max(20, Math.floor((w - 110) / 6.4));
    const codeChars = Math.max(20, Math.floor((w - 28) / 6.1));
    const e = this.edit?.where === "diff" && this.edit.path === d.path ? this.edit : null;
    d.rows.forEach((row, idx) => {
      if (row.kind === "hunk") {
        items.push({ key: `h:${idx}`, kind: "hunk", row, h: HUNK_H });
        return;
      }
      items.push({ key: `l:${idx}`, kind: "line", row, h: LINE_H });
      if (row.kind === "note") return;
      const side = row.kind === "del" ? "old" : "new";
      const line = side === "old" ? row.old : row.new;
      for (const c of mine) {
        if (c.side !== side || c.line !== line || norm(c.code) !== norm(row.text)) continue;
        if (e && e.id === c.id) continue;
        const lines = wrap(c.text, textChars).length;
        items.push({ key: `c:${c.id}`, kind: "comment", c, h: 12 + lines * 16 });
      }
      if (e && e.side === side && e.line === line && norm(e.code) === norm(row.text)) {
        // The line is cut off in its row: show it whole above the field.
        const code = row.text.length > Math.floor((w - 96) / 6.35) ? wrap(row.text, codeChars).slice(0, 4) : [];
        items.push({ key: "edit", kind: "edit", code, h: 46 + code.length * 15 });
      }
    });
    if (d.left) items.push({ key: "more", kind: "more", h: 44 });
    this.items = items;
    this.sizes = items.map((x) => x.h);
  }

  num(n) {
    return h_flex().w(30).flex_none().justify_end().pr(4).font_family(FONT.mono).text_size(9.5).text_color(C.dim).child(n ? String(n) : "");
  }

  diffItem(it, w) {
    if (it.kind === "hunk") {
      return h_flex().h(HUNK_H).w_full().px(8).items_center().bg(TINT.hunk).border_t_1().border_color(C.line)
        .child(div().min_w(0).truncate().font_family(FONT.mono).text_size(10).text_color(C.dim).child(it.row.text));
    }
    if (it.kind === "line") {
      const r = it.row;
      const e = this.edit?.where === "diff" ? this.edit : null;
      const on = e && (r.kind === "del" ? e.side === "old" && e.line === r.old : e.side === "new" && e.line === r.new) && norm(e.code) === norm(r.text);
      const has = this.commentCountAt(r) > 0;
      return h_flex().h(LINE_H).w_full().items_center().bg(on ? C.selected : TINT[r.kind] ?? C.clear).hover((s) => s.bg(C.hover))
        .child(this.num(r.old))
        .child(this.num(r.new))
        .child(div().w(12).flex_none().font_family(FONT.mono).text_size(10.5).text_color(has ? C.green : INK[r.kind] ?? C.white)
          .child(has ? "●" : r.kind === "add" ? "+" : r.kind === "del" ? "−" : ""))
        .child(div().flex_1().min_w(0).truncate().pr(8).font_family(FONT.mono).text_size(10.5).text_color(INK[r.kind] ?? C.white).child(r.text || " "));
    }
    if (it.kind === "comment") {
      const lines = wrap(it.c.text, Math.max(20, Math.floor((w - 110) / 6.4)));
      return v_flex().h(it.h).w_full().pl(72).pr(10).py(3).overflow_hidden()
        .child(v_flex().border_l_2().border_color(C.green).pl(8).py(2).bg(C.selected).rounded_r(3).hover((s) => s.bg(C.hover))
          .children(lines.map((l) => div().h(16).text_size(11.5).text_color(C.white).child(l))));
    }
    if (it.kind === "edit") {
      return v_flex().h(it.h).w_full().px(10).py(5).gap(3).bg(C.selected)
        .children(it.code.map((l) => div().h(15).truncate().font_family(FONT.mono).text_size(10).text_color(C.pale).child(l)))
        .child(field(this.input, { focused: true, h: 30 }));
    }
    return v_flex().h(it.h).w_full().px(12).justify_center()
      .child(quiet(`The diff stops at ${fmt(MAX_LINES)} lines. ${fmt(this.diff.left)} more ${this.diff.left === 1 ? "line isn't" : "lines aren't"} shown.`, C.amber));
  }

  commentCountAt(row) {
    if (!this.diff || row.kind === "note" || row.kind === "hunk") return 0;
    const side = row.kind === "del" ? "old" : "new";
    const line = side === "old" ? row.old : row.new;
    return this.comments.filter((c) => c.path === this.diff.path && c.side === side && c.line === line && norm(c.code) === norm(row.text)).length;
  }

  // ---------------------------------------------------------------------------
  // Drawing
  // ---------------------------------------------------------------------------

  chips(id, list, current, pick) {
    return h_flex().gap(4).children(list.map(([value, name]) => {
      const on = value === current;
      return h_flex().id(`${id}-${value}`).px(9).h(24).items_center().rounded(4)
        .border_1().border_color(on ? C.edgeHi : C.line).bg(on ? C.selected : C.black)
        .cursor_pointer().hover((s) => s.bg(C.hover))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { pick(value, cx); cx.notify(); })
        .child(div().font_family(FONT.mono).text_size(10.5).text_color(on ? C.green : C.pale).child(name.toUpperCase()));
    }));
  }

  setSource(value, cx) {
    if (value === this.source) {
      if (value === "commit") this.picking = !this.picking;
      return;
    }
    this.source = value;
    this.files = null;
    this.filesError = null;
    this.file = null;
    this.diff = null;
    if (this.edit?.where === "diff") this.edit = null;
    if (value === "commit") {
      this.picking = !this.commit;
      if (!this.commits) this.loadCommits(cx);
    }
    this.loadFiles(cx);
  }

  sourceSection() {
    const s = this.source;
    let detail;
    if (s === "work") detail = quiet("Changes since the last commit, with new files.");
    else if (s === "branch") {
      const b = this.base;
      detail = quiet(!b ? "Finding the branch's base…"
        : `Commits on ${this.repo.branch || "this branch"} since it left ${b.ref}${b.from === "pr" ? ", the pull request's base" : ""}.`);
    } else {
      const c = this.commits?.find((x) => x.sha === this.commit);
      detail = v_flex().gap(4)
        .child(h_flex().gap(6).items_center().min_w(0)
          .child(c ? div().flex_none().font_family(FONT.mono).text_size(10.5).text_color(C.mint).child(c.sha.slice(0, 7)) : quiet("No commit chosen."))
          .when(Boolean(c), (el) => el.child(div().min_w(0).flex_1().truncate().text_size(11.5).text_color(C.white).child(c.subject)))
          .child(link("rv-pick", this.picking ? "Close the list" : "Choose a commit", (_e, cx) => { this.picking = !this.picking; if (!this.commits) this.loadCommits(cx); cx.notify(); })))
        .when(this.picking, (el) => el.child(this.commitList()));
    }
    return v_flex().gap(6).pt(10)
      .child(countLabel("Changes to review"))
      .child(this.chips("rv-src", SOURCES, s, (v, cx) => this.setSource(v, cx)))
      .child(detail);
  }

  commitList() {
    if (!this.commits) return quiet("Reading the last 30 commits…");
    if (!this.commits.length) return quiet("This repo has no commits.");
    const now = Date.now();
    return v_flex().border_1().border_color(C.line).rounded(4).py(2).children(this.commits.map((c) => {
      const on = c.sha === this.commit;
      return h_flex().id(`rv-commit-${c.sha}`).h(24).px(6).gap(6).items_center().min_w(0).cursor_pointer()
        .bg(on ? C.selected : C.clear).hover((s) => s.bg(C.hover))
        .on_click((_e, cx) => {
          this.commit = c.sha;
          this.picking = false;
          this.files = null;
          this.file = null;
          this.diff = null;
          this.loadFiles(cx);
          cx.notify();
        })
        .child(div().flex_none().font_family(FONT.mono).text_size(10).text_color(on ? C.green : C.dim).child(c.sha.slice(0, 7)))
        .child(div().min_w(0).flex_1().truncate().text_size(11.5).text_color(C.white).child(c.subject))
        .child(div().flex_none().text_size(10).text_color(C.dim).child(ageOf(c.at, now)));
    }));
  }

  filesSection() {
    const files = this.files;
    const head = (n, add, del) => h_flex().pt(14).pb(4).gap(8).items_center()
      .child(countLabel("Files", n === undefined ? undefined : fmt(n)))
      .child(div().flex_1())
      .when(add !== undefined, (el) => el
        .child(div().font_family(FONT.mono).text_size(10.5).text_color(C.green).child(`+${fmt(add)}`))
        .child(div().font_family(FONT.mono).text_size(10.5).text_color(C.red).child(`−${fmt(del)}`)));
    if (this.filesError) return v_flex().child(head()).child(quiet(this.filesError, C.amber));
    if (this.source === "commit" && !this.commit) return v_flex().child(head()).child(quiet("Choose a commit to see its files."));
    if (files === null) return v_flex().child(head()).child(quiet("Reading the changes…"));
    if (!files.length) {
      const why = this.source === "work" ? "No uncommitted changes."
        : this.source === "branch" ? `No commits on this branch since it left ${this.base?.ref ?? "its base"}.`
          : this.commit ? "This commit changes no files." : "Choose a commit to see its files.";
      return v_flex().child(head(0)).child(quiet(why));
    }
    const add = files.reduce((n, f) => n + f.add, 0);
    const del = files.reduce((n, f) => n + f.del, 0);
    const room = Math.max(24, Math.floor((this.size.width - 150) / 6.6));
    const shown = files.slice(0, MAX_FILES);
    return v_flex()
      .child(head(files.length, add, del))
      .children(shown.map((f, i) => {
        const n = this.comments.filter((c) => c.path === f.path).length;
        const row = h_flex().id(`rv-file-${i}`).h(24).px(4).gap(6).items_center().min_w(0).rounded(3).cursor_pointer()
          .hover((s) => s.bg(C.hover))
          .on_click((_e, cx) => this.openFile(f.path, cx))
          .child(div().min_w(0).flex_1().truncate().font_family(FONT.mono).text_size(11).text_color(C.white).child(tailPath(f.path, room)))
          .when(Boolean(f.untracked), (el) => el.child(tag("New", C.mint)))
          .when(Boolean(f.old), (el) => el.child(tag("Renamed", C.pale)))
          .when(n > 0, (el) => el.child(h_flex().flex_none().gap(3).items_center().child(icon("review", 11, C.pale))
            .child(div().font_family(FONT.mono).text_size(10).text_color(C.white).child(String(n)))))
          .child(div().flex_none().w(76).flex().justify_end().gap(6).font_family(FONT.mono).text_size(10.5)
            .child(f.binary ? div().text_color(C.dim).child("binary")
              : h_flex().gap(6)
                .child(div().text_color(C.green).child(f.untracked && !f.counted ? "+?" : `+${f.add}`))
                .child(div().text_color(f.del ? C.red : C.faint).child(`−${f.del}`))));
        return f.old ? row.tooltip(`Renamed from ${f.old}`) : row;
      }))
      .when(files.length > MAX_FILES, (el) => el.child(quiet(`${fmt(files.length - MAX_FILES)} more files aren't listed. To see one of them, review a single commit.`)));
  }

  commentRow(c) {
    const editing = this.edit?.where === "list" && this.edit.id === c.id;
    const removeKey = `rm-${c.id}`;
    return v_flex().id(`rv-c-${c.id}`).gap(3).py(6).border_t_1().border_color(C.line)
      .child(h_flex().gap(8).items_center().min_w(0)
        .child(div().id(`rv-c-go-${c.id}`).min_w(0).flex_1().truncate().font_family(FONT.mono).text_size(10.5).text_color(C.mint)
          .cursor_pointer().hover((s) => s.text_color(C.white)).tooltip("Show this line in its file")
          .on_click((_e, cx) => this.openFile(c.path, cx, { side: c.side, line: c.line }))
          .child(`${tailPath(c.path, Math.max(20, Math.floor((this.size.width - 150) / 6.4)))}:${c.line}${c.side === "old" ? " (before)" : ""}`))
        .when(!editing, (el) => el
          .child(link(`rv-c-edit-${c.id}`, "Edit", (_e, cx) => this.startEdit({ id: c.id, where: "list", path: c.path, side: c.side, line: c.line, code: c.code }, c.text, cx), C.pale))
          .child(div().id(`rv-c-rm-${c.id}`).flex_none().text_size(11.5).text_color(this.arm.armed(removeKey) ? C.amber : C.pale).cursor_pointer()
            .hover((s) => s.text_color(C.amber))
            .on_click((_e, cx) => {
              if (this.arm.press(removeKey)) this.removeComment(c.id, cx);
              cx.notify();
              cx.timer.after(4100, (cx) => cx.notify());
            })
            .child(this.arm.armed(removeKey) ? "Click again to remove" : "Remove"))))
      .child(editing
        ? v_flex().gap(5)
          .child(field(this.input, { focused: true, h: 30 }))
          .child(h_flex().gap(6)
            .child(button("rv-list-save", "Save", (_e, cx) => { this.saveEdit(cx); cx.notify(); }, { kind: "primary", small: true }))
            .child(button("rv-list-cancel", "Cancel", (_e, cx) => { this.cancelEdit(); cx.notify(); }, { small: true })))
        : div().text_size(12).text_color(C.white).child(c.text));
  }

  commentsSection(choices) {
    const list = sortComments(this.comments);
    const box = v_flex().pt(14)
      .child(h_flex().pb(4).gap(8).items_center().child(countLabel("Your comments", list.length)));
    if (!list.length) return box.child(quiet("To comment on a line, open a file and click the line."));
    const message = reviewMessage(this.repo.branch, list);
    const room = Math.max(24, Math.floor((this.size.width - 46) / 6.1));
    const lines = message.split("\n").flatMap((l) => wrap(l, room));
    const canSend = choices.length > 0;
    return box
      .children(list.map((c) => this.commentRow(c)))
      .child(v_flex().gap(6).pt(10).border_t_1().border_color(C.line)
        .child(countLabel("The message"))
        .child(v_flex().gap(1).p(8).bg(C.glass).border_1().border_color(C.line).rounded(4)
          .children(lines.slice(0, 14).map((l, i) => div().font_family(FONT.mono).text_size(10).text_color(i === 0 ? C.mint : C.pale).child(l || " ")))
          .when(lines.length > 14, (el) => el.child(div().font_family(FONT.mono).text_size(10).text_color(C.dim).child(`and ${plural(lines.length - 14, "more line")}`))))
        .child(countLabel("Send to"))
        .child(agentPicker(this, "rv-agent", choices) ?? quiet("To send the review, start Claude Code in this repo."))
        .child(h_flex().gap(6).pt(2).items_center()
          .child(armButton(this.arm, "rv-send", "send-review", "Send review to agent", "Click again to send",
            (cx) => this.send(message, plural(list.length, "comment"), cx), { kind: "primary", disabled: !canSend }))
          .child(div().flex_1())
          .child(armButton(this.arm, "rv-clear", "clear-review", "Clear comments", "Click again to clear", (cx) => {
            this.comments = [];
            this.cancelEdit();
            this.persist(cx);
          }))));
  }

  /** Opens a page in the browser, and says so in the panel when it doesn't open. */
  openLink(url, cx) {
    cx.spawn(async (cx) => {
      if (!(await openUrl(url))) {
        this.note = { text: `The link didn't open. To see the page, go to ${url} in your browser.`, colour: C.amber };
        cx.notify();
      }
    });
  }

  githubSection(choices) {
    const g = this.gh;
    const box = v_flex().pt(14).gap(6)
      .child(h_flex().gap(8).items_center().child(countLabel("GitHub")).when(Boolean(g.loading), (el) => el.child(spinner(C.dim))));
    if (g.state === "unknown") return box.child(quiet("Asking GitHub about this branch…"));
    if (g.state === "none") return box.child(quiet("This branch has no pull request."));
    if (g.state === "trouble") {
      if (g.trouble === "missing") return box.child(quiet("To see review threads here, install the GitHub CLI (gh)."));
      if (g.trouble === "signed-out") return box.child(quiet("To see review threads here, sign in with gh auth login in a terminal."));
      if (g.trouble === "no-github") return box.child(quiet("This repo has no GitHub remote."));
      return box.child(quiet(`GitHub didn't answer: ${cut(g.error ?? "", 160)}`, C.amber));
    }
    const pr = g.pr;
    const state = reviewState(pr.reviewDecision);
    const canSend = choices.length > 0;
    return box
      .child(h_flex().gap(6).items_center().min_w(0)
        .child(div().flex_none().font_family(FONT.mono).text_size(11).text_color(C.white).child(`#${pr.number}`))
        .child(div().min_w(0).flex_1().truncate().text_size(12).text_color(C.white).child(pr.title))
        .child(link("rv-pr-open", "Open", (_e, cx) => this.openLink(pr.url, cx))))
      .child(h_flex().gap(6).items_center().min_w(0)
        .when(Boolean(state), (el) => el.child(tag(state.word, state.tone === "ok" ? C.green : state.tone === "warn" ? C.amber : C.dim)))
        .child(div().min_w(0).truncate().text_size(10.5).text_color(C.dim).child(g.reviewers.length ? g.reviewers.join(" · ") : "No reviews yet.")))
      .child(h_flex().pt(6).gap(8).items_center().child(countLabel(g.partial ? "Review threads" : "Unresolved threads", g.threads.length)))
      .when(g.partial, (el) => el.child(quiet("GitHub didn't say which threads are resolved, so every thread shows.")))
      .when(!g.threads.length, (el) => el.child(quiet("No unresolved review threads.")))
      .children(g.threads.map((t, i) => {
        const key = `thread-${i}`;
        return v_flex().id(`rv-t-${i}`).gap(3).py(6).border_t_1().border_color(C.line)
          .child(h_flex().gap(6).items_center().min_w(0)
            .child(div().min_w(0).flex_1().truncate().font_family(FONT.mono).text_size(10.5).text_color(C.mint)
              .child(t.path ? `${tailPath(t.path, Math.max(20, Math.floor((this.size.width - 150) / 6.4)))}${t.line ? `:${t.line}` : ""}` : "The whole pull request"))
            .when(Boolean(t.outdated), (el) => el.child(tag("Outdated", C.dim)))
            .child(div().flex_none().text_size(10.5).text_color(C.pale).child(t.author)))
          .child(div().text_size(11.5).text_color(C.white).child(cleanBody(t.body, 240)))
          .child(h_flex().gap(8).items_center().justify_end()
            .child(armButton(this.arm, `rv-t-send-${i}`, key, "Send to agent", "Click again to send",
              (cx) => this.send(threadMessage(pr, t), "the thread", cx), { disabled: !canSend }))
            .when(Boolean(t.url), (el) => el.child(link(`rv-t-open-${i}`, "Open", (_e, cx) => this.openLink(t.url, cx)))));
      }));
  }

  overview(choices) {
    return scroll("rv-scroll").px(12).pb(16)
      .child(h_flex().pt(8).gap(8).items_center().min_w(0)
        .child(div().flex_none().font_family(FONT.mono).text_size(11).text_color(C.white).child(this.repo.name()))
        .child(div().min_w(0).truncate().font_family(FONT.mono).text_size(10.5).text_color(C.mint).child(this.repo.branch)))
      .when(Boolean(this.note), (el) => el.child(div().pt(6).text_size(11).text_color(this.note.colour).child(this.note.text)))
      .child(this.sourceSection())
      .child(this.filesSection())
      .child(this.commentsSection(choices))
      .child(this.githubSection(choices));
  }

  fileView() {
    const d = this.diff;
    const files = this.files ?? [];
    const at = files.findIndex((x) => x.path === this.file);
    const f = files[at];
    const go = (by) => (_e, cx) => {
      const next = files[at + by];
      if (next) this.openFile(next.path, cx);
    };
    const arrow = (id, glyph, by, tip) => {
      const ok = Boolean(files[at + by]);
      const el = div().id(id).flex_none().px(5).h(20).flex().items_center().rounded(3).text_size(13)
        .text_color(ok ? C.pale : C.faint);
      return ok ? el.cursor_pointer().hover((s) => s.bg(C.hover).text_color(C.white)).tooltip(tip).on_click(go(by)).child(glyph) : el.child(glyph);
    };
    const room = Math.max(20, Math.floor((this.size.width - 190) / 6.6));
    const header = h_flex().px(10).h(30).flex_none().gap(6).items_center().border_b_1().border_color(C.line)
      .child(link("rv-back", "‹ Files", (_e, cx) => this.closeFile(cx)))
      .child(div().min_w(0).flex_1().truncate().font_family(FONT.mono).text_size(11).text_color(C.white).child(tailPath(this.file, room)))
      .when(Boolean(f && !f.binary), (el) => el
        .child(div().flex_none().font_family(FONT.mono).text_size(10.5).text_color(C.green).child(`+${fmt(f.add)}`))
        .child(div().flex_none().font_family(FONT.mono).text_size(10.5).text_color(C.red).child(`−${fmt(f.del)}`)))
      .child(arrow("rv-prev", "‹", -1, "Previous file"))
      .child(arrow("rv-next", "›", 1, "Next file"));
    const view = v_flex().size_full().child(header);
    const e = this.edit?.where === "diff" ? this.edit : null;
    if (!d || d.loading) return view.child(v_flex().p(12).child(quiet("Reading the diff…")));
    if (d.error) return view.child(v_flex().p(12).child(quiet(`Git couldn't show this file: ${d.error}`, C.amber)));
    if (d.binary && !d.rows.length) return view.child(v_flex().p(12).child(quiet("Git sees this as a binary file, so it has no lines to show.")));
    if (!d.rows.length) return view.child(v_flex().p(12).child(quiet("This file has no changed lines. Its mode or name changed.")));
    const w = this.size.width;
    return view
      .child(h_flex().px(10).py(4).flex_none()
        .child(div().text_size(10.5).text_color(C.dim).child("To comment, click a line. To edit a comment, click it.")))
      .child(v_flex().relative().flex_1().min_h(0).w_full()
        .child(v_virtual_list("rv-diff", this.items.length, this.sizes, (i) => this.items[i].key,
          (range) => this.items.slice(range.start, range.end).map((it) => this.diffItem(it, w)))
          .track_scroll(this.listScroll)
          .size_full()
          .on_item_click((key, cx) => this.onItem(key, cx)))
        .child(Scrollbar.vertical("rv-diff").absolute().inset_0()))
      .when(Boolean(e), (el) => el.child(h_flex().flex_none().px(10).py(6).gap(6).items_center().border_t_1().border_color(C.edge).bg(C.black)
        .child(div().min_w(0).flex_1().truncate().text_size(11).text_color(C.pale)
          .child(`${e.id ? "Your comment on" : "New comment on"} line ${e.line}${e.side === "old" ? ", before the change" : ""}`))
        .child(button("rv-save", "Save", (_e, cx) => { this.saveEdit(cx); cx.notify(); }, { kind: "primary", small: true }))
        .child(button("rv-cancel", "Cancel", (_e, cx) => { this.cancelEdit(); cx.notify(); }, { small: true }))
        .when(Boolean(e.id), (row) => row.child(armButton(this.arm, "rv-remove", `rm-${e.id}`, "Remove", "Click again to remove",
          (cx) => this.removeComment(e.id, cx))))));
  }

  render() {
    const root = this.repo.root;
    const refresh = h_flex().id("rv-refresh").items_center().cursor_pointer().px(4).h(22).rounded(3)
      .hover((s) => s.bg(C.hover)).tooltip("Refresh now. The panel also refreshes every 20 seconds while it shows.")
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => this.refreshAll(cx))
      .child(this.filesBusy ? spinner(C.green) : icon("refresh", 12, C.dim));
    const shell = v_flex().id("rv-root").size_full().bg(C.black).overflow_hidden()
      .on_size_change((size, cx) => {
        const wider = Math.abs(size.width - this.size.width) > 24;
        this.size = size;
        if (wider && this.diff) {
          this.buildItems();
          cx.notify();
        }
      })
      .child(title("Review", root ? refresh : undefined));
    if (!root) {
      return shell.child(empty(this.repo.finding ? "Finding the repo…" : "The focused terminal isn't in a git repo.",
        this.repo.finding ? undefined : noRepoHint(this.repo, "To review a repo's changes, click a terminal that works in one.")));
    }
    if (this.file) return shell.child(this.fileView());
    return shell.child(this.overview(agentChoices(root)));
  }
}

/** A count with thousands separators: 8,801,374. */
function fmt(n) {
  return String(Math.round(n ?? 0)).replace(/\B(?=(\d{3})+$)/g, ",");
}

/** A time of day as people in New Zealand write it: 3.42pm. */
function clock(d) {
  const h = d.getHours();
  return `${h % 12 === 0 ? 12 : h % 12}.${String(d.getMinutes()).padStart(2, "0")}${h < 12 ? "am" : "pm"}`;
}

/** How long ago, in one unit: 40s, 12m, 5h, 17d. */
function ageOf(at, now) {
  if (!at) return "";
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 48 * 3600) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}
