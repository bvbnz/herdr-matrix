// The editor panel: the files the followed agent read and edited, a lazy tree
// of its repository, and an editor for one file at a time. Saving goes through
// a file in the mod's data folder, because writeTextFile only writes under
// ~/.config/herdr-app, and it refuses when the file changed on disk since it
// was opened (an agent may be editing it). A selection goes to the agent as
// `path:lines: note`.
//
// Two key commands open the newest file the agent read or edited:
// "matrix.recent-read" and "matrix.recent-edit" in keys.json.

import { div } from "gpui-kit";
import { h_flex, v_flex, Editor, EditorState, InputState } from "gpui-base";
import {
  exec, hc, run, readTextFile, writeTextFile, focused, terminals, theme, checking, nextCommand, home, layout, props,
} from "herdr";
import { C, FONT, statusColour } from "../kit/theme.js";
import { attach, detach, followed, sessionFor, dataDir, store } from "../kit/store.js";
import { title, label, tag, dot, button, empty, scroll, icon, field, Arm } from "../kit/ui.js";
import { base, tilde, cut } from "../kit/format.js";
import { findNode } from "../kit/tree.js";
import { isMac } from "../kit/platform.js";
import { sendText } from "../kit/send.js";

const LIMIT = 1024 * 1024; // readTextFile reads up to 1 MiB
const POLL_MS = 4000;
const TREE_MAX = 3000;
const HIDDEN = new Set([".git", "node_modules"]);

// The editor highlights these names; anything else shows as plain text.
const LANG = {
  js: "js", mjs: "js", cjs: "js", jsx: "js", ts: "js", tsx: "js", mts: "js", cts: "js",
  json: "json", jsonc: "json", json5: "json", webmanifest: "json",
  yaml: "yaml", yml: "yaml", toml: "yaml",
  html: "html", htm: "html", xml: "html", svg: "html", vue: "html", svelte: "html", astro: "html",
  css: "css", scss: "css", less: "css",
  py: "python", pyi: "python",
  rs: "rust", go: "go", sql: "sql", lua: "lua", rb: "ruby", java: "java",
  c: "c", h: "c", cc: "cpp", cpp: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp",
  sh: "bash", bash: "bash", zsh: "bash", bats: "bash",
};
const NAMES = { Gemfile: "ruby", Rakefile: "ruby", ".zshrc": "bash", ".bashrc": "bash", ".zprofile": "bash", ".bash_profile": "bash", ".profile": "bash" };

function language(path) {
  const name = base(path);
  if (NAMES[name]) return NAMES[name];
  const dot = name.lastIndexOf(".");
  return dot > 0 ? LANG[name.slice(dot + 1).toLowerCase()] ?? "text" : "text";
}

// Files the editor can't show; a quick jump passes over them.
const BINARY = /\.(png|jpe?g|gif|webp|bmp|ico|icns|tiff?|heic|pdf|zip|gz|tgz|bz2|xz|7z|rar|dmg|pkg|mp3|mp4|mov|wav|m4a|webm|woff2?|ttf|otf|eot|sqlite|db|bin|exe|dylib|so|o|a|class|jar|wasm|pyc|docx?|xlsx?|pptx?|key|numbers|pages)$/i;

const lf = (text) => String(text ?? "").replace(/\r\n/g, "\n");
const said = (e) => String(e?.message ?? e ?? "").trim().split("\n").pop();
const inside = (path, dir) => Boolean(dir) && (path === dir || path.startsWith(`${dir}/`));

/** The agent the console follows, and the folder its terminal is in. */
function where() {
  const ag = followed();
  let folder = null;
  let remote = false;
  if (ag) {
    remote = String(ag.address).includes("/");
    const t = terminals().find((x) => x.address === ag.address);
    folder = t?.foreground?.cwd ?? t?.cwd ?? sessionFor(ag.address)?.cwd ?? null;
  }
  if (!folder && !remote) folder = focused()?.cwd ?? null;
  return { ag, folder: remote ? null : folder, remote };
}

/** A folder's entries, folders first, without .git and node_modules. */
async function listFolder(dir) {
  const r = await exec("ls", ["-1Ap", dir], { timeout: 10_000 });
  if (r.code !== 0) throw new Error(r.stderr.trim() || "This folder can't be listed.");
  const out = [];
  for (const line of r.stdout.split("\n")) {
    if (!line) continue;
    const isDir = line.endsWith("/");
    const name = isDir ? line.slice(0, -1) : line;
    if (HIDDEN.has(name)) continue;
    out.push({ name, dir: isDir });
  }
  return out.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
}

/** Reads a file for the editor: its text, or why it can't open. */
async function readFile(path) {
  let size = 0;
  let kind = "";
  try {
    // Size in bytes, then the file type: BSD stat on macOS says "Directory", GNU stat on Linux "directory".
    const r = await exec("stat", isMac() ? ["-L", "-f", "%z %HT", path] : ["-L", "-c", "%s %F", path], { timeout: 5000 });
    if (r.code !== 0) return { missing: true };
    const [n, ...rest] = r.stdout.trim().split(" ");
    size = Number(n) || 0;
    kind = rest.join(" ");
  } catch (e) {
    return { error: said(e) };
  }
  if (kind.toLowerCase() === "directory") return { folder: true };
  try {
    if (size > LIMIT) {
      const r = await exec("head", ["-c", String(LIMIT), path], { timeout: 10_000 });
      if (r.code !== 0) return { error: r.stderr.trim() };
      if (r.stdout.includes("\0")) return { binary: true };
      return { text: r.stdout, big: true, size };
    }
    const text = await readTextFile(path);
    if (text === null) return { missing: true };
    if (text.includes("\0")) return { binary: true };
    return { text, size };
  } catch (e) {
    return /UTF-8/i.test(said(e)) ? { binary: true } : { error: said(e) };
  }
}

export default class EditorView {
  init(_p, cx) {
    this.tab = "agent";
    this.here = { ag: null, folder: null, remote: false };
    this.root = null; // the repository root, else the folder
    this.isRepo = false;
    this.roots = new Map(); // folder -> { root, repo }
    this.trees = new Map(); // root -> { open: Set, entries: Map, busy: Set, error }
    this.file = null;
    this.msg = null;
    this.arm = new Arm();
    this.sendText = null;
    this.saving = false;
    this.nvim = false;
    this.handle = cx.focus_handle();
    this.note = InputState.new({ placeholder: "A note for the agent" });
    this.note.on("submit", (_e, cx) => this.sendPress(cx));
    attach(this, cx);
    if (checking()) return;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("which", ["nvim"], { timeout: 5000 });
        this.nvim = r.code === 0 && r.stdout.trim() !== "";
      } catch (_e) {
        this.nvim = false;
      }
      cx.notify();
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const command = String(await nextCommand()).replace(/^.*[.:]/, "");
        if (command === "recent-read" || command === "open-recent-read") this.jump("read", cx);
        else if (command === "recent-edit" || command === "open-recent-edit") this.jump("changed", cx);
        else if (command === "save") this.save(cx);
        else if (command === "focus") (this.file?.state ?? this.handle).focus();
        cx.notify();
      }
    });
    cx.timer.every(POLL_MS, (cx) => this.poll(cx));
  }

  close() {
    detach(this);
    this.file?.state?.release();
  }

  // ---------------------------------------------------------------------------
  // Where the panel looks
  // ---------------------------------------------------------------------------

  /** True unless the console's stack shows another panel. */
  shown() {
    const p = props() ?? {};
    if (p.overlay) return true;
    const stack = findNode(layout(), "panel-body");
    if (!stack || !(stack.children ?? []).some((c) => c.id === p.view)) return true;
    return (stack.active ?? "limits") === p.view;
  }

  follow(cx) {
    this.here = where();
    const folder = this.here.folder;
    if (folder === this.folder) return;
    this.folder = folder;
    const known = folder ? this.roots.get(folder) : null;
    this.root = known?.root ?? folder;
    this.isRepo = known?.repo ?? false;
    if (!folder || known || checking()) return;
    cx.spawn(async (cx) => {
      let root = folder;
      let repo = false;
      try {
        const r = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: folder, timeout: 5000 });
        if (r.code === 0 && r.stdout.trim()) {
          root = r.stdout.trim();
          repo = true;
        }
      } catch (_e) { /* not a folder git can read: the folder stands in */ }
      this.roots.set(folder, { root, repo });
      if (this.folder === folder) {
        this.root = root;
        this.isRepo = repo;
      }
      cx.notify();
    });
  }

  rel(path) {
    if (inside(path, this.root) && path !== this.root) return path.slice(this.root.length + 1);
    return tilde(path, home());
  }

  say(text, colour = C.pale) {
    this.msg = text ? { text, colour } : null;
  }

  // ---------------------------------------------------------------------------
  // The tree
  // ---------------------------------------------------------------------------

  tree() {
    if (!this.root) return null;
    let t = this.trees.get(this.root);
    if (!t) {
      t = { open: new Set(), entries: new Map(), busy: new Set(), error: null };
      this.trees.set(this.root, t);
    }
    return t;
  }

  load(t, root, rel, cx) {
    if (t.busy.has(rel) || checking()) return;
    t.busy.add(rel);
    cx.spawn(async (cx) => {
      try {
        t.entries.set(rel, await listFolder(rel ? `${root}/${rel}` : root));
        t.error = null;
      } catch (e) {
        t.error = said(e);
      }
      t.busy.delete(rel);
      cx.notify();
    });
  }

  toggle(t, rel, cx) {
    if (t.open.has(rel)) {
      for (const f of [...t.open]) if (f === rel || f.startsWith(`${rel}/`)) t.open.delete(f);
    } else {
      t.open.add(rel);
      if (!t.entries.has(rel)) this.load(t, this.root, rel, cx);
    }
    cx.notify();
  }

  reloadTree(cx) {
    const t = this.tree();
    if (!t) return;
    for (const rel of ["", ...t.open]) this.load(t, this.root, rel, cx);
  }

  // ---------------------------------------------------------------------------
  // The open file
  // ---------------------------------------------------------------------------

  open(path, cx) {
    if (!path || this.opening) return;
    // Opening a file reads it from disk, so unsaved edits would be lost, even
    // when the file asked for is the one already open.
    if (this.file?.dirty) {
      this.say(this.file.path === path
        ? "This file is already open, with unsaved changes. To keep them, save it."
        : "The open file has unsaved changes. To open another file, save or close this one first.", C.amber);
      cx.notify();
      return;
    }
    this.opening = path;
    this.say("");
    cx.spawn(async (cx) => {
      const got = await readFile(path);
      this.opening = null;
      if (got.missing) this.say(`${base(path)} isn't on disk any more.`, C.amber);
      else if (got.folder) this.say(`${base(path)} is a folder.`, C.pale);
      else if (got.binary) this.say(`${base(path)} is a binary file. The editor opens text files only.`, C.amber);
      else if (got.error !== undefined) this.say(`The editor can't open ${base(path)}. ${got.error}`, C.red);
      else this.show(path, got);
      cx.notify();
    });
  }

  show(path, got) {
    this.file?.state?.release();
    const t = theme();
    const state = EditorState.new({
      language: language(path),
      value: got.text,
      readonly: Boolean(got.big),
      font_family: FONT.mono,
      font_size: 12,
      syntax: {
        keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3,
        number: t.ansi1, constant: t.ansi6, boolean: t.ansi6,
      },
    });
    const file = { path, disk: got.text, plain: lf(got.text), crlf: got.text.includes("\r\n"), big: Boolean(got.big), state, dirty: false, stale: false };
    state.on("change", (_e, cx) => {
      const dirty = lf(state.value()) !== file.plain;
      if (dirty !== file.dirty) {
        file.dirty = dirty;
        cx.notify();
      }
    });
    this.file = file;
    this.sendText = null;
    if (got.big) this.say(`This file is bigger than 1 MiB. The editor shows its first 1 MiB, read-only.`, C.amber);
  }

  closeFile(cx) {
    if (this.file?.dirty && !this.arm.press("close")) {
      this.say("This file has unsaved changes. To close it without saving, click Close again.", C.amber);
      this.expire(cx);
      cx.notify();
      return;
    }
    this.file?.state?.release();
    this.file = null;
    this.sendText = null;
    this.say("");
    cx.notify();
  }

  reload(cx) {
    const f = this.file;
    if (!f) return;
    if (f.dirty && !this.arm.press("reload")) {
      this.say("To load the version on disk and lose your changes, click Reload again.", C.amber);
      this.expire(cx);
      cx.notify();
      return;
    }
    cx.spawn(async (cx) => {
      const got = await readFile(f.path);
      if (this.file !== f) return;
      if (got.text === undefined) {
        this.say(`The editor can't read ${base(f.path)}.`, C.red);
      } else {
        this.show(f.path, got);
        if (!got.big) this.say("Reloaded from disk.", C.pale);
      }
      cx.notify();
    });
  }

  /** Every few seconds: pick up the agent's edits while the file is clean. */
  poll(cx) {
    const f = this.file;
    if (!f || f.big || this.polling || this.saving || !this.shown()) return;
    this.polling = true;
    cx.spawn(async (cx) => {
      try {
        const now = await readTextFile(f.path);
        if (this.file !== f || now === f.disk) return;
        if (now === null) {
          f.stale = true;
          this.say(`${base(f.path)} isn't on disk any more. To keep this text, copy it from the editor.`, C.amber);
        } else if (!f.dirty && !now.includes("\0")) {
          const at = f.state.selected_range();
          f.disk = now;
          f.plain = lf(now);
          f.crlf = now.includes("\r\n");
          f.stale = false;
          f.state.set_value(now);
          const end = Math.min(at.end, now.length);
          f.state.set_selected_range({ start: Math.min(at.start, end), end });
          this.say("The file changed on disk. The editor shows the new version.", C.pale);
        } else if (!f.stale) {
          f.stale = true;
          this.say("This file changed on disk since you opened it. To see the new version, click Reload. You lose your changes.", C.amber);
        }
        cx.notify();
      } catch (_e) {
        /* bigger than 1 MiB now, or unreadable: the next save says so */
      } finally {
        this.polling = false;
      }
    });
  }

  save(cx) {
    const f = this.file;
    if (!f || f.big || this.saving) return;
    this.saving = true;
    this.say("Saving.", C.pale);
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const now = await readTextFile(f.path);
        if (now !== f.disk) {
          f.stale = true;
          this.say("Not saved. The file changed on disk after you opened it, maybe by an agent. To see the new version, click Reload.", C.amber);
          return;
        }
        let text = f.state.value();
        if (f.crlf && !text.includes("\r\n")) text = text.replace(/\n/g, "\r\n");
        const tmp = `${dataDir()}/editor-save.tmp`;
        await exec("mkdir", ["-p", dataDir()], { timeout: 5000 });
        await writeTextFile(tmp, text, await readTextFile(tmp));
        const r = await exec("cp", [tmp, f.path], { timeout: 10_000 });
        if (r.code !== 0) {
          this.say(`Not saved. ${r.stderr.trim() || "The copy into place failed."}`, C.red);
          return;
        }
        const after = await readTextFile(f.path);
        f.disk = after ?? text;
        f.plain = lf(f.disk);
        f.dirty = lf(f.state.value()) !== f.plain;
        f.stale = false;
        this.say(after === text ? `Saved ${base(f.path)}.` : "Saved, but the file on disk differs from the editor. To check it, click Reload.", after === text ? C.green : C.amber);
        try {
          await writeTextFile(tmp, "", text);
        } catch (_e) { /* the next save overwrites it */ }
      } catch (e) {
        this.say(`Not saved. ${said(e)}`, C.red);
      } finally {
        this.saving = false;
        cx.notify();
      }
    });
  }

  /** The selected lines, or the cursor's line: [first, last], from 1. */
  lines() {
    const f = this.file;
    const value = f.state.value();
    const r = f.state.selected_range();
    const lineAt = (i) => value.slice(0, Math.max(0, Math.min(i, value.length))).split("\n").length;
    const a = lineAt(Math.min(r.start, r.end));
    let endAt = Math.max(r.start, r.end);
    if (endAt > Math.min(r.start, r.end) && value[endAt - 1] === "\n") endAt -= 1;
    return [a, Math.max(a, lineAt(endAt))];
  }

  sendPress(cx) {
    const f = this.file;
    const ag = this.here.ag;
    if (!f || !ag) return;
    const note = this.note.value().trim();
    if (!note) {
      this.say("To send, type a note for the agent first.", C.amber);
      cx.notify();
      return;
    }
    if (!this.arm.armed("send")) {
      const [a, b] = this.lines();
      const cwd = where().folder;
      const path = inside(f.path, cwd) && f.path !== cwd ? f.path.slice(cwd.length + 1) : f.path;
      this.sendText = `${path}:${a === b ? a : `${a}-${b}`}: ${note}`;
      this.sendTo = { address: ag.address, name: `${ag.space_name} · ${ag.tab_name}` };
      this.arm.press("send");
      this.say(`To send "${cut(this.sendText, 120)}" to ${this.sendTo.name}, click Send again.`, C.green);
      this.expire(cx);
      cx.notify();
      return;
    }
    this.arm.press("send");
    const { address, name } = this.sendTo;
    const text = this.sendText;
    this.say(`Sending to ${name}.`, C.pale);
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await sendText(address, text);
        if (r.code === 0) {
          this.say(`Sent to ${name}.`, C.green);
          this.note.set_value("");
        } else {
          this.say(`Not sent. ${(r.stderr || r.stdout).trim() || "herdr-core refused it."}`, C.red);
        }
      } catch (e) {
        this.say(`Not sent. ${said(e)}`, C.red);
      }
      this.sendText = null;
      cx.notify();
    });
  }

  /** Redraws when an armed button's four seconds run out. */
  expire(cx) {
    const key = this.arm.key;
    cx.timer.after(4100, (cx) => {
      if (this.arm.key === key && !this.arm.armed(key)) {
        this.arm.key = null;
        if (key === "send") this.sendText = null;
        this.say("");
        cx.notify();
      }
    });
  }

  neovim() {
    const f = this.file;
    if (!f || !this.nvim) return;
    const [line] = this.lines();
    run("terminal.open", { argv: ["nvim", `+${line}`, f.path], folder: this.root ?? undefined, place: "right" });
  }

  jump(kind, cx) {
    const ag = followed();
    const s = sessionFor(ag?.address);
    const path = (s?.files?.[kind] ?? []).find((p) => !BINARY.test(p));
    if (!path) {
      this.say(!store.feed.at ? "The panel is still reading Claude Code's sessions. Try again in a few seconds."
        : kind === "read" ? "The agent hasn't read a file yet." : "The agent hasn't edited a file yet.", C.pale);
      cx.notify();
      return;
    }
    this.open(path, cx);
  }

  // ---------------------------------------------------------------------------
  // Drawing
  // ---------------------------------------------------------------------------

  strip() {
    const { ag, remote } = this.here;
    return h_flex().h(26).flex_none().px(12).gap(7).items_center().border_b_1().border_color(C.line)
      .when(Boolean(ag), (el) => el
        .child(dot(statusColour(ag.status), ag.status === "working"))
        .child(div().flex_none().max_w(190).truncate().text_size(11.5).text_color(C.white).child(`${ag.space_name} · ${ag.tab_name}`)))
      .when(!ag, (el) => el.child(div().text_size(11.5).text_color(C.dim).child("No agent in view")))
      .child(div().flex_1().min_w(0).truncate().text_right().font_family(FONT.mono).text_size(10.5).text_color(C.dim)
        .child(remote ? "On another machine" : this.root ? tilde(this.root, home()) : ""));
  }

  tabs(counts) {
    const one = (id, word) => {
      const on = this.tab === id;
      return div().id(`ed-tab-${id}`).px(10).h(24).flex().items_center().rounded(4)
        .border_1().border_color(on ? C.edgeHi : C.line).bg(on ? C.selected : C.black)
        .font_family(FONT.mono).text_size(10.5).text_color(on ? C.green : C.pale)
        .cursor_pointer().hover((s) => s.bg(C.hover))
        .on_click((_e, cx) => { this.tab = id; cx.notify(); })
        .child(word.toUpperCase());
    };
    return h_flex().h(38).flex_none().px(12).gap(4).items_center()
      .child(one("agent", counts ? `Agent · ${counts}` : "Agent"))
      .child(one("tree", "Tree"))
      .child(div().flex_1())
      .when(this.tab === "tree", (el) => el.child(div().id("ed-reload-tree").p(4).rounded(3).cursor_pointer()
        .hover((s) => s.bg(C.hover)).tooltip("Read the folders again")
        .on_click((_e, cx) => this.reloadTree(cx))
        .child(icon("refresh", 13, C.dim))));
  }

  fileRow(id, path, kind) {
    const edited = kind === "edited";
    const shown = this.rel(path);
    const slash = shown.lastIndexOf("/");
    const folder = slash > 0 ? shown.slice(0, slash) : "";
    return h_flex().id(id).h(38).flex_none().px(12).gap(9).items_center().cursor_pointer()
      .hover((s) => s.bg(C.hover)).tooltip(tilde(path, home()))
      .on_click((_e, cx) => this.open(path, cx))
      .child(icon("file", 14, edited ? C.green : C.dim))
      .child(v_flex().flex_1().min_w(0)
        .child(div().truncate().text_size(12.5).text_color(C.white).child(base(path)))
        .when(Boolean(folder), (el) => el.child(div().truncate().font_family(FONT.mono).text_size(10).text_color(C.dim).child(folder))));
  }

  agentList(s) {
    const { ag } = this.here;
    const list = scroll("ed-agent").pb(12);
    if (!ag) return list.child(empty("No agent in view.", "To see the files an agent reads and edits, focus its terminal."));
    if (!s && !store.feed.at) return list.child(empty("Reading Claude Code's sessions.", "This takes a few seconds after the panel opens."));
    if (!s) return list.child(empty("This terminal has no Claude Code session.", "To browse the folder, click Tree."));
    const changed = s.files?.changed ?? [];
    const edited = new Set(changed);
    const read = (s.files?.read ?? []).filter((p) => !edited.has(p));
    if (!changed.length && !read.length) return list.child(empty("The agent hasn't read or edited a file yet.", "To browse the folder, click Tree."));
    return list
      .when(changed.length > 0, (el) => el
        .child(h_flex().px(12).pt(8).pb(4).child(label(`Edited · ${changed.length}`, C.pale)))
        .children(changed.map((p, i) => this.fileRow(`ed-c-${i}`, p, "edited"))))
      .when(read.length > 0, (el) => el
        .child(h_flex().px(12).pt(10).pb(4).child(label(`Read · ${read.length}`, C.pale)))
        .children(read.map((p, i) => this.fileRow(`ed-r-${i}`, p, "read"))));
  }

  treeRows(t, rel, depth, out, edited) {
    for (const entry of t.entries.get(rel) ?? []) {
      if (out.length >= TREE_MAX) return out;
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      const full = `${this.root}/${path}`;
      const open = entry.dir && t.open.has(path);
      out.push(h_flex().id(`ed-t-${path}`).h(24).flex_none().pl(10 + depth * 14).pr(12).gap(6).items_center()
        .cursor_pointer().hover((s) => s.bg(C.hover))
        .on_click((_e, cx) => (entry.dir ? this.toggle(t, path, cx) : this.open(full, cx)))
        .child(entry.dir ? icon(open ? "down" : "chevron", 11, C.dim) : div().w(11).flex_none())
        .child(icon(entry.dir ? "files" : "file", 13, entry.dir ? C.pale : C.dim))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(entry.dir ? C.mint : C.white).child(entry.name))
        .when(t.busy.has(path), (el) => el.child(div().text_size(10).text_color(C.dim).child("…")))
        .when(edited.has(full), (el) => el.child(dot(C.green, false, 6))));
      if (open) this.treeRows(t, path, depth + 1, out, edited);
    }
    return out;
  }

  treeList(s, cx) {
    const list = scroll("ed-tree").py(4);
    const t = this.tree();
    if (!t) return list.child(empty(this.here.remote ? "This agent runs on another machine." : "No folder to show.", this.here.remote ? "The editor opens files on this computer only." : undefined));
    if (!t.entries.has("") && !t.busy.has("") && !t.error) this.load(t, this.root, "", cx);
    const rows = this.treeRows(t, "", 0, [], new Set(s?.files?.changed ?? []));
    return list
      .when(!this.isRepo && Boolean(this.root), (el) => el.child(div().px(12).py(4).text_size(11).text_color(C.dim).child("This folder isn't in a git repository.")))
      .children(rows)
      .when(rows.length >= TREE_MAX, (el) => el.child(div().px(12).py(6).text_size(11).text_color(C.dim).child(`The tree shows the first ${TREE_MAX} entries. To see more, close some folders.`)))
      .when(Boolean(t.error), (el) => el.child(div().px(12).py(6).text_size(11.5).text_color(C.red).child(t.error)))
      .when(rows.length === 0 && t.busy.has(""), (el) => el.child(div().px(12).py(8).text_size(11.5).text_color(C.dim).child("Reading the folder.")))
      .when(rows.length === 0 && !t.busy.has("") && t.entries.has(""), (el) => el.child(empty("This folder is empty.")));
  }

  message() {
    if (!this.msg?.text) return null;
    return div().flex_none().px(12).py(6).border_b_1().border_color(C.line).text_size(11.5).text_color(this.msg.colour).child(this.msg.text);
  }

  browse(cx) {
    const s = sessionFor(this.here.ag?.address);
    const counts = s ? (s.files?.changed?.length ?? 0) + (s.files?.read ?? []).filter((p) => !(s.files?.changed ?? []).includes(p)).length : 0;
    const msg = this.message();
    return v_flex().flex_1().min_h(0)
      .child(this.tabs(counts))
      .when(Boolean(msg), (el) => el.child(msg))
      .when(Boolean(this.opening), (el) => el.child(div().px(12).py(4).text_size(11.5).text_color(C.dim).child(`Opening ${base(this.opening)}.`)))
      .child(this.tab === "agent" ? this.agentList(s) : this.treeList(s, cx));
  }

  editing() {
    const f = this.file;
    const shown = this.rel(f.path);
    const slash = shown.lastIndexOf("/");
    const folder = slash > 0 ? shown.slice(0, slash) : "";
    const ag = this.here.ag;
    const armedSend = this.arm.armed("send");
    const msg = this.message();
    return v_flex().flex_1().min_h(0)
      .child(h_flex().h(42).flex_none().px(12).gap(6).items_center()
        .child(icon("file", 14, C.pale))
        .child(v_flex().flex_1().min_w(0)
          .child(div().truncate().text_size(13).font_semibold().text_color(C.white).child(base(f.path)))
          .when(Boolean(folder), (el) => el.child(div().truncate().font_family(FONT.mono).text_size(10).text_color(C.dim).child(folder))))
        .when(f.big, (el) => el.child(tag("Read-only", C.dim)))
        .when(f.dirty, (el) => el.child(tag("Unsaved", C.amber)))
        .when(f.stale, (el) => el.child(tag("Changed on disk", C.amber))))
      .child(h_flex().h(34).flex_none().px(12).gap(6).items_center().border_b_1().border_color(C.line)
        .child(button("ed-save", this.saving ? "Saving" : "Save", (_e, cx) => this.save(cx), {
          kind: f.dirty ? "primary" : "plain", small: true, disabled: f.big || !f.dirty || this.saving, title: "Save the file (Cmd-S)",
        }))
        .child(button("ed-reload", "Reload", (_e, cx) => this.reload(cx), {
          kind: f.dirty ? "danger" : "plain", small: true, title: "Load the version on disk",
        }))
        .when(this.nvim, (el) => el.child(button("ed-nvim", "Neovim", () => this.neovim(), {
          small: true, title: "Open the saved file in Neovim, beside the focused terminal",
        })))
        .child(div().flex_1())
        .child(div().font_family(FONT.mono).text_size(10).text_color(C.dim).child(language(f.path).toUpperCase()))
        .child(button("ed-close", "Close", (_e, cx) => this.closeFile(cx), {
          kind: this.arm.armed("close") ? "danger" : "plain", small: true, title: "Close the file and show the lists",
        })))
      .when(Boolean(msg), (el) => el.child(msg))
      .child(Editor.new(f.state).flex_1().min_h(0))
      .child(v_flex().flex_none().px(12).pt(8).pb(10).gap(6).border_t_1().border_color(C.line)
        .child(h_flex().items_center().justify_between()
          .child(label("Send to agent", C.pale))
          .child(div().text_size(10.5).text_color(C.dim).child(ag ? cut(`${ag.space_name} · ${ag.tab_name}`, 40) : "No agent in view")))
        .child(div().text_size(11).text_color(C.dim).child("Sends the selected lines, or the cursor's line, with your note."))
        .child(h_flex().gap(6).items_center()
          .child(div().flex_1().min_w(0).child(field(this.note, { h: 28 })))
          .child(button("ed-send", "Send", (_e, cx) => this.sendPress(cx), {
            kind: armedSend ? "primary" : "plain", small: true, disabled: !ag, title: ag ? "Send the lines and your note to the agent" : "No agent in view",
          }))));
  }

  render(cx) {
    this.follow(cx);
    return v_flex().id("editor").size_full().bg(C.black).overflow_hidden()
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.keystroke === "cmd-s" || (e.key === "s" && e.modifiers?.platform)) {
          cx.stop_propagation();
          this.save(cx);
        }
      })
      .child(title("Files and editor", this.file ? undefined : div().font_family(FONT.mono).text_size(10).text_color(C.dim)
        .child(this.root ? base(this.root) : "")))
      .child(this.strip())
      .child(this.file ? this.editing() : this.browse(cx));
  }
}
