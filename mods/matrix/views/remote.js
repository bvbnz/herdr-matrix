// Remote, phone and profiles: the machines Herdr reaches and the SSH hosts it
// could, the phone (the Herdr mobile app, ntfy and Telegram pushes), a
// Telegram gateway that answers /agents, /reply and /status in your own
// private chat with the bot, profiles (sets of spaces to open together), and
// read-only lists of Claude Code skills, plugins and Herdr mods.
//
// The gateway is on while shared("matrix.gateway").on is true. One copy
// answers at a time: it holds a lease in data/matrix/gateway.json, which also
// keeps Telegram's offset and the last 10 messages. The bot token goes into
// request URLs only: never onto the screen, into a log or into a file here.

import { div } from "gpui-kit";
import { h_flex, v_flex, InputState } from "gpui-base";
import {
  exec, hc, run, agents, spaces, machines, terminals, focused, checking, openOverlay, shared, setShared,
  readTextFile, writeTextFile, knownAgents, appHome, home,
} from "herdr";
import { C, FONT } from "../kit/theme.js";
import { attach, detach, alertSettings, limits, codexLimits, dataDir, modDir, followed, sessionFor, claudeDir } from "../kit/store.js";
import { title, heading, label, tag, spinner, button, link, scroll, icon, field, Arm, rule } from "../kit/ui.js";
import { ago, moment, cut, plural, pct, tilde, base } from "../kit/format.js";
import { openUrl, openPath, runPython, PYTHON_MISSING } from "../kit/platform.js";
import { sendText } from "../kit/send.js";

const TELEGRAM = "https://api.telegram.org";
const GATEWAY_KEY = "matrix.gateway";
const GATEWAY_MS = 5000;
const LEASE_MS = 20_000;
const LOG_MAX = 10;
// How long the numbers /agents gave stay good for /reply.
const LISTED_MS = 10 * 60_000;
const MACHINES_MS = 15_000;
const INVENTORY_MS = 60_000;
const SKILLS_SHOWN = 6;
const MODS_SHOWN = 8;

const STATUS_WORDS = { working: "working", blocked: "needs you", done: "finished its turn", idle: "idle" };
const PUSH_WORDS = { blocked: "an agent needs you", done: "an agent finishes its turn", failed: "an agent fails", limit: "a limit passes 85% or 95%" };

export function gatewayOn() {
  const g = shared(GATEWAY_KEY);
  return g === true || Boolean(g?.on);
}

function gatewaySince() {
  const g = shared(GATEWAY_KEY);
  return g && typeof g === "object" && g.since ? g.since : 0;
}

/** Text with any bot token taken out, for the screen and the log. */
export function hideToken(text, token) {
  let s = String(text ?? "");
  if (token) s = s.split(token).join("[token]");
  return s.replace(/bot\d+:[A-Za-z0-9_-]+/g, "bot[token]");
}

function lastLine(text) {
  return String(text ?? "").trim().split("\n").filter(Boolean).pop() ?? "";
}

function firstLine(text) {
  return String(text ?? "").trim().split("\n").find((l) => l.trim()) ?? "";
}

/** `Host` names in an ssh config, without patterns, each with its HostName. */
export function sshHosts(text) {
  const out = [];
  let current = [];
  for (const raw of String(text ?? "").split("\n")) {
    const line = raw.replace(/#.*$/, "").trim();
    const m = /^(host|match)\s+(.+)$/i.exec(line);
    if (m) {
      current = m[1].toLowerCase() === "host" ? m[2].split(/\s+/).filter((h) => !/[*?!]/.test(h)) : [];
      for (const h of current) if (!out.some((x) => x.host === h)) out.push({ host: h, hostName: "", user: "" });
      continue;
    }
    const kv = /^(hostname|user)\s*=?\s*(\S+)/i.exec(line);
    if (kv) {
      for (const h of current) {
        const entry = out.find((x) => x.host === h);
        if (entry && kv[1].toLowerCase() === "hostname" && !entry.hostName) entry.hostName = kv[2];
        if (entry && kv[1].toLowerCase() === "user" && !entry.user) entry.user = kv[2];
      }
    }
  }
  return out;
}

function agentName(a) {
  return `${a.space_name} · ${a.tab_name}`;
}

function newId() {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

export default class Remote {
  init(_p, cx) {
    this.me = newId();
    this.arm = new Arm();
    this.added = null; // hc machine ls
    this.hosts = null; // ~/.ssh/config
    this.inventory = null; // skills, plugins, mods
    this.invError = null;
    this.repo = null;
    this.allSkills = false;
    this.allMods = false;
    this.checks = {}; // mod folder -> { busy, ok, text }
    this.profiles = null;
    this.profText = undefined;
    this.profNote = null;
    this.nameInput = InputState.new({ placeholder: "Name for the profile" });
    this.log = [];
    this.gw = { state: "off" };
    this.openNote = null; // { where, text }: a link or file that didn't open
    this.closed = false;
    attach(this, cx);
    if (checking()) return;
    cx.spawn(async (cx) => this.machinesLoop(cx));
    cx.spawn(async (cx) => this.inventoryLoop(cx));
    cx.spawn(async (cx) => this.gatewayLoop(cx));
    cx.spawn(async (cx) => {
      await this.loadProfiles();
      cx.notify();
    });
  }

  async close() {
    this.closed = true;
    detach(this);
    if (checking()) return;
    // Hand the gateway on at once, rather than when the lease runs out.
    try {
      const path = `${dataDir()}/gateway.json`;
      const text = await readTextFile(path);
      const st = JSON.parse(text ?? "{}");
      if (st?.owner === this.me) await writeTextFile(path, JSON.stringify({ ...st, owner: null }), text);
    } catch (_e) { /* the lease runs out by itself */ }
  }

  /** Opens a web page, or a file in the text editor; notes it under `where` when it doesn't open. */
  open(where, target, cx, { file = false } = {}) {
    cx.spawn(async (cx) => {
      const ok = file ? await openPath(target, { text: true }) : await openUrl(target);
      this.openNote = ok ? null : {
        where,
        text: file
          ? `${base(target)} didn't open. The file is at ${tilde(target, home())}.`
          : `The link didn't open. To see the page, go to ${target} in your browser.`,
      };
      cx.notify();
    });
  }

  /** Adds the note about a link or file that didn't open. */
  openNoteIn(el) {
    return el.child(div().px(6).pt(2).text_size(11).text_color(C.amber).child(this.openNote?.text ?? ""));
  }

  // ---------------------------------------------------------------------------
  // Machines and SSH hosts
  // ---------------------------------------------------------------------------

  async machinesLoop(cx) {
    for (let i = 0; ; i += 1) {
      if (this.closed) return;
      try {
        const r = await hc(["machine", "ls", "--json"]);
        this.added = r.code === 0 ? (JSON.parse(r.stdout).machines ?? []).filter((m) => !m.temporary) : (this.added ?? []);
      } catch (_e) {
        this.added = this.added ?? [];
      }
      if (i % 4 === 0) {
        try {
          this.hosts = sshHosts(await readTextFile(`${home()}/.ssh/config`));
        } catch (_e) {
          this.hosts = [];
        }
      }
      cx.notify();
      await cx.sleep(MACHINES_MS);
    }
  }

  machineRow(name, info) {
    const here = name === null;
    const list = machines().find((m) => (m.name ?? null) === name);
    const sp = spaces().filter((s) => (s.machine ?? null) === name).length;
    const ag = agents().filter((a) => (here ? !String(a.address).includes("/") : String(a.address).startsWith(`${name}/`))).length;
    let state = ["Reachable", C.green];
    let tip = here ? "This computer" : `${name} answers.`;
    if (!here) {
      const s = info?.state;
      if (s === "needs_login") {
        state = ["Needs a login", C.amber];
        tip = `To log in, run hc machine login ${name} in a terminal.`;
      } else if (list?.layout === "loading") {
        state = ["Connecting", C.amber];
      } else if (list?.layout === "unavailable" || (s && s !== "connected")) {
        state = ["Not reachable", C.red];
        tip = info?.why ? cut(info.why, 160) : `${name} doesn't answer.`;
      }
    }
    return h_flex().id(`mach-${name ?? "here"}`).gap(8).items_center().py(5).px(6).rounded(4).min_w(0).tooltip(tip)
      .child(icon("machine", 13, here ? C.pale : state[1]))
      .child(v_flex().flex_1().min_w(0)
        .child(div().truncate().text_size(12.5).text_color(C.white).child(here ? "This computer" : name))
        .child(div().truncate().text_size(11).text_color(C.pale).child(`${plural(sp, "space")}, ${plural(ag, "agent")}`)))
      .when(!here && info?.state === "needs_login", (el) => el.child(button(`login-${name}`, "Log in", () => {
        run("tab.new", { name: `Log in to ${name}`, argv: ["hc", "machine", "login", name] });
      }, { small: true })))
      .child(div().flex_none().font_family(FONT.mono).text_size(10).text_color(state[1]).child(state[0].toUpperCase()));
  }

  machinesBlock() {
    const added = this.added ?? [];
    const names = new Set(added.flatMap((m) => [m.name, m.target, m.host].filter(Boolean)));
    const hosts = (this.hosts ?? []).filter((h) => !names.has(h.host));
    return v_flex()
      .child(heading("Machines", button("mach-add", "Add a machine", () => openOverlay({ mod: "machine-add", kind: "dialog", width: 560 }), { small: true })))
      .child(this.machineRow(null, null))
      .children(added.map((m) => this.machineRow(m.name, m)))
      .when(this.added !== null && added.length === 0, (el) => el.child(div().px(6).pt(2).text_size(11).text_color(C.dim)
        .child("No other machines. To reach another computer over SSH, add it here.")))
      .child(div().pt(10).pb(4).child(label("SSH hosts in ~/.ssh/config", C.dim)))
      .when(this.hosts !== null && hosts.length === 0, (el) => el.child(div().px(6).text_size(11).text_color(C.dim)
        .child((this.hosts ?? []).length ? "Every SSH host is added." : "No SSH hosts in ~/.ssh/config.")))
      .children(hosts.map((h) => h_flex().id(`host-${h.host}`).gap(8).items_center().py(4).px(6).rounded(4).min_w(0)
        .child(div().flex_none().font_family(FONT.mono).text_size(11.5).text_color(C.white).child(h.host))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(C.dim)
          .child(h.hostName ? `${h.user ? `${h.user}@` : ""}${h.hostName}` : ""))
        .child(button(`host-add-${h.host}`, "Add", () => run("tab.new", { name: `Add ${h.host}`, argv: ["hc", "machine", "add", h.host] }), {
          small: true, title: `Opens a tab that runs hc machine add ${h.host}, so you can answer its questions.`,
        }))));
  }

  // ---------------------------------------------------------------------------
  // Phone
  // ---------------------------------------------------------------------------

  phoneBlock() {
    const a = alertSettings();
    const ntfy = Boolean(a.ntfy.topic);
    const tg = Boolean(a.telegram.token && a.telegram.chat);
    const events = Object.keys(PUSH_WORDS).filter((k) => a.push[k]).map((k) => PUSH_WORDS[k]);
    const when = events.length > 1 ? `${events.slice(0, -1).join(", ")} or ${events[events.length - 1]}` : events[0];
    const setUp = (on) => div().flex_none().font_family(FONT.mono).text_size(10).text_color(on ? C.green : C.dim).child(on ? "SET UP" : "NOT SET UP");
    return v_flex()
      .child(heading("Phone"))
      .child(h_flex().gap(8).items_center().px(6).py(4).min_w(0)
        .child(icon("phone", 13, C.pale))
        .child(div().flex_1().min_w(0).text_size(12).text_color(C.white).child("Herdr has an app for your phone."))
        .child(link("phone-app", "Open", (_e, cx) => this.open("phone", "https://herdr.dev/mobile/", cx))))
      .when(this.openNote?.where === "phone", (el) => this.openNoteIn(el))
      .child(h_flex().gap(8).items_center().justify_between().px(6).py(3)
        .child(div().text_size(12).text_color(C.pale).child("Pushes through ntfy")).child(setUp(ntfy)))
      .child(h_flex().gap(8).items_center().justify_between().px(6).py(3)
        .child(div().text_size(12).text_color(C.pale).child("Pushes through Telegram")).child(setUp(tg)))
      .when((ntfy || tg) && Boolean(when), (el) => el.child(div().px(6).pt(2).text_size(11).text_color(C.dim)
        .child(`You get a push when ${when}.`)))
      .when(!ntfy && !tg, (el) => el.child(div().px(6).pt(2).text_size(11).text_color(C.dim)
        .child("To get pushes on your phone, set up ntfy or Telegram in Matrix settings.")))
      .child(h_flex().px(6).pt(8).child(button("phone-settings", "Open Matrix settings", () => openOverlay({
        mod: "matrix", props: { view: "settings" }, kind: "window", key: "matrix-settings", width: 560, height: 560,
      }), { small: true })));
  }

  // ---------------------------------------------------------------------------
  // Telegram gateway
  // ---------------------------------------------------------------------------

  async gatewayLoop(cx) {
    for (;;) {
      if (this.closed) return;
      const before = JSON.stringify([this.gw, this.log]);
      try {
        await this.gatewayTick();
      } catch (e) {
        this.gw = { state: "error", text: hideToken(e?.message ?? e, alertSettings().telegram.token), at: Date.now() };
      }
      if (JSON.stringify([this.gw, this.log]) !== before) cx.notify();
      await cx.sleep(GATEWAY_MS);
    }
  }

  async gatewayTick() {
    const { token, chat } = alertSettings().telegram;
    const path = `${dataDir()}/gateway.json`;
    let text = null;
    try {
      text = await readTextFile(path);
    } catch (_e) { /* not there yet */ }
    let st = {};
    try {
      st = JSON.parse(text ?? "{}") ?? {};
    } catch (_e) {
      st = {};
    }
    this.log = Array.isArray(st.log) ? st.log : [];
    if (!gatewayOn() || !token || !chat) {
      this.gw = { state: "off" };
      return;
    }
    const now = Date.now();
    if (st.owner && st.owner !== this.me && now - (st.at ?? 0) < LEASE_MS) {
      this.gw = { state: "other" };
      return;
    }
    // Take the lease first, so two copies never answer the same message.
    const next = { ...st, owner: this.me, at: now, log: this.log };
    let held = JSON.stringify(next);
    try {
      await writeTextFile(path, held, text);
    } catch (_e) {
      this.gw = { state: "other" };
      return;
    }
    let res;
    try {
      const r = await fetch(`${TELEGRAM}/bot${token}/getUpdates?timeout=0${next.offset ? `&offset=${next.offset}` : ""}`);
      res = await r.json();
    } catch (e) {
      this.gw = { state: "error", text: hideToken(e?.message ?? e, token), at: now };
      return;
    }
    if (!res?.ok) {
      this.gw = { state: "error", text: hideToken(res?.description ?? "Telegram refused the request.", token), at: now };
      return;
    }
    const since = gatewaySince();
    // Save the new offset before acting on each message, so a message is
    // answered at most once even if another copy takes over meanwhile.
    const commit = async () => {
      next.at = Date.now();
      const t = JSON.stringify(next);
      await writeTextFile(path, t, held);
      held = t;
    };
    for (const u of res.result ?? []) {
      next.offset = Math.max(next.offset ?? 0, u.update_id + 1);
      const m = u.message;
      const fresh = Boolean(m) && typeof m.text === "string" && !(since && m.date * 1000 < since - 5000);
      // Only a private chat with the bot, from the person whose chat ID is set.
      // In a group, chat.id is the group's and anyone in it could send commands.
      const isPrivate = fresh && m.chat?.type === "private";
      // A forwarded message carries someone else's words, so it is never a
      // command, even in the person's own chat.
      const forwarded = fresh && Boolean(m.forward_origin || m.forward_date || m.forward_from || m.forward_from_chat || m.forward_sender_name);
      const fromChat = isPrivate && !forwarded && String(m.from?.id) === String(chat).trim();
      if (fresh && !isPrivate) this.note(next, "note", "Ignored a message from a group chat. The gateway answers only your own private chat.");
      else if (forwarded) this.note(next, "note", "Ignored a forwarded message. The gateway answers only what you type in your private chat.");
      else if (fresh && !fromChat) this.note(next, "note", "Ignored a message from another person. The gateway answers only your own private chat.");
      if (fromChat) this.note(next, "in", m.text);
      try {
        await commit();
      } catch (_e) {
        this.gw = { state: "other" };
        return;
      }
      if (!fromChat) continue;
      const reply = await this.answer(m.text, next);
      try {
        const r = await fetch(`${TELEGRAM}/bot${token}/sendMessage`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: m.chat.id, text: reply.slice(0, 4000) }),
        });
        const sent = await r.json().catch(() => null);
        this.note(next, sent?.ok === false ? "note" : "out", sent?.ok === false ? `Telegram didn't take the answer: ${hideToken(sent.description, token)}` : reply);
      } catch (e) {
        this.note(next, "note", `The answer didn't send: ${hideToken(e?.message ?? e, token)}`);
      }
      this.log = next.log;
    }
    try {
      await commit();
    } catch (_e) { /* the next tick reads it again */ }
    this.log = next.log;
    this.gw = { state: "on", at: Date.now() };
  }

  note(state, dir, text) {
    state.log = [...(state.log ?? []), { at: Date.now(), dir, text: String(text).slice(0, 600) }].slice(-LOG_MAX);
  }

  /**
   * The gateway's answer to one message from the person's chat. `state` is the
   * gateway's saved state: /agents keeps the addresses it numbered there, with
   * the time, and /reply finds its agent in that list, so a number always
   * means the agent the person saw next to it.
   */
  async answer(text, state) {
    const words = text.trim().split(/\s+/);
    const cmd = (words[0] ?? "").toLowerCase().replace(/@.*$/, "");
    const list = agents();
    if (cmd === "/agents") {
      state.listed = { at: Date.now(), addresses: list.map((a) => a.address) };
      if (!list.length) return "No agents are running.";
      const lines = list.map((a, i) => `${i + 1}. ${agentName(a)}: ${STATUS_WORDS[a.status] ?? a.status}`);
      lines.push("These numbers work with /reply for 10 minutes.");
      return lines.join("\n");
    }
    if (cmd === "/status") {
      const lines = limits().map((l) => `${l.name}: ${pct(l.percent)} used${l.resetsAt ? `, resets ${moment(l.resetsAt)}` : ""}`);
      for (const l of codexLimits()) lines.push(`Codex ${l.kind === "five_hour" ? "5-hour" : "weekly"}: ${pct(l.percent)} used`);
      if (!lines.length) lines.push("Claude Code hasn't reported its limits.");
      const count = (s) => list.filter((a) => a.status === s).length;
      const parts = [["working", "working"], ["blocked", "need you"], ["done", "finished"], ["idle", "idle"]]
        .filter(([s]) => count(s) > 0).map(([s, w]) => `${count(s)} ${w}`);
      lines.push(list.length ? `Agents: ${parts.join(", ")}.` : "No agents are running.");
      return lines.join("\n");
    }
    if (cmd === "/reply") {
      const n = Number(words[1]);
      const body = text.trim().replace(/^\S+\s+\S+\s*/, "");
      if (!Number.isInteger(n) || n < 1 || words.length < 3 || !body) {
        return "To reply to an agent, send /reply, its number and your text. For example: /reply 2 Run the tests.";
      }
      const listed = state?.listed;
      if (!listed || !Array.isArray(listed.addresses) || !(Date.now() - (listed.at ?? 0) < LISTED_MS)) {
        return "The agent numbers are more than 10 minutes old, or you haven't asked for them yet. To see them, send /agents again, then send your reply.";
      }
      const address = listed.addresses[n - 1];
      if (!address) return `The last list has no agent ${n}. To see the numbers, send /agents again.`;
      const ag = list.find((a) => a.address === address);
      if (!ag) return `Agent ${n} from the last list has gone, so nothing was sent. To see the agents now, send /agents again.`;
      try {
        const r = await sendText(ag.address, body);
        return r.code === 0 ? `Sent to agent ${n}, ${agentName(ag)}.` : `Agent ${n}, ${agentName(ag)}, didn't get the text: ${cut(lastLine(r.stderr || r.stdout), 200)}`;
      } catch (e) {
        return `Agent ${n}, ${agentName(ag)}, didn't get the text: ${cut(String(e?.message ?? e), 200)}`;
      }
    }
    return "Send /agents, /reply <number> <text> or /status.";
  }

  switchEl(id, on, flip, disabled) {
    const el = h_flex().id(id).flex_none().w(32).h(18).px(2).items_center().rounded(9).border_1()
      .border_color(disabled ? C.faint : on ? C.green : C.edge).bg(on && !disabled ? C.green : C.black)
      .when(on, (e) => e.justify_end())
      .child(div().w(12).h(12).rounded(6).bg(disabled ? C.faint : on ? C.black : C.dim));
    return disabled ? el : el.cursor_pointer().on_click((_e, cx) => { flip(!on); cx.notify(); });
  }

  gatewayBlock() {
    const { token, chat } = alertSettings().telegram;
    const ready = Boolean(token && chat);
    const on = gatewayOn();
    const g = this.gw;
    let status = null;
    if (on && ready) {
      if (g.state === "error") status = [`Telegram didn't answer: ${cut(g.text, 140)}`, C.red];
      else if (g.state === "other") status = ["Another Matrix panel answers Telegram.", C.dim];
      else if (g.state === "on") status = [`Checks Telegram every 5 seconds. It last checked ${ago(g.at)}.`, C.dim];
      else status = ["Starting.", C.dim];
    }
    const command = (cmdText, what) => h_flex().gap(8).items_start().px(6).py(1).min_w(0)
      .child(div().flex_none().w(122).font_family(FONT.mono).text_size(11).text_color(C.white).child(cmdText))
      .child(div().flex_1().min_w(0).text_size(11.5).text_color(C.pale).child(what));
    return v_flex()
      .child(heading("Telegram gateway"))
      .child(h_flex().gap(10).items_center().px(6).py(4)
        .child(this.switchEl("gw-switch", on, (v) => setShared(GATEWAY_KEY, v ? { on: true, since: Date.now() } : { on: false }), !ready))
        .child(div().flex_1().text_size(12.5).text_color(ready ? C.white : C.dim).child("Answer commands from your private Telegram chat")))
      .when(!ready, (el) => el.child(div().px(6).pb(4).text_size(11).text_color(C.dim)
        .child("To use the gateway, set a Telegram bot token and chat ID in Matrix settings.")))
      .when(Boolean(status), (el) => el.child(div().px(6).pb(4).text_size(11).text_color(status[1]).child(status[0])))
      .child(div().px(6).pt(4).pb(2).text_size(11).text_color(C.dim).child("The gateway works only in a private chat between you and your bot. It answers these commands:"))
      .child(command("/agents", "Lists each agent's number, name and status."))
      .child(command("/reply 2 <text>", "Sends your text to agent 2 in your last /agents list."))
      .child(command("/status", "Shows your Claude Code limits."))
      .child(div().pt(8).pb(4).child(label("Last 10 messages", C.dim)))
      .when(this.log.length === 0, (el) => el.child(div().px(6).text_size(11).text_color(C.dim).child("No messages.")))
      .children(this.log.slice().reverse().map((m, i) => h_flex().id(`gw-log-${i}`).gap(6).items_start().px(6).py(2).min_w(0)
        .tooltip(cut(m.text, 300))
        .child(div().flex_none().w(46).font_family(FONT.mono).text_size(10).text_color(C.dim).child(moment(m.at, true)?.split(" ").pop() ?? ""))
        .child(div().flex_none().w(10).font_family(FONT.mono).text_size(11)
          .text_color(m.dir === "in" ? C.green : m.dir === "out" ? C.pale : C.amber).child(m.dir === "in" ? "›" : m.dir === "out" ? "‹" : "!"))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(m.dir === "in" ? C.white : m.dir === "out" ? C.pale : C.amber)
          .child(cut(m.text, 160)))));
  }

  // ---------------------------------------------------------------------------
  // Profiles
  // ---------------------------------------------------------------------------

  async loadProfiles() {
    try {
      this.profText = await readTextFile(`${dataDir()}/profiles.json`);
      this.profiles = JSON.parse(this.profText ?? "{}").profiles ?? [];
    } catch (_e) {
      this.profText = undefined;
      this.profiles = this.profiles ?? [];
    }
  }

  async writeProfiles(list) {
    const path = `${dataDir()}/profiles.json`;
    const text = `${JSON.stringify({ profiles: list }, null, 1)}\n`;
    for (let i = 0; i < 2; i += 1) {
      try {
        if (this.profText === undefined) this.profText = await readTextFile(path);
        await writeTextFile(path, text, this.profText);
        this.profText = text;
        this.profiles = list;
        return true;
      } catch (_e) {
        this.profText = undefined;
      }
    }
    return false;
  }

  /** The open spaces, each with its folder, machine and its agents' start commands. */
  async snapshot() {
    const sp = spaces();
    const known = new Map();
    for (const m of [...new Set(sp.map((s) => s.machine ?? null))]) {
      try {
        known.set(m, await knownAgents(m ? { on: m } : undefined));
      } catch (_e) {
        known.set(m, []);
      }
    }
    const term = new Map(terminals().map((t) => [t.address, t]));
    return sp.map((s) => ({
      name: s.name,
      named: Boolean(s.named),
      folder: s.folder,
      machine: s.machine ?? null,
      agents: agents().filter((a) => a.space === s.id).map((a) => {
        const prog = (known.get(s.machine ?? null) ?? []).find((k) => k.key === a.program?.key);
        const t = term.get(a.address);
        const argv0 = t?.foreground?.argv?.[0];
        // Where the agent works now, which can differ from where its space started.
        const cwd = t?.foreground?.cwd ?? t?.cwd ?? null;
        return { tab: a.tab_name, program: a.program?.name ?? a.app ?? "", argv: prog?.run ?? (argv0 ? [argv0] : []), cwd };
      }).filter((x) => x.argv.length > 0),
    }));
  }

  saveProfile(cx) {
    cx.spawn(async (cx) => {
      await this.loadProfiles();
      const list = this.profiles ?? [];
      const name = this.nameInput.value().trim() || `Profile ${list.length + 1}`;
      const profile = { id: newId(), name, savedAt: Date.now(), spaces: await this.snapshot() };
      const ok = await this.writeProfiles([...list, profile]);
      this.profNote = ok
        ? { id: profile.id, text: `Saved ${plural(profile.spaces.length, "space")} as ${name}.`, colour: C.green }
        : { id: null, text: "The profile didn't save. Try again.", colour: C.red };
      if (ok) this.nameInput.set_value("");
      cx.notify();
    });
  }

  openProfile(p, cx) {
    if (!this.arm.press(`open-${p.id}`)) {
      cx.timer.after(4100, (cx) => cx.notify());
      cx.notify();
      return;
    }
    cx.spawn(async (cx) => {
      let extras = 0;
      for (const sp of p.spaces) {
        const before = new Set(spaces().map((s) => s.id));
        const args = { name: sp.name, folder: sp.agents[0]?.cwd ?? sp.folder, machine: sp.machine ?? "", focus: false };
        if (sp.agents[0]) args.argv = sp.agents[0].argv;
        run("space.new", args);
        if (sp.agents.length > 1) {
          await cx.sleep(600);
          const made = spaces().find((s) => !before.has(s.id));
          if (made) {
            for (const extra of sp.agents.slice(1)) {
              run("tab.new", { space: made.id, folder: extra.cwd ?? sp.folder, argv: extra.argv, focus: false });
              extras += 1;
            }
          }
        }
      }
      this.profNote = { id: p.id, text: `Opened ${plural(p.spaces.length, "space")}${extras ? ` and ${plural(extras, "more tab")}` : ""}.`, colour: C.green };
      cx.notify();
    });
  }

  deleteProfile(p, cx) {
    if (!this.arm.press(`del-${p.id}`)) {
      cx.timer.after(4100, (cx) => cx.notify());
      cx.notify();
      return;
    }
    cx.spawn(async (cx) => {
      await this.loadProfiles();
      const ok = await this.writeProfiles((this.profiles ?? []).filter((x) => x.id !== p.id));
      this.profNote = ok ? { id: null, text: `Deleted ${p.name}.`, colour: C.pale } : { id: p.id, text: "The profile didn't delete. Try again.", colour: C.red };
      cx.notify();
    });
  }

  profileCard(p) {
    const agentsIn = p.spaces.reduce((n, s) => n + s.agents.length, 0);
    const openArmed = this.arm.armed(`open-${p.id}`);
    const delArmed = this.arm.armed(`del-${p.id}`);
    const note = this.profNote?.id === p.id ? this.profNote : null;
    return v_flex().id(`prof-${p.id}`).gap(4).p(8).mb(6).rounded(5).border_1().border_color(C.line).bg(C.glass)
      .child(h_flex().gap(8).items_center().min_w(0)
        .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_semibold().text_color(C.white).child(p.name))
        .child(div().flex_none().text_size(10.5).text_color(C.dim).child(`Saved ${moment(p.savedAt) ?? ""}`)))
      .child(div().text_size(11).text_color(C.pale).child(`${plural(p.spaces.length, "space")}, ${plural(agentsIn, "agent")}`))
      .child(div().truncate().text_size(11).text_color(C.dim).child(p.spaces.map((s) => s.name).join(", ")))
      .child(h_flex().gap(6).pt(4)
        .child(button(`prof-open-${p.id}`, openArmed ? `Click again to open ${plural(p.spaces.length, "space")}` : "Open", (_e, cx) => this.openProfile(p, cx), {
          small: true, kind: openArmed ? "primary" : "plain",
        }))
        .child(button(`prof-del-${p.id}`, delArmed ? "Click again to delete" : "Delete", (_e, cx) => this.deleteProfile(p, cx), { small: true, kind: "danger" })))
      .when(Boolean(note), (el) => el.child(div().text_size(11).text_color(note.colour).child(note.text)));
  }

  profilesBlock() {
    const list = this.profiles ?? [];
    const loose = this.profNote && !list.some((p) => p.id === this.profNote.id) ? this.profNote : null;
    return v_flex()
      .child(heading("Profiles"))
      .child(div().px(6).pb(6).text_size(11.5).text_color(C.pale).child("A profile is a set of spaces that you open together."))
      .child(v_flex().gap(6).px(6).pb(8)
        .child(field(this.nameInput, { h: 28 }))
        .child(h_flex().child(button("prof-save", "Save the open spaces as a profile", (_e, cx) => this.saveProfile(cx), {
          small: true, kind: "primary", disabled: spaces().length === 0,
        }))))
      .when(Boolean(loose), (el) => el.child(div().px(6).pb(6).text_size(11).text_color(loose.colour).child(loose.text)))
      .when(this.profiles !== null && list.length === 0, (el) => el.child(div().px(6).text_size(11).text_color(C.dim).child("No saved profiles.")))
      .child(v_flex().px(2).children(list.slice().reverse().map((p) => this.profileCard(p))));
  }

  // ---------------------------------------------------------------------------
  // Skills, plugins and mods
  // ---------------------------------------------------------------------------

  /** The repo of the agent in view, for its own skills. */
  async repoInView() {
    const ag = followed();
    const t = ag ? terminals().find((x) => x.address === ag.address) : null;
    const cwd = (t?.foreground?.cwd ?? t?.cwd ?? (ag ? sessionFor(ag.address)?.cwd : null)) ?? focused()?.cwd;
    if (!cwd || (ag && String(ag.address).includes("/"))) return null;
    try {
      const r = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, timeout: 5000 });
      return r.code === 0 ? r.stdout.trim() : null;
    } catch (_e) {
      return null;
    }
  }

  async inventoryLoop(cx) {
    let at = 0;
    for (;;) {
      if (this.closed) return;
      const repo = await this.repoInView();
      if (repo !== this.repo || Date.now() - at >= INVENTORY_MS) {
        this.repo = repo;
        try {
          const r = await runPython(`${modDir()}/helpers/remote-inventory.py`, [JSON.stringify({ repo, appHome: appHome() })], { timeout: 10_000 });
          if (r.stderr === PYTHON_MISSING) throw new Error(PYTHON_MISSING);
          if (r.code !== 0) throw new Error(lastLine(r.stderr) || "The list helper stopped without output.");
          this.inventory = JSON.parse(r.stdout);
          this.invError = null;
          at = Date.now();
        } catch (e) {
          const why = String(e?.message ?? e);
          this.invError = why === PYTHON_MISSING ? why : cut(why, 160); // keep the last list and try again in 5 seconds
        }
        cx.notify();
      }
      await cx.sleep(5000);
    }
  }

  skillRow(s, i) {
    return h_flex().id(`skill-${s.scope}-${i}`).gap(8).items_center().py(4).px(6).rounded(4).min_w(0)
      .tooltip(cut(s.description || s.name, 300))
      .child(icon("skill", 12, C.dim))
      .child(v_flex().flex_1().min_w(0)
        .child(div().truncate().font_family(FONT.mono).text_size(11.5).text_color(C.white).child(s.name))
        .child(div().truncate().text_size(11).text_color(C.pale).child(s.description || "No description.")))
      .child(link(`skill-open-${s.scope}-${i}`, "Open", (_e, cx) => this.open("skills", s.path, cx, { file: true })));
  }

  skillsBlock() {
    const inv = this.inventory;
    const claude = tilde(claudeDir(), home());
    if (!inv) {
      const missing = this.invError === PYTHON_MISSING;
      return v_flex().child(heading("Skills and plugins")).child(div().px(6).text_size(11).text_color(missing ? C.amber : this.invError ? C.red : C.dim)
        .child(missing ? PYTHON_MISSING : this.invError ? `The skills didn't load: ${this.invError}` : "Reading your skills…"));
    }
    const mine = inv.skills.filter((s) => s.scope === "personal");
    const repo = inv.skills.filter((s) => s.scope === "repo");
    const shown = this.allSkills ? mine : mine.slice(0, SKILLS_SHOWN);
    return v_flex()
      .child(heading("Skills and plugins"))
      .when(this.openNote?.where === "skills", (el) => this.openNoteIn(el))
      .child(div().pb(2).child(label(`Your skills · ${mine.length}`, C.dim)))
      .when(mine.length === 0, (el) => el.child(div().px(6).text_size(11).text_color(C.dim).child(`No skills in ${claude}/skills.`)))
      .children(shown.map((s, i) => this.skillRow(s, i)))
      .when(mine.length > SKILLS_SHOWN, (el) => el.child(div().id("skills-all").px(6).py(3).text_size(11).text_color(C.white).underline()
        .cursor_pointer().hover((st) => st.text_color(C.white))
        .on_click((_e, cx) => { this.allSkills = !this.allSkills; cx.notify(); })
        .child(this.allSkills ? "Show fewer skills" : `Show all ${mine.length} skills`)))
      .when(repo.length > 0, (el) => el
        .child(div().pt(8).pb(2).child(label(`Skills in ${this.repo ? this.repo.split("/").pop() : "this repo"} · ${repo.length}`, C.dim)))
        .children(repo.map((s, i) => this.skillRow(s, i))))
      .child(div().pt(8).pb(2).child(label(`Plugins · ${inv.plugins.length}`, C.dim)))
      .when(inv.plugins.length === 0, (el) => el.child(div().px(6).text_size(11).text_color(C.dim).child(`No plugins in ${claude}/settings.json.`)))
      .children(inv.plugins.map((p, i) => h_flex().id(`plug-${i}`).gap(8).items_center().py(3).px(6).min_w(0).tooltip(p.id)
        .child(div().flex_1().min_w(0).truncate().font_family(FONT.mono).text_size(11.5).text_color(p.on ? C.white : C.dim).child(p.name))
        .child(div().flex_none().max_w(150).truncate().text_size(10.5).text_color(C.dim).child(p.marketplace))
        .child(tag(p.on ? "On" : "Off", p.on ? C.green : C.dim))));
  }

  checkMod(m, cx) {
    this.checks[m.folder] = { busy: true };
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await exec("herdr-app", ["check", m.path], { timeout: 60_000 });
        this.checks[m.folder] = r.code === 0
          ? { ok: true, text: "Check passed." }
          : { ok: false, text: cut(firstLine(r.stderr) || lastLine(r.stdout) || "Check failed.", 160) };
      } catch (e) {
        this.checks[m.folder] = { ok: false, text: cut(String(e?.message ?? e), 160) };
      }
      cx.notify();
    });
  }

  modsBlock() {
    const list = this.inventory?.mods ?? [];
    const sorted = [...list.filter((m) => !m.shipped), ...list.filter((m) => m.shipped)];
    const shown = this.allMods ? sorted : sorted.slice(0, MODS_SHOWN);
    return v_flex()
      .child(heading("Mods", link("mods-more", "Find more mods", (_e, cx) => this.open("mods", "https://herdr.dev/mods", cx))))
      .when(this.openNote?.where === "mods", (el) => this.openNoteIn(el))
      .when(this.inventory !== null && list.length === 0, (el) => el.child(div().px(6).text_size(11).text_color(C.dim).child("No mods in ~/.config/herdr-app/mods.")))
      .children(shown.map((m) => {
        const c = this.checks[m.folder];
        return v_flex().py(3).px(6).gap(2)
          .child(h_flex().gap(8).items_center().min_w(0)
            .child(icon("mod", 12, C.dim))
            .child(v_flex().flex_1().min_w(0)
              .child(div().truncate().text_size(12).text_color(C.white).child(m.title || m.folder))
              .child(div().truncate().font_family(FONT.mono).text_size(10.5).text_color(C.dim).child(m.folder)))
            .child(tag(m.shipped ? "Herdr" : "Personal", m.shipped ? C.dim : C.mint))
            .child(c?.busy ? div().w(52).flex().justify_center().child(spinner(C.green))
              : button(`mod-check-${m.folder}`, "Check", (_e, cx) => this.checkMod(m, cx), { small: true, title: `Runs herdr-app check on ${m.folder}.` })))
          .when(Boolean(c && !c.busy), (el) => el.child(div().pl(20).text_size(11).text_color(c.ok ? C.green : C.red).child(c.text)));
      }))
      .when(sorted.length > MODS_SHOWN, (el) => el.child(div().id("mods-all").px(6).py(3).text_size(11).text_color(C.white).underline()
        .cursor_pointer().hover((st) => st.text_color(C.white))
        .on_click((_e, cx) => { this.allMods = !this.allMods; cx.notify(); })
        .child(this.allMods ? "Show fewer mods" : `Show all ${sorted.length} mods`)));
  }

  render() {
    const gap = () => div().pt(8).child(rule());
    return v_flex().id("remote").size_full().bg(C.black)
      .child(title("Machines, phone, profiles, skills and mods"))
      .child(scroll("remote-scroll").px(10).pb(16)
        .child(this.machinesBlock())
        .child(gap())
        .child(this.phoneBlock())
        .child(gap())
        .child(this.gatewayBlock())
        .child(gap())
        .child(this.profilesBlock())
        .child(gap())
        .child(this.skillsBlock())
        .child(gap())
        .child(this.modsBlock()));
  }
}
