// The recap: whose move it is, for every agent. It sits in the sidebar in place
// of Herdr's agents list and keeps what that list does: urgency order (a parent
// takes its most urgent sub-agent's place), sub-agents under their parent,
// pins, the compact rail when the sidebar is narrow, and setAgentOrder so
// agent.next and agent.prev follow what it shows.
//
// Groups: Needs you (blocked), Your turn (done), Working, Idle; newest change
// first inside each. A blocked row opens a reply under itself: the numbered
// choices read off the agent's screen, and a text field. A Blobs view draws
// each agent as a circle sized by its context, its sub-agents around it.

import { div, PathBuilder } from "gpui-kit";
import { h_flex, v_flex, InputState } from "gpui-base";
import { agents, terminals, spaces, layout, run, hc, shared, setShared, setAgentOrder, notify, readTextFile, checking } from "herdr";
import { C, FONT, tone, statusColour } from "../kit/theme.js";
import { Rain } from "../kit/rain.js";
import { attach, detach, sessionFor, limits, dataDir } from "../kit/store.js";
import { tokens, brief, cut, toolName, moment, modelName } from "../kit/format.js";
import { programIcon, icon, dot, button, field, empty, scroll } from "../kit/ui.js";
import { Dance, logo, logoKind } from "../kit/dance.js";
import { sentinelPose, SENTINEL_WORDS } from "../kit/cast.js";
import { findNode } from "../kit/tree.js";
import { demo } from "./recap-demo.js";
import { sendText } from "../kit/send.js";
import { presenting, shownSpace } from "../kit/present.js";

const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
const GROUPS = [
  { rank: 4, id: "g-needs", name: "Needs you", status: "blocked" },
  { rank: 3, id: "g-turn", name: "Your turn", status: "done" },
  { rank: 2, id: "g-work", name: "Working", status: "working" },
  { rank: 1, id: "g-idle", name: "Idle", status: "idle" },
];
const STATUS_WORD = { blocked: "needs you", done: "your turn", working: "working", idle: "idle" };
const FAILED_SHOWN_MS = 10_000;
const RAIL_BELOW = 160;
const HEADER_H = 26;
const BLOB_SUB = 9; // a sub-agent's circle
const BLOB_GAP = 7; // between an agent's circle and its sub-agents

// What an agent puts before its title: a status glyph or spinner and the
// separator after it ("✳ Working", "⠋ - Thinking"). As Herdr's agents list.
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();

// A sub-agent terminal's status. Error counts as blocked; done counts as idle,
// because the parent's done is the news.
const kidWord = (s) => (s === "error" ? "blocked" : s === "done" ? "idle" : s);
// A terminal's status as a word: Herdr gives a plain word, or null for a
// program that reports none.
const wordOf = (t) => (typeof t?.status === "string" ? t.status : t?.status?.state ?? null);

// What hc said went wrong: its JSON error's message, else its last line.
function hcError(res) {
  const raw = String(res?.stderr ?? "").trim();
  try {
    return JSON.parse(raw).error?.message ?? raw;
  } catch (_e) {
    return raw.split("\n").pop() ?? "";
  }
}

const saved = {
  get(key, fallback) {
    try {
      const v = JSON.parse(localStorage.getItem(key) ?? "null");
      return v ?? fallback;
    } catch (_e) {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (_e) { /* storage is a convenience here */ }
  },
};

/**
 * The numbered choices of the prompt at the foot of a screen: Claude Code's
 * permission prompts and questions draw them as "❯ 1. Yes", "  2. No". Only
 * a block with the pointer on one of its lines counts, so a numbered list in
 * the agent's own words is never taken for one.
 */
export function parsePrompt(text) {
  const lines = String(text ?? "").split("\n").slice(-40).map((l) => l.replace(/^[\s│┃|]+|[\s│┃|]+$/g, ""));
  const OPT = /^(?:([❯›▶>])\s*)?(?:[☐☑✔✓□■]\s*|\[[ xX✓✔]\]\s*)?(\d{1,2})[.)]\s+(.+)$/;
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = OPT.exec(lines[i]);
    if (!m || m[2] !== "1") continue;
    const opts = [{ n: 1, label: m[3], pointer: Boolean(m[1]) }];
    let gap = 0;
    for (let j = i + 1; j < lines.length; j++) {
      const k = OPT.exec(lines[j]);
      if (k && Number(k[2]) === opts.length + 1) {
        opts.push({ n: Number(k[2]), label: k[3], pointer: Boolean(k[1]) });
        gap = 0;
      } else if (k || ++gap > 4) {
        break;
      }
    }
    if (opts.length < 2 || !opts.some((o) => o.pointer)) break;
    let question = "";
    for (let j = i - 1; j >= Math.max(0, i - 4); j--) {
      const line = lines[j].trim();
      if (line && !/^[─━=\-_\s]+$/.test(line)) {
        question = line;
        break;
      }
    }
    return {
      question,
      options: opts.map((o) => ({ n: o.n, label: o.label.replace(/\s+/g, " ").trim() }))
        // The text field below does what "Type something" does.
        .filter((o) => !/^type something\.?$/i.test(o.label)),
    };
  }
  return { question: "", options: [] };
}

// Back to the width the sidebar had, as Herdr's agents list does from its rail.
function widenSidebar() {
  if (!findNode(layout(), "sidebar")) return;
  setShared("sidebar.collapsed", false);
  run("layout.resize", { id: "sidebar", px: shared("sidebar.width") ?? 284 });
}

export default class Recap {
  init(p, cx) {
    this.isDemo = Boolean(p?.demo);
    this.src = this.isDemo ? demo : {
      // In presenter mode, only the agents in the spaces chosen for it
      // (kit/present.js). A terminal started by an agent shows under it.
      agents: () => (presenting() ? agents().filter((a) => shownSpace(a.space)) : agents()),
      terminals: () => (presenting() ? terminals().filter((t) => t.parent || shownSpace(t.labels?.["herdr.space"])) : terminals()),
      session: (address) => sessionFor(address),
    };
    this.w = 284;
    this.h = 640;
    this.mode = saved.get("recap.mode", "list") === "blobs" ? "blobs" : "list";
    this.folds = new Set(saved.get("recap.folds", []));
    this.changed = saved.get("recap.changed", {});
    if (typeof this.changed !== "object" || Array.isArray(this.changed)) this.changed = {};
    this.failedSeen = new Map();
    this.hovered = null;
    this.reply = null; // { address, options, question, reading, busy, note, seq, readAt }
    this.input = InputState.new({ placeholder: "Type a reply and press Enter" });
    this.input.on("submit", (_e, cx) => this.sendText(cx));
    this.rain = new Rain({ id: "recap-rain" });
    this.rain.mount(cx);
    attach(this, cx);
    // The Claude and Codex logos dance while their agent works. A dancer is a
    // nested view, which can only be made outside render, so a timer keeps
    // one for each agent.
    this.dancers = new Map();
    this.syncDancers(cx);
    cx.timer.every(400, (cx) => this.syncDancers(cx));
    // Sample agents can open in a given state, for a look without clicks.
    if (this.isDemo && p.demoMode) this.mode = p.demoMode;
    if (this.isDemo && p.demoReply) cx.timer.after(50, (cx) => this.openReply(p.demoReply, 0, cx));
    // While a reply is open, read the screen again when the agent moves on.
    cx.timer.every(2000, (cx) => this.pollReply(cx));
    this.background = {};
    if (!checking()) cx.timer.every(10_000, (cx) => { cx.spawn(async (cx) => this.readBackground(cx)); });
  }

  close() {
    detach(this);
  }

  // ---------------------------------------------------------------------------
  // What the view reads
  // ---------------------------------------------------------------------------

  // When each agent's status last changed. Done and idle count as one: looking
  // at a finished agent turns done into idle, and that isn't the agent acting.
  track(list, now) {
    let dirty = false;
    let tabs = null;
    // On first sight, the tab's clock or the session's last record beats now.
    const firstClock = (a) => {
      if (!tabs) {
        tabs = new Map();
        for (const sp of spaces()) for (const t of sp.tabs ?? []) tabs.set(t.id, t);
      }
      return tabs.get(a.tab)?.changed_at || this.src.session(a.address)?.lastAt || null;
    };
    for (const a of list) {
      const s = a.status === "done" ? "idle" : a.status;
      const was = this.changed[a.address];
      if (was?.s === s) {
        // A guess made before the feed answered gives way to a real clock.
        const at = was.guess ? firstClock(a) : null;
        if (at) {
          this.changed[a.address] = { s, at };
          dirty = true;
        }
        continue;
      }
      const at = was ? now : firstClock(a);
      this.changed[a.address] = at ? { s, at } : { s, at: now, guess: true };
      dirty = true;
    }
    if (!dirty || this.isDemo) return;
    const listed = new Set(list.map((a) => a.address));
    for (const [k, c] of Object.entries(this.changed)) if (!listed.has(k) && now - c.at > 30 * 86_400_000) delete this.changed[k];
    saved.set("recap.changed", this.changed);
  }

  since(a) {
    return this.changed[a.address]?.at ?? 0;
  }

  // Claude Code subagents worth a row: running ones, and failed ones for ten
  // seconds after the view first sees them fail.
  subagentsOf(s, now) {
    return (s?.subagents ?? []).filter((x) => {
      if (x.status === "running") return true;
      if (x.status !== "failed") return false;
      if (!this.failedSeen.has(x.id)) this.failedSeen.set(x.id, now);
      const fresh = !x.endedAt || now - x.endedAt < 60_000;
      return fresh && now - this.failedSeen.get(x.id) < FAILED_SHOWN_MS;
    });
  }

  // Sub-agent terminals of an address, depth first, each with the connector
  // lines in front of it.
  kids(all, address, lead = []) {
    const list = all.filter((t) => t.parent === address && (t.state ?? "live") === "live");
    return list.flatMap((t, i) => {
      const last = i === list.length - 1;
      return [{ t, lines: [...lead, last ? "└" : "├"] }, ...this.kids(all, t.address, [...lead, last ? "" : "│"])];
    });
  }

  read() {
    const now = Date.now();
    const list = this.src.agents();
    const all = this.src.terminals();
    const listed = new Map(list.map((a) => [a.address, a]));
    this.track(list, now);

    const nested = new Set(list.flatMap((a) => this.kids(all, a.address).map((k) => k.t.address)));
    const top = list.filter((a) => a.pinned || !nested.has(a.address));
    const perSpace = new Map();
    for (const a of top) perSpace.set(a.space, (perSpace.get(a.space) ?? 0) + 1);

    const rows = top.map((a) => {
      const s = this.src.session(a.address);
      const subs = this.subagentsOf(s, now);
      const terms = this.kids(all, a.address).map((k) => ({ ...k, status: kidWord(listed.get(k.t.address)?.status ?? wordOf(k.t)) }));
      const rank = Math.max(RANK[a.status] ?? 1, ...terms.map((k) => RANK[k.status] ?? 0));
      return { a, s, subs, terms, rank, place: this.place(a, perSpace) };
    });

    const groups = GROUPS.map((g) => ({
      ...g,
      rows: rows.filter((r) => r.rank === g.rank)
        .sort((x, y) => Number(y.a.pinned) - Number(x.a.pinned) || y.a.seq - x.a.seq),
    }));
    const order = groups.flatMap((g) => g.rows);
    order.forEach((r, i) => { r.n = i + 1; });
    return { now, groups, order };
  }

  // Where an agent is: its space, and its tab when the tab has a name or the
  // space holds more than one agent.
  place(a, perSpace) {
    const machine = String(a.address).includes("/") ? `${String(a.address).split("/")[0]} · ` : "";
    const space = a.space_name || "";
    const tab = a.tab_name ?? "";
    if (tab && !/^\d+$/.test(tab) && tab !== space) return `${machine}${space} · ${tab}`;
    if (tab && (perSpace.get(a.space) ?? 0) > 1) return `${machine}${space} · tab ${tab}`;
    return `${machine}${space}`;
  }

  name(r) {
    return r.s?.name || clean(r.a.title) || r.a.program?.name || r.a.address;
  }

  isClaude(a) {
    return a?.app === "claude-code" || a?.report?.app === "claude-code" || a?.program?.key === "claude";
  }

  // A working agent's logo, or one that needs you, is lit. Idle or finished,
  // it dims to green that looks switched off.
  logoColour(a) {
    return a?.status === "working" || a?.status === "blocked" ? C.green : C.offGreen;
  }

  // Which logo an agent shows: Claude, Codex, or null for its own program icon.
  logoOf(a) {
    return logoKind(a?.program) ?? (this.isClaude(a) ? "claude" : null);
  }

  syncDancers(cx) {
    if (this.isDemo) return;
    const seen = new Set();
    let added = false;
    for (const a of this.src.agents()) {
      const kind = this.logoOf(a);
      if (!kind) continue;
      const key = `${a.address}:${kind}`;
      seen.add(key);
      let d = this.dancers.get(key);
      if (!d) {
        d = new Dance(kind);
        d.set({ size: 18, colour: C.green });
        d.mount(cx);
        this.dancers.set(key, d);
        added = true;
      }
      d.set({ active: a.status === "working", colour: this.logoColour(a) });
    }
    // A dancer whose agent went away stops its clock loop before it goes.
    for (const [key, d] of [...this.dancers]) {
      if (seen.has(key)) continue;
      d.stop();
      this.dancers.delete(key);
    }
    if (added) cx.notify();
  }

  // Whether the agent at an address runs Claude Code: an agent, or a
  // sub-agent terminal without a pane.
  claudeAt(address) {
    const a = this.src.agents().find((x) => x.address === address) ?? this.src.terminals().find((x) => x.address === address);
    return this.isClaude(a) || Boolean(this.src.session(address));
  }

  // One plain line on what the agent is doing.
  doing(r, now) {
    const { a, s } = r;
    const t = s?.turn;
    if (a.status === "blocked") {
      if (s?.asking) return { text: "Asks you a question", colour: C.amber };
      if (t?.tool === "ExitPlanMode") return { text: "Wants you to approve a plan", colour: C.amber };
      if (t?.tool) return { text: `Wants permission to use ${toolName(t.tool)}`, colour: C.amber, detail: t.toolDetail };
      return { text: "Wants your permission", colour: C.amber };
    }
    if (a.status === "working") {
      const start = t?.startedAt || this.since(a);
      const run = start ? ` · ${brief(now - start)}` : "";
      if (t?.phase === "calling" && t.tool) return { text: `Running ${toolName(t.tool)}${run}`, colour: C.white, detail: t.toolDetail };
      if (t?.phase === "writing") return { text: `Writing a reply${run}`, colour: C.white };
      if (t?.phase === "thinking") return { text: `Thinking${run}`, colour: C.white };
      return { text: `Working${run}`, colour: C.white };
    }
    // An idle agent with work still running in the background says so, so
    // "idle" in this list is the truth (the CI panel's helper finds it).
    const bg = this.background?.[a.address];
    if (bg?.busy && bg.label) {
      const port = bg.ports?.[0]?.port;
      return { text: port ? `${bg.label} · port ${port}` : bg.label, colour: C.amber, detail: bg.ports?.[0]?.command ?? bg.processes?.[0]?.command };
    }
    if (s?.lastWords) return { text: cut(s.lastWords, 160), colour: C.soft, detail: cut(s.lastWords, 400) };
    return { text: a.status === "done" ? "Finished its turn" : "Waiting for a prompt", colour: C.mute };
  }

  /** Reads the background work the CI panel's helper last found. */
  async readBackground(cx) {
    try {
      const text = await readTextFile(`${dataDir()}/background.json`);
      const d = JSON.parse(text ?? "null");
      // Older than a minute: the CI panel isn't running, so trust nothing.
      const next = d && Date.now() - (d.at ?? 0) < 60_000 ? d.agents ?? {} : {};
      if (JSON.stringify(next) !== JSON.stringify(this.background ?? {})) {
        this.background = next;
        cx.notify();
      }
    } catch (_e) { /* no reading yet */ }
  }

  // The tightest weekly limit: "Fable 99% 7d".
  tightest() {
    const weekly = limits().filter((l) => /^(weekly|seven_day)/.test(l.kind ?? "") && typeof l.percent === "number");
    if (!weekly.length) return null;
    const l = weekly.reduce((m, x) => (x.percent > m.percent ? x : m));
    const word = l.name.replace(/\s*weekly$/i, "").trim() || "All";
    return { l, text: `${word} ${Math.round(l.percent)}% 7d`, colour: tone(l.percent) };
  }

  // ---------------------------------------------------------------------------
  // Acting
  // ---------------------------------------------------------------------------

  focus(address) {
    run("agent.focus", { terminal: address });
  }

  saveFolds() {
    saved.set("recap.folds", [...this.folds]);
  }

  setMode(mode) {
    this.mode = mode;
    saved.set("recap.mode", mode);
  }

  statusOf(address) {
    const a = this.src.agents().find((x) => x.address === address);
    if (a) return a.status;
    const t = this.src.terminals().find((x) => x.address === address);
    return t ? kidWord(wordOf(t)) : null;
  }

  openReply(address, seq, cx) {
    if (this.reply?.address === address) {
      this.reply = null;
      cx.notify();
      return;
    }
    this.reply = { address, options: null, question: "", reading: true, busy: false, note: "", seq };
    this.input.set_value("");
    cx.notify();
    this.readScreen(address, cx);
    cx.spawn(async (cx) => {
      await cx.sleep(60);
      this.input.focus();
      cx.notify();
    });
  }

  readScreen(address, cx) {
    cx.spawn(async (cx) => {
      let text = "";
      if (this.isDemo) {
        text = demo.screen(address);
      } else {
        try {
          const r = await hc(["read", address, "--lines", "30"]);
          if (r.code === 0) text = r.stdout;
        } catch (_e) { /* no screen: the text reply and Open remain */ }
      }
      if (this.reply?.address !== address) return;
      const found = parsePrompt(text);
      this.reply = { ...this.reply, options: found.options, question: found.question, reading: false, readAt: Date.now() };
      cx.notify();
    });
  }

  pollReply(cx) {
    const r = this.reply;
    if (!r || r.busy || r.reading || this.isDemo) return;
    // Answered in the terminal: the reply has nothing left to do.
    if (this.statusOf(r.address) !== "blocked") {
      this.reply = null;
      cx.notify();
      return;
    }
    const seq = this.src.agents().find((x) => x.address === r.address)?.seq;
    if (seq !== r.seq || Date.now() - (r.readAt ?? 0) > 6000) {
      this.reply = { ...r, seq, reading: true };
      this.readScreen(r.address, cx);
    }
  }

  // Presses the number of a choice. The panel's choices were read off the
  // screen a moment ago, and the agent may have moved on to another prompt
  // since, where the same number means something else. So the screen is read
  // again first, and the number goes only when the question and the choice at
  // that number are still the ones the panel showed.
  pick(option, cx) {
    const r = this.reply;
    if (!r || r.busy) return;
    const address = r.address;
    const shownQuestion = r.question ?? "";
    this.reply = { ...r, busy: true, note: `Pressing ${option.n}` };
    cx.notify();
    cx.spawn(async (cx) => {
      let ok = this.isDemo;
      let why = "";
      let screen = null;
      if (this.isDemo) {
        screen = demo.screen(address);
      } else {
        try {
          const res = await hc(["read", address, "--lines", "30"]);
          if (res.code === 0) screen = res.stdout;
          else why = hcError(res);
        } catch (e) {
          why = String(e?.message ?? e);
        }
      }
      if (this.reply?.address !== address) return;
      if (screen === null) {
        this.reply = { ...this.reply, busy: false, note: `Matrix couldn't read the agent's screen, so it pressed nothing. ${why}`.trim() };
        cx.notify();
        return;
      }
      const now = parsePrompt(screen);
      const still = now.options.find((o) => o.n === option.n);
      if (now.question !== shownQuestion || !still || still.label !== option.label) {
        const seq = this.src.agents().find((x) => x.address === address)?.seq ?? this.reply.seq;
        this.reply = {
          ...this.reply, busy: false, reading: false, readAt: Date.now(), seq,
          options: now.options, question: now.question,
          note: "The question changed, so Matrix pressed nothing. Check the new question and click again.",
        };
        cx.notify();
        return;
      }
      if (!this.isDemo) {
        try {
          const res = await hc(["keys", address, String(option.n)]);
          ok = res.code === 0;
          why = hcError(res);
        } catch (e) {
          why = String(e?.message ?? e);
        }
      }
      if (this.reply?.address !== address) return;
      this.reply = { ...this.reply, busy: false, note: ok ? `Pressed ${option.n}: ${cut(option.label, 40)}` : `The choice didn't go through. ${why}` };
      cx.notify();
      if (ok) {
        await cx.sleep(700);
        if (this.reply?.address === address && !this.isDemo) {
          this.reply = { ...this.reply, reading: true };
          this.readScreen(address, cx);
        }
      }
    });
  }

  // Sends the text field. A blocked Claude Code agent first gets Esc, which is
  // the prompt's "No, and tell Claude what to do differently" (or cancels a
  // question); the text then goes in as the agent's next message. Herdr refuses
  // to type into a blocked agent, so nothing ever lands on a dialog unseen.
  sendText(cx) {
    const r = this.reply;
    const text = this.input.value().trim();
    if (!r || r.busy || !text) return;
    const address = r.address;
    this.reply = { ...r, busy: true, note: "Sending" };
    cx.notify();
    cx.spawn(async (cx) => {
      const say = (note) => {
        if (this.reply?.address === address) this.reply = { ...this.reply, busy: false, note };
        cx.notify();
      };
      if (this.isDemo) {
        await cx.sleep(400);
        return say("Nothing was sent, because this is a sample agent.");
      }
      try {
        let force = false;
        if (this.statusOf(address) === "blocked") {
          if (!this.claudeAt(address)) return say("To answer this agent's prompt, click Open.");
          await hc(["keys", address, "esc"]);
          for (let i = 0; i < 25 && this.statusOf(address) === "blocked"; i++) await cx.sleep(200);
          if (this.statusOf(address) === "blocked") {
            // The status can lag the screen. Type only if the prompt is gone.
            const screen = await hc(["read", address, "--lines", "0"]);
            if (screen.code !== 0 || parsePrompt(screen.stdout).options.length > 0) {
              return say("The agent still shows its prompt. To answer it there, click Open.");
            }
            force = true;
          }
          await cx.sleep(300);
        }
        const res = await sendText(address, text, { force });
        if (res.code !== 0) return say(`The reply didn't go through. ${hcError(res)}`);
        this.input.set_value("");
        this.reply = null;
        notify({ title: "Reply sent", body: cut(text, 80), level: "success", timeout: 3000 });
        cx.notify();
      } catch (e) {
        say(`The reply didn't go through. ${String(e?.message ?? e)}`);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Drawing: pieces
  // ---------------------------------------------------------------------------

  // A status as a small glyph: a blinking dot, a "!" box, a dot or a ring.
  // Nothing here moves faster than the kit's blink: an always-on animation
  // makes Herdr repaint the whole window on every display refresh.
  glyph(status) {
    if (status === "working") return div().w(12).flex_none().flex().justify_center().child(dot(C.green, true, 7));
    if (status === "blocked") {
      return div().w(13).h(13).flex_none().rounded(3).bg(`${C.amber}33`).flex().items_center().justify_center()
        .font_family(FONT.mono).text_size(9.5).font_semibold().text_color(C.amber).child("!");
    }
    if (status === "done") return div().w(12).flex_none().flex().justify_center().child(dot(C.mint, false, 7));
    return div().w(12).flex_none().flex().justify_center().child(div().w(7).h(7).rounded(4).border_1().border_color(C.mute));
  }

  agentIcon(r, size = 22) {
    const colour = statusColour(r.a.status);
    const kind = this.logoOf(r.a);
    const dancer = kind ? this.dancers?.get(`${r.a.address}:${kind}`) : null;
    const mark = kind ? (dancer ? dancer.element() : logo(kind, size - 4, this.logoColour(r.a))) : programIcon(r.a.program, size - 6, C.soft);
    return div().relative().w(size).h(size).flex_none().flex().items_center().justify_center()
      .child(mark)
      .child(div().absolute().right(-3).bottom(-3).min_w(12).h(12).px(2).rounded(6).bg(C.black).border_1()
        .border_color(colour).flex().items_center().justify_center()
        .font_family(FONT.mono).text_size(8).text_color(colour).child(String(r.n)));
  }

  ctxMark(id, s) {
    const c = s?.context;
    if (c?.percent === undefined || c?.percent === null) return null;
    const p = c.percent;
    return div().id(id).flex_none().font_family(FONT.mono).text_size(10).text_color(tone(p, 80, 90))
      .tooltip(`The context window is ${Math.round(p)}% full: ${tokens(c.tokens)} of ${tokens(c.window)} tokens.${c.exact ? "" : " This is an estimate."}`)
      .child(`⛁ ${Math.round(p)}%`);
  }

  header(m) {
    const lim = this.tightest();
    const backing = (el) => el.bg(C.glass).rounded(3);
    const modeBtn = (mode, name, hint) => div().id(`recap-mode-${mode}`).w(20).h(18).flex().items_center().justify_center().rounded(3)
      .bg(this.mode === mode ? C.selected : C.glass).border_1().border_color(this.mode === mode ? C.edge : C.clear)
      .cursor_pointer().hover((s) => s.bg(C.veil)).tooltip(hint)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { this.setMode(mode); cx.notify(); })
      .child(icon(name, 12, this.mode === mode ? C.green : C.dim));
    const tip = m.groups.map((g) => `${g.name}: ${g.rows.length}`).join(". ");
    return div().id("recap-head").relative().w_full().h(HEADER_H).flex_none().overflow_hidden().border_b_1().border_color(C.rule)
      .child(this.rain.element())
      .child(h_flex().absolute().top(0).left(0).size_full().px(8).gap(6).items_center()
        .child(backing(div().px(4).font_family(FONT.mono).text_size(11).font_semibold().text_color(C.green).child("AGENTS")))
        .when(this.w >= 230 && m.order.length > 0, (el) => el.child(backing(h_flex().id("recap-counts").px(4).h(16).gap(5).items_center().tooltip(`${tip}.`)
          .children(m.groups.filter((g) => g.rows.length > 0).map((g) => h_flex().gap(2).items_center()
            .child(div().w(5).h(5).rounded(3).bg(statusColour(g.status)))
            .child(div().font_family(FONT.mono).text_size(10).text_color(statusColour(g.status)).child(String(g.rows.length))))))))
        .child(div().flex_1())
        .when(Boolean(lim), (el) => el.child(backing(div().id("recap-limit").px(4).font_family(FONT.mono).text_size(9.5)
          .text_color(lim.colour)
          .tooltip(`The ${lim.l.name === "Weekly" ? "weekly" : lim.l.name} limit is ${Math.round(lim.l.percent)}% used.${lim.l.resetsAt ? ` It resets ${moment(lim.l.resetsAt)}.` : ""}`)
          .child(lim.text.toUpperCase()))))
        .child(h_flex().gap(2)
          .child(modeBtn("list", "recap-list", "Show the agents as a list"))
          .child(modeBtn("blobs", "recap-blobs", "Show the agents as blobs"))));
  }

  groupHead(g) {
    const open = !this.folds.has(g.id);
    const colour = statusColour(g.status);
    return h_flex().id(g.id).h(24).flex_none().px(10).gap(6).items_center().cursor_pointer()
      .hover((s) => s.bg(C.veil))
      .on_click((_e, cx) => {
        if (open) this.folds.add(g.id);
        else this.folds.delete(g.id);
        this.saveFolds();
        cx.notify();
      })
      .child(div().font_family(FONT.mono).text_size(10).font_semibold().text_color(C.white).child(g.name.toUpperCase()))
      .child(div().font_family(FONT.mono).text_size(10).text_color(C.mute).child(String(g.rows.length)))
      .child(div().flex_1().h(1).bg(C.rule))
      .child(icon(open ? "down" : "chevron", 11, C.mute));
  }

  // The fold chevron under an agent's icon, with the count when folded.
  foldControl(r, count) {
    const id = `t-${r.a.address}`;
    const open = !this.folds.has(id);
    return h_flex().id(`fold-${r.a.address}`).h(14).px(1).gap(1).items_center().rounded(3).cursor_pointer()
      .hover((s) => s.bg(C.veil))
      .tooltip(open ? "Hide its sub-agents" : `Show its sub-agents (${count})`)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        if (open) this.folds.add(id);
        else this.folds.delete(id);
        this.saveFolds();
        cx.notify();
      })
      .child(icon(open ? "down" : "chevron", 10, C.mute))
      .when(!open, (el) => el.child(div().font_family(FONT.mono).text_size(9).text_color(C.mute).child(String(count))));
  }

  pinControl(a) {
    return div().id(`pin-${a.address}`).flex_none().p(1).rounded(3).cursor_pointer()
      .hover((s) => s.bg(C.veil))
      .tooltip(a.pinned ? "Unpin" : "Pin to the top of its group")
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        if (!this.isDemo) run("terminal.pin", { terminal: a.address, pinned: !a.pinned });
        this.hovered = null;
        cx.notify();
      })
      .child(icon(a.pinned ? "recap-unpin" : "pin", 12, C.soft));
  }

  replyChip(address, seq) {
    const on = this.reply?.address === address;
    return h_flex().id(`reply-${address}`).flex_none().h(16).px(5).gap(3).items_center().rounded(3)
      .border_1().border_color(C.amber).bg(on ? C.amber : C.clear)
      .cursor_pointer().hover((s) => s.bg(on ? C.amber : C.amberWash))
      .tooltip(on ? "Close the reply" : "Answer this agent from the list")
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => this.openReply(address, seq, cx))
      .child(icon("reply", 10, on ? C.black : C.amber))
      .child(div().font_family(FONT.mono).text_size(9).text_color(on ? C.black : C.amber).child("REPLY"));
  }

  row(r, now) {
    const { a, s } = r;
    const threads = r.subs.length + r.terms.length;
    const hovered = this.hovered === a.address;
    const d = this.doing(r, now);
    const when = this.since(a);
    return h_flex().id(`row-${a.address}`).w_full().pl(6).pr(8).py(5).gap(8).items_start().flex_none()
      .bg(a.focused ? C.veilHi : C.clear)
      .border_l_2().border_color(a.focused ? C.green : C.clear)
      .cursor_pointer().hover((st) => st.bg(C.veil))
      .on_hover((on, cx) => {
        if (on) this.hovered = a.address;
        else if (this.hovered === a.address) this.hovered = null;
        cx.notify();
      })
      .on_click(() => this.focus(a.address))
      .child(v_flex().w(22).flex_none().gap(5).items_center()
        .child(this.agentIcon(r))
        .when(threads > 0, (el) => el.child(this.foldControl(r, threads))))
      .child(v_flex().flex_1().min_w(0).gap(1)
        .child(h_flex().gap(6).items_center().min_w(0)
          .when(a.pinned, (el) => el.child(icon("pin", 10, C.mute)))
          .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(a.status === "idle" ? C.soft : C.white).child(this.name(r)))
          .child(hovered ? this.pinControl(a)
            : div().id(`when-${a.address}`).flex_none().font_family(FONT.mono).text_size(10).text_color(C.mute)
              .tooltip(when ? `Its status changed ${brief(now - when)} ago.` : "Matrix hasn't seen a change yet.")
              .child(when ? brief(now - when) : "")))
        .child(h_flex().gap(6).items_center().min_w(0)
          .child(div().flex_1().min_w(0).truncate().font_family(FONT.mono).text_size(9.5).text_color(C.mute).child(r.place.toUpperCase()))
          .child(this.ctxMark(`ctx-${a.address}`, s) ?? div()))
        .child(h_flex().gap(5).items_center().min_w(0)
          .when(a.status === "working", (el) => el.child(dot(C.green, true, 6)))
          .child(div().id(`doing-${a.address}`).flex_1().min_w(0).truncate().text_size(11.5).text_color(d.colour)
            .when(Boolean(d.detail), (el) => el.tooltip(d.detail))
            .child(d.text))
          .when(a.status === "blocked", (el) => el.child(this.replyChip(a.address, a.seq)))));
  }

  // The connector in front of a thread row: a line down and an elbow.
  connector(lines) {
    return lines.map((l) => div().self_start().mt(-4).w(9).h(15).mr(3).flex_none()
      .when(Boolean(l), (el) => el.border_l(1).border_color(C.rule))
      .when(l === "└" || l === "├", (el) => el.border_b(1).rounded_bl(5)));
  }

  subRow(r, x, last) {
    const failed = x.status === "failed";
    const word = failed ? "Failed" : x.tool ? toolName(x.tool) : SENTINEL_WORDS[sentinelPose(x)];
    const ctx = x.context ?? x.tokens;
    const what = x.description || x.type || "Sub-agent";
    return h_flex().id(`sub-${r.a.address}-${x.id}`).w_full().h(22).flex_none().pl(17).pr(8).items_center().cursor_pointer()
      .hover((st) => st.bg(C.veil))
      .tooltip(failed ? `${what}. This sub-agent failed.` : `${what}.${x.model ? ` It runs on ${modelName(x.model)}.` : ""}`)
      .on_click(() => this.focus(r.a.address))
      .children(this.connector([last ? "└" : "├"]))
      .child(div().mr(6).child(logo("claude", 13, failed ? C.red : C.green)))
      .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(failed ? C.red : C.soft).child(what))
      .when(Boolean(ctx) && !failed, (el) => el.child(div().flex_none().ml(6).font_family(FONT.mono).text_size(9).text_color(C.mute).child(tokens(ctx))))
      .child(div().flex_none().ml(6).max_w(70).truncate().font_family(FONT.mono).text_size(9).text_color(failed ? C.red : C.mute).child(word.toUpperCase()));
  }

  termRow(k) {
    const t = k.t;
    const st = k.status;
    const name = t.name || t.template || clean(t.title) || t.program?.name || t.address;
    return h_flex().id(`kid-${t.address}`).w_full().h(22).flex_none().pl(17).pr(8).items_center().cursor_pointer()
      .hover((s) => s.bg(C.veil))
      .tooltip(`${name}: ${STATUS_WORD[st] ?? st ?? "no status"}`)
      .on_click(() => this.focus(t.address))
      .children(this.connector(k.lines))
      .child(div().w(13).mr(6).flex().justify_center().child(programIcon(t.program, 12, C.soft)))
      .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(C.soft).child(name))
      .when(st === "blocked", (el) => el.child(div().ml(6).child(this.replyChip(t.address, null))))
      .child(div().ml(6).child(this.glyph(st)));
  }

  replyPanel(address) {
    const r = this.reply;
    const opts = r.options ?? [];
    const claude = this.claudeAt(address);
    const hint = this.src.session(address)?.asking
      ? "Your words cancel the question and go to the agent as your answer."
      : "Your words decline this request and go to the agent as your next message.";
    const warn = Boolean(r.note) && !/^(Pressed|Pressing|Sending|Nothing was sent)/.test(r.note);
    return v_flex().id(`panel-${address}`).mx(8).mb(6).p(8).gap(6).flex_none().rounded(4)
      .bg(C.glass).border_1().border_color(C.amber)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .when(Boolean(r.question), (el) => el.child(div().id(`q-${address}`).truncate().text_size(11.5).text_color(C.white)
        .tooltip(r.question).child(r.question)))
      .when(r.reading && r.options === null, (el) => el.child(div().text_size(11).text_color(C.mute).child("Reading its screen…")))
      .children(opts.map((o) => h_flex().id(`opt-${address}-${o.n}`).h(22).px(6).gap(6).items_center().rounded(3)
        .border_1().border_color(C.edge).cursor_pointer()
        .hover((s) => s.bg(C.veil).border_color(C.green))
        .tooltip(`${o.label}. To choose it, Matrix presses ${o.n} in the agent's terminal.`)
        .on_click((_e, cx) => this.pick(o, cx))
        .child(div().flex_none().font_family(FONT.mono).text_size(10).text_color(C.green).child(String(o.n)))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(C.white).child(o.label))))
      .when(claude, (el) => el
        .child(h_flex().gap(6).items_center()
          .child(div().flex_1().min_w(0).child(field(this.input, { focused: true, h: 26 })))
          .child(button(`send-${address}`, "Send", (_e, cx) => this.sendText(cx), { kind: "primary", small: true, disabled: r.busy })))
        .child(div().text_size(10.5).text_color(C.mute).child(hint)))
      .when(Boolean(r.note), (el) => el.child(div().text_size(10.5).text_color(warn ? C.amber : C.soft).child(r.note)))
      .when(!r.reading && (opts.length === 0 || !claude), (el) => el.child(h_flex().gap(6).items_center()
        .child(div().flex_1().text_size(10.5).text_color(C.mute)
          .child(opts.length === 0 ? "Its screen shows no choices to pick." : "To type a reply, open the agent."))
        .child(button(`open-${address}`, "Open", () => this.focus(address), { small: true }))));
  }

  rowsFor(r, now) {
    const out = [this.row(r, now)];
    if (r.a.status === "blocked" && this.reply?.address === r.a.address) out.push(this.replyPanel(r.a.address));
    if (this.folds.has(`t-${r.a.address}`)) return out;
    r.subs.forEach((x, i) => out.push(this.subRow(r, x, i === r.subs.length - 1 && r.terms.length === 0)));
    for (const k of r.terms) {
      out.push(this.termRow(k));
      if (k.status === "blocked" && this.reply?.address === k.t.address) out.push(this.replyPanel(k.t.address));
    }
    return out;
  }

  list(m) {
    const parts = [];
    for (const g of m.groups) {
      if (!g.rows.length) continue;
      parts.push(this.groupHead(g));
      if (this.folds.has(g.id)) continue;
      for (const r of g.rows) parts.push(...this.rowsFor(r, m.now));
    }
    return v_flex().id("recap-scroll").flex_1().min_h(0).overflow_y_scroll().pb(8).children(parts);
  }

  // ---------------------------------------------------------------------------
  // Blobs
  // ---------------------------------------------------------------------------

  blobs(m) {
    const width = Math.max(120, this.w);
    const pad = 10;
    const ref = Math.max(200_000, ...m.order.map((r) => r.s?.context?.tokens ?? 0));
    const clusters = m.order.map((r) => {
      const t = r.s?.context?.tokens ?? 0;
      const D = Math.round(18 + 38 * Math.sqrt(Math.min(1, t / ref)));
      const kids = [
        ...r.subs.map((x) => ({ key: `s-${x.id}`, colour: x.status === "failed" ? C.red : C.green, tip: `${x.description || x.type || "Sub-agent"}: ${x.status}`, address: r.a.address })),
        ...r.terms.filter((k) => k.lines.length === 1).map((k) => ({ key: `k-${k.t.address}`, colour: statusColour(k.status), tip: `${k.t.name || k.t.address}: ${STATUS_WORD[k.status] ?? k.status}`, address: k.t.address })),
      ].slice(0, 12);
      const B = kids.length ? D + 2 * (BLOB_GAP + BLOB_SUB) + 2 : D + 2;
      return { r, D, kids, B, W: Math.max(B, 52) };
    });
    let x = pad;
    let y = pad;
    let rowH = 0;
    for (const c of clusters) {
      if (x + c.W > width - pad && x > pad) {
        x = pad;
        y += rowH + 8;
        rowH = 0;
      }
      c.x = x;
      c.y = y;
      x += c.W + 8;
      rowH = Math.max(rowH, c.B + 14);
    }
    return v_flex().id("recap-blobs").flex_1().min_h(0).overflow_y_scroll()
      .child(div().relative().w_full().h(y + rowH + pad).flex_none().children(clusters.map((c) => this.cluster(c))));
  }

  cluster(c) {
    const { r, D, kids, B, W } = c;
    const mx = W / 2;
    const my = B / 2;
    const R = D / 2 + BLOB_GAP + BLOB_SUB / 2;
    const n = Math.max(6, kids.length);
    const at = kids.map((_k, i) => {
      const th = -Math.PI / 2 + ((i + 0.5) * 2 * Math.PI) / n;
      return [mx + R * Math.cos(th), my + R * Math.sin(th)];
    });
    const colour = statusColour(r.a.status);
    const name = this.name(r);
    const parts = [];
    if (kids.length) {
      let path = PathBuilder.stroke(1);
      for (const [px, py] of at) path = path.move_to(mx, my).line_to(px, py);
      parts.push(window.paint_path(path.build(), C.edge).absolute().top(0).left(0).w(W).h(B));
    }
    parts.push(div().id(`blob-${r.a.address}`).absolute().left(mx - D / 2).top(my - D / 2).w(D).h(D).rounded(D)
      .bg(colour).border_1().border_color(r.a.focused ? C.white : colour)
      .flex().items_center().justify_center().cursor_pointer()
      .hover((s) => s.border_color(C.white))
      .tooltip(`${r.place} · ${name}: ${STATUS_WORD[r.a.status] ?? r.a.status}${r.s?.context?.tokens ? ` · ${tokens(r.s.context.tokens)} tokens in context` : ""}`)
      .on_click(() => this.focus(r.a.address))
      .when(D >= 22, (el) => el.child(div().font_family(FONT.mono).text_size(D >= 34 ? 11 : 9).font_semibold().text_color(C.black).child(String(r.n)))));
    kids.forEach((k, i) => {
      const [px, py] = at[i];
      parts.push(div().id(`blob-${r.a.address}-${k.key}`).absolute().left(px - BLOB_SUB / 2).top(py - BLOB_SUB / 2).w(BLOB_SUB).h(BLOB_SUB).rounded(BLOB_SUB)
        .bg(k.colour).cursor_pointer().hover((s) => s.opacity(0.7))
        .tooltip(k.tip).on_click(() => this.focus(k.address)));
    });
    parts.push(div().absolute().left(0).top(B).w(W).h(14).truncate().text_center().font_family(FONT.mono).text_size(8.5)
      .text_color(r.a.status === "idle" ? C.mute : C.soft).child(cut(r.a.space_name || name, 12).toUpperCase()));
    return div().absolute().left(c.x).top(c.y).w(W).h(B + 14).children(parts);
  }

  // ---------------------------------------------------------------------------
  // The rail: the sidebar folded narrow
  // ---------------------------------------------------------------------------

  rail(m) {
    return v_flex().id("recap").size_full().bg(C.black).border_t_1().border_color(C.rule)
      .on_size_change((size, cx) => this.sized(size, cx))
      .child(v_flex().id("recap-rail").flex_1().min_h(0).pt(6).overflow_y_scroll()
        .children(m.order.map((r) => h_flex().id(`rail-${r.a.address}`).h(28).flex_none().px(6).gap(5).items_center().justify_center()
          .bg(r.a.focused ? C.veilHi : C.clear)
          .cursor_pointer().hover((s) => s.bg(C.veil))
          .tooltip(`${r.place} · ${this.name(r)}: ${STATUS_WORD[r.a.status] ?? r.a.status}`)
          .on_click(() => this.focus(r.a.address))
          .child(div().font_family(FONT.mono).text_size(10).text_color(r.a.focused ? C.green : C.soft).child(String(r.n)))
          .child(this.glyph(r.a.status)))))
      .child(h_flex().h(26).flex_none().items_center().justify_center()
        .child(div().id("recap-widen").px(6).text_size(13).text_color(C.mute).cursor_pointer()
          .hover((s) => s.text_color(C.white)).tooltip("Widen the sidebar")
          .on_click(() => widenSidebar()).child("»")));
  }

  sized(size, cx) {
    const changed = Math.round(size.width) !== Math.round(this.w) || Math.round(size.height) !== Math.round(this.h);
    this.w = size.width;
    this.h = size.height;
    this.rain.resize(size.width, HEADER_H);
    if (changed) cx.notify();
  }

  render() {
    const m = this.read();
    if (!this.isDemo) setAgentOrder(m.order.flatMap((r) => [r.a.address, ...r.terms.map((k) => k.t.address)]));
    if (this.w < RAIL_BELOW) return this.rail(m);
    const root = v_flex().id("recap").size_full().bg(C.black).border_t_1().border_color(C.rule).overflow_hidden()
      .on_size_change((size, cx) => this.sized(size, cx))
      .child(this.header(m));
    if (!m.order.length) {
      return root.child(v_flex().flex_1().items_center().justify_center()
        .child(empty("No agents yet.", "To start one, use the + menu in the tab bar.")));
    }
    return root.child(this.mode === "blobs" ? this.blobs(m) : this.list(m));
  }
}
