// What the review and git panels share: which repo to follow, which agent
// gets a message, the two-click send, and whether the panel is on screen.
// Everything here only reads git and GitHub.

import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { exec, hc, focused, agents, terminals, props, layout } from "herdr";
import { C, FONT, statusColour } from "../kit/theme.js";
import { sessions, followed } from "../kit/store.js";
import { dot } from "../kit/ui.js";
import { base, cut } from "../kit/format.js";
import { findNode } from "../kit/tree.js";
import { repoHome, repoHomePending, repoHomeChoices } from "../kit/repo-home.js";
import { sendText } from "../kit/send.js";

/** Runs git in a repo. Resolves with { ok, out, err } and never rejects. */
export async function git(root, args, timeout = 15_000) {
  try {
    const r = await exec("git", args, { cwd: root, timeout });
    return { ok: r.code === 0, out: r.stdout, err: r.stderr, code: r.code };
  } catch (e) {
    return { ok: false, out: "", err: String(e?.message ?? e), code: -1 };
  }
}

/** Runs gh in a repo. `missing` is true when gh could not start at all. */
export async function gh(root, args, timeout = 30_000) {
  try {
    const r = await exec("gh", args, { cwd: root, timeout });
    return { ok: r.code === 0, out: r.stdout, err: r.stderr, code: r.code, missing: false };
  } catch (e) {
    const msg = String(e?.message ?? e);
    return { ok: false, out: "", err: msg, code: -1, missing: !/timed? ?out/i.test(msg) };
  }
}

/** The local folder of a terminal, from the feed or Herdr. */
export function cwdOf(address) {
  if (!address || String(address).includes("/")) return null;
  const s = sessions().find((x) => x.address === address);
  if (s?.cwd) return s.cwd;
  const t = terminals().find((x) => x.address === address);
  return t?.foreground?.cwd ?? t?.cwd ?? null;
}

/**
 * The terminal the panel should follow, and its folder. The focused terminal
 * wins. With a mod focused (someone typing in this panel), the panel keeps
 * its repo; with no repo yet, it takes the followed agent's folder.
 */
function wanted(haveRepo) {
  const f = focused();
  if (f?.terminal && !String(f.terminal).includes("/")) return { cwd: f.cwd ?? cwdOf(f.terminal), address: f.terminal };
  if (haveRepo) return null;
  const address = followed()?.address ?? null;
  return { cwd: cwdOf(address), address };
}

/**
 * The folder the panel should ask git about: the terminal's folder, or the
 * repo its agent works in when that folder isn't in one (kit/repo-home.js).
 */
export function wantedCwd(haveRepo) {
  const w = wanted(haveRepo);
  return w ? repoHome(w.cwd, w.address) : null;
}

/**
 * Follows the focused terminal's repo. Call `tick(cx, onChange)` from a
 * one-second timer; `onChange(cx)` runs when the repo root changes.
 */
export class RepoFollow {
  constructor() {
    this.cwd = null;
    this.root = null;
    this.branch = "";
    this.busy = false;
    this.from = null;  // the terminal followed: { cwd, address }
    this.at = 0;       // when the folder was last checked
    this.cache = new Map(); // cwd -> { root, at }
  }

  /** True while the repo is still being looked for. */
  get finding() {
    return this.busy || (!this.root && Boolean(this.from) && repoHomePending(this.from.cwd, this.from.address));
  }

  /** With no repo: the repos in the terminal's folder, by name, when it holds several. */
  get choices() {
    return this.root || !this.from ? [] : repoHomeChoices(this.from.cwd, this.from.address);
  }

  tick(cx, onChange) {
    if (this.busy) return;
    const w = wanted(Boolean(this.root));
    if (w) this.from = w;
    const want = w ? repoHome(w.cwd, w.address) : null;
    // A folder with no repo is checked again every 15 seconds: it may get one.
    if (!want || (want === this.cwd && (this.root || Date.now() - this.at < 15_000))) return;
    this.busy = true;
    cx.spawn(async (cx) => {
      try {
        const root = await this.rootOf(want);
        this.cwd = want;
        this.at = Date.now();
        if (root !== this.root) {
          this.root = root;
          this.branch = root ? await this.readBranch() : "";
          onChange(cx);
        }
      } finally {
        this.busy = false;
      }
      cx.notify();
    });
  }

  async rootOf(cwd) {
    const hit = this.cache.get(cwd);
    if (hit && Date.now() - hit.at < (hit.root ? 60_000 : 10_000)) return hit.root;
    const r = await git(cwd, ["rev-parse", "--show-toplevel"], 5000);
    const root = r.ok ? r.out.trim() : null;
    this.cache.set(cwd, { root, at: Date.now() });
    return root;
  }

  async readBranch() {
    const r = await git(this.root, ["rev-parse", "--abbrev-ref", "HEAD"], 5000);
    const b = r.ok ? r.out.trim() : "";
    if (b && b !== "HEAD") return b;
    const s = await git(this.root, ["rev-parse", "--short", "HEAD"], 5000);
    return s.ok ? `detached at ${s.out.trim()}` : "";
  }

  /** The remote's default branch: origin's HEAD, else main or master. */
  async trunk() {
    const head = await git(this.root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], 5000);
    if (head.ok && head.out.trim()) return head.out.trim().replace(/^origin\//, "");
    for (const name of ["main", "master"]) {
      const r = await git(this.root, ["rev-parse", "--verify", "-q", `refs/remotes/origin/${name}`], 5000);
      if (r.ok) return name;
    }
    for (const name of ["main", "master"]) {
      const r = await git(this.root, ["rev-parse", "--verify", "-q", `refs/heads/${name}`], 5000);
      if (r.ok) return name;
    }
    return null;
  }

  name() {
    return this.root ? base(this.root) : "";
  }
}

/** Whether a folder sits inside a repo root. */
export function inside(root, cwd) {
  return Boolean(root && cwd) && (cwd === root || cwd.startsWith(`${root}/`));
}

/** How a person knows an agent: its space and tab. */
export function agentName(address) {
  const a = agents().find((x) => x.address === address);
  if (a) return `${a.space_name} · ${a.tab_name}`;
  const s = sessions().find((x) => x.address === address);
  return s?.name || address;
}

/**
 * The agents a message can go to: Claude sessions working in this repo, with
 * the followed agent first when it works here too. With none in the repo,
 * the followed agent alone.
 */
export function agentChoices(root) {
  const list = [];
  const seen = new Set();
  const add = (address) => {
    if (!address || seen.has(address)) return;
    seen.add(address);
    const a = agents().find((x) => x.address === address);
    list.push({ address, name: agentName(address), status: a?.status ?? "idle" });
  };
  const f = followed();
  // An agent that starts above its repo works in it too (kit/repo-home.js).
  if (f && inside(root, repoHome(cwdOf(f.address), f.address))) add(f.address);
  for (const s of sessions()) if (inside(root, repoHome(s.cwd, s.address))) add(s.address);
  if (!list.length && f) add(f.address);
  return list;
}

/** The chosen agent's address: the person's pick if it is still here, else the first. */
export function chosen(choices, pick) {
  return choices.find((c) => c.address === pick)?.address ?? choices[0]?.address ?? null;
}

/**
 * A row of agent chips to pick who gets messages. `view.pick` holds the
 * choice. Returns null when there is no agent to pick.
 */
export function agentPicker(view, id, choices) {
  if (!choices.length) return null;
  const current = chosen(choices, view.pick);
  return h_flex().gap(4).flex_wrap().children(choices.map((c, i) => {
    const on = c.address === current;
    return h_flex().id(`${id}-${i}`).gap(5).items_center().px(7).h(22).rounded(4).max_w(260)
      .border_1().border_color(on ? C.green : C.line).bg(on ? C.selected : C.black)
      .cursor_pointer().hover((s) => s.bg(C.hover))
      .tooltip(on ? `Messages go to ${c.name}` : `Send messages to ${c.name}`)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { view.pick = c.address; cx.notify(); })
      .child(dot(statusColour(c.status), false, 6))
      .child(div().min_w(0).truncate().text_size(11).text_color(on ? C.white : C.pale).child(cut(c.name, 40)));
  }));
}

/** Sends text to an agent's terminal. Resolves with null or what went wrong. */
export async function sendTo(address, text) {
  try {
    const r = await sendText(address, text);
    if (r.code === 0) return null;
    return (r.stderr || r.stdout || "The agent didn't take the message.").trim().split("\n").pop();
  } catch (e) {
    return String(e?.message ?? e);
  }
}

/**
 * Whether this view is on screen: a window always is; in a layout, every
 * stack above its block must show it and nothing above it may be hidden.
 * In the Matrix layout, a panel's block has its view's name as its id: the
 * block "git" shows the git view. This function finds the block by that id.
 * A view in a block with another id counts as shown.
 */
export function isShown(view) {
  if ((props() ?? {}).overlay) return true;
  let node = layout();
  if (!findNode(node, view)) return true;
  while (node) {
    if (node.hidden) return false;
    if (node.id === view) return true;
    const next = (node.children ?? []).find((c) => findNode(c, view));
    if (node.type === "stack" && node.active && node.active !== next?.id) return false;
    node = next;
  }
  return true;
}

/** One line of quiet text. */
export function quiet(text, colour = C.dim) {
  return div().text_size(11.5).text_color(colour).child(text);
}

/**
 * The hint under "isn't in a git repo": `line`, or the repos the terminal's
 * folder holds when it holds several and the agent has touched none yet.
 */
export function noRepoHint(repo, line) {
  const names = repo.choices;
  if (names.length < 2) return line;
  const shown = names.slice(0, 4);
  const rest = names.length - shown.length;
  const list = rest > 0 ? `${shown.join(", ")} and ${rest} more` : `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`;
  return v_flex().w_full().gap(4).items_center()
    .child(div().w_full().text_center().child(`The terminal's folder holds ${names.length} repos: ${list}.`))
    .child(div().w_full().text_center().child("When the agent reads or changes a file in one of them, this panel shows that repo."));
}

/** A section label with a count. */
export function countLabel(text, n) {
  return h_flex().gap(6).items_center()
    .child(div().font_family(FONT.mono).text_size(10).text_color(C.pale).child(String(text).toUpperCase()))
    .when(n !== undefined && n !== null, (el) => el.child(div().font_family(FONT.mono).text_size(10).text_color(C.dim).child(String(n))));
}

/** A small two-click button: the first click arms it, the second acts. */
export function armButton(arm, id, key, word, sure, act, { kind = "plain", disabled = false, tip } = {}) {
  const armed = arm.armed(key);
  const primary = kind === "primary" && !armed && !disabled;
  const edge = disabled ? C.faint : armed ? C.amber : primary ? C.green : C.edge;
  const ink = disabled ? C.faint : armed ? C.amber : primary ? C.black : C.pale;
  const el = h_flex().id(id).flex_none().h(22).px(8).items_center().justify_center().rounded(4)
    .border_1().border_color(edge).bg(primary ? C.green : armed ? C.amberWash : C.clear)
    .font_family(FONT.mono).text_size(10).text_color(ink)
    .child((armed ? sure : word).toUpperCase());
  if (disabled) return tip ? el.tooltip(tip) : el;
  const live = tip && !armed ? el.tooltip(tip) : el;
  return live.cursor_pointer().hover((s) => s.bg(primary ? C.bright : C.hover).text_color(primary ? C.black : armed ? C.amber : C.white))
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click((_e, cx) => {
      if (arm.press(key)) act(cx);
      cx.notify();
      // The arm lapses after four seconds: draw the button plain again then.
      cx.timer.after(4100, (cx) => cx.notify());
    });
}

/** Text lines, one element each (an element shows only its first line). */
export function lines(list, { colour = C.white, size = 11.5, mono = false } = {}) {
  return v_flex().gap(1).children(list.map((l) => {
    const el = div().text_size(size).text_color(colour).child(l === "" ? " " : l);
    return mono ? el.font_family(FONT.mono) : el;
  }));
}
