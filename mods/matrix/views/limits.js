// The limits panel: the Claude account in use and what's left of each limit,
// Claude Code's and Codex's, with a projection to each reset. Under them, the
// other accounts on this Mac, extra usage, other agents that have no limits
// to read, and the week's spend at API prices.

import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { agents, run, shared, home } from "herdr";
import { C, FONT, tone, URGENT_AT } from "../kit/theme.js";
import { attach, detach, store, limits, codexLimits, account, week, sessions, refreshUsage } from "../kit/store.js";
import { span, ago, moment, modelName, family, pct, dollars, tilde, cut, plural, pace } from "../kit/format.js";
import { title, heading, muted, bar, tag, spinner, button, empty, scroll, icon, glass, rule, kv } from "../kit/ui.js";
import { presenting } from "../kit/present.js";

// Agents Herdr knows by their own report, as a person names them.
const APP_NAMES = {
  gemini: "Gemini CLI", opencode: "OpenCode", grok: "Grok", pi: "Pi", goose: "Goose", cursor: "Cursor",
  amp: "Amp", aider: "Aider", qwen: "Qwen Code", copilot: "Copilot", droid: "Droid", kiro: "Kiro", crush: "Crush",
};

/** A rate-limit tier as a person reads it: default_claude_max_20x is Max 20x. */
export function tierName(tier) {
  if (!tier) return "--";
  const plain = String(tier).replace(/^default_/, "").replace(/^claude_/, "");
  const words = plain.split("_").filter(Boolean);
  if (!words.length) return String(tier);
  return words.map((w, i) => (i === 0 ? w.charAt(0).toUpperCase() + w.slice(1) : w)).join(" ");
}

/** Money in minor units (cents for US dollars), as Claude Code reports extra usage. */
export function money(minor, currency) {
  if (minor === undefined || minor === null || Number.isNaN(minor)) return "--";
  const cur = String(currency || "USD").toUpperCase();
  const amount = (minor / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return cur === "USD" ? `$${amount}` : `${amount} ${cur}`;
}

/** US dollars at API prices, with thousands separated: $1,047. */
export function usd(n) {
  if (n === undefined || n === null || Number.isNaN(n)) return "--";
  return n >= 1000 ? `$${String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",")}` : dollars(n);
}

/** What a limit's projection says, and in which colour. */
export function projection(limit, now = Date.now()) {
  const p = limit.percent ?? 0;
  if (p >= 100) return { text: `Used up. It resets ${moment(limit.resetsAt, true) ?? "soon"}.`, colour: C.red };
  const run = pace(limit, now);
  if (!run) return null;
  if (run.outAt) return { text: `At this rate it runs out ${moment(run.outAt, true)}.`, colour: C.amber };
  if (run.projected !== undefined) return { text: `On track for ${Math.round(Math.min(100, run.projected))}% by the reset.`, colour: C.pale };
  if (p <= 0) return { text: "Nothing used yet in this window.", colour: C.dim };
  return null;
}

export default class Limits {
  init(_p, cx) {
    this.w = 420;
    attach(this, cx);
  }

  close() {
    detach(this);
  }

  // ---------------------------------------------------------------------------
  // Drawing
  // ---------------------------------------------------------------------------

  refreshControl() {
    const c = store.usage.claude;
    const loading = store.usage.loading;
    const at = c?.at ?? store.usage.at;
    return h_flex().gap(8).items_center()
      .when(Boolean(at) && !loading, (e) => e.child(div().text_size(10.5).text_color(C.dim).child(`Updated ${ago(at)}`)))
      .when(loading, (e) => e.child(spinner()).child(div().text_size(10.5).text_color(C.dim).child("Reading")))
      .when(!loading, (e) => e.child(div().id("lim-refresh").flex_none().w(22).h(22).flex().items_center().justify_center().rounded(4)
        .cursor_pointer().hover((s) => s.bg(C.hover)).tooltip("Read the limits again")
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { refreshUsage(); cx.notify(); })
        .child(icon("refresh", 13, C.pale))));
  }

  accountCard() {
    const shown = account();
    // In presenter mode the card names no person and lists no other accounts.
    const a = presenting() ? { ...shown, name: "", email: "", org: "" } : shown;
    const others = presenting() ? [] : store.usage.claude?.others ?? [];
    let card = glass("lim-account").p(12).gap(6);
    if (!a) return null;
    const extraOn = store.usage.claude?.extra?.enabled ?? a.extraUsage;
    card = card.child(h_flex().gap(8).items_center()
      .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(C.white).child(a.name || a.email || "Claude account"))
      .when(Boolean(a.plan), (e) => e.child(tag(a.plan, C.white))));
    if (a.email) card = card.child(div().truncate().font_family(FONT.mono).text_size(11.5).text_color(C.pale).child(a.email));
    const rows = v_flex().gap(3).pt(4)
      .child(kv("Organisation", a.org ?? "--"))
      .child(kv("Rate-limit tier", tierName(a.tier)))
      .child(kv("Extra usage", extraOn ? "On" : "Off", extraOn ? C.green : C.white))
      .child(kv("Config folder", tilde(a.configDir, home())));
    const box = card.child(rows).child(div().pt(6).child(rule()));
    if (!others.length) {
      return box.child(div().pt(4).text_size(11).text_color(C.dim)
        .child("To add another account, run CLAUDE_CONFIG_DIR=~/.claude-work claude in a terminal and sign in."));
    }
    return box
      .child(div().pt(4).font_family(FONT.mono).text_size(10).text_color(C.pale).child(`OTHER ACCOUNTS ON THIS MAC · ${others.length}`))
      .children(others.map((o, i) => h_flex().gap(8).items_center().py(3)
        .child(v_flex().flex_1().min_w(0)
          .child(div().truncate().text_size(12).text_color(C.white).child(o.email || tilde(o.configDir, home())))
          .child(div().truncate().text_size(10.5).text_color(C.dim).child(`${o.plan ? `${o.plan} · ` : ""}${tilde(o.configDir, home())}`)))
        .child(button(`lim-start-${i}`, "Start", () => {
          run("tab.new", { argv: ["env", `CLAUDE_CONFIG_DIR=${o.configDir}`, "claude"] });
        }, { small: true, title: "Start Claude Code with this account in a new tab" }))));
  }

  /** One limit: its name and share, the bar with the pace tick, the reset, the projection. */
  limitRow(l, inner, key) {
    const p = l.percent ?? 0;
    const colour = tone(p);
    const severe = p >= URGENT_AT;
    const run = pace(l);
    const resets = l.resetsAt ? moment(l.resetsAt, true) : null;
    const proj = projection(l);
    const left = Math.max(0, 100 - Math.round(p));
    const row = v_flex().id(key).gap(5).px(10).py(9).rounded(5)
      .when(severe, (e) => e.bg(C.redWash).border_1().border_color(C.redEdge))
      .tooltip(run ? "The white tick marks an even pace through the window." : l.name)
      .child(h_flex().gap(8).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(C.white).child(l.name))
        .when(severe, (e) => e.child(tag(p >= 100 ? "Used up" : `${left}% left`, C.red)))
        .child(div().flex_none().font_family(FONT.mono).text_size(15).text_color(colour).child(pct(p))))
      .child(bar(p, { w: inner - 20, h: 8, tick: run?.expected, colour }))
      .when(Boolean(resets), (e) => e.child(div().text_size(11.5).text_color(C.pale)
        .child(`Resets ${resets}${run ? ` · ${span(run.leftMs)} left` : ""}`)))
      .when(Boolean(proj), (e) => e.child(div().text_size(11.5).text_color(proj.colour).child(proj.text)));
    return row;
  }

  claudeSection(inner) {
    const c = store.usage.claude;
    const list = limits();
    const out = [];
    out.push(heading("Claude Code"));
    if (!c) {
      out.push(glass("lim-claude").p(12).child(store.usage.loading
        ? h_flex().gap(6).items_center().child(spinner()).child(muted("Asking Claude Code for its limits.", 11.5))
        : muted("No reading yet.", 11.5)));
      return out;
    }
    if (c.installed === false) {
      out.push(glass("lim-claude").p(12).child(muted("Claude Code isn't installed on this Mac.", 11.5)));
      return out;
    }
    let card = glass("lim-claude").p(2).gap(2);
    if (c.error) card = card.child(div().px(10).py(8).text_size(11.5).text_color(C.amber).child(cut(c.error, 200)));
    if (!list.length && !c.error) card = card.child(div().px(10).py(8).text_size(11.5).text_color(C.pale).child("Claude Code reports no limits for this account."));
    list.forEach((l, i) => { card = card.child(this.limitRow(l, inner + 20, `lim-c-${i}`)); });
    out.push(card);
    return out;
  }

  extraSection(inner) {
    const c = store.usage.claude;
    if (!c || c.installed === false) return [];
    const x = c.extra ?? {};
    const on = x.enabled ?? account()?.extraUsage;
    let card = glass("lim-extra").p(12).gap(6);
    if (!on) {
      card = card.child(div().text_size(12).text_color(C.pale).child("Extra usage is off."));
    } else {
      const share = x.utilization ?? (x.limit ? (100 * (x.used ?? 0)) / x.limit : null);
      card = card.child(h_flex().items_center().justify_between()
        .child(div().text_size(12.5).text_color(C.white).child("Extra usage is on"))
        .child(div().font_family(FONT.mono).text_size(13).text_color(tone(share)).child(pct(share))));
      if (share !== null && share !== undefined) card = card.child(bar(share, { w: inner, h: 6 }));
      card = card.child(muted(x.limit === null || x.limit === undefined
        ? `Used ${money(x.used, x.currency)} this month. There is no monthly limit.`
        : `Used ${money(x.used, x.currency)} of ${money(x.limit, x.currency)} this month.`, 11.5));
    }
    return [heading("Extra usage"), card];
  }

  codexSection(inner, counts) {
    const want = shared("matrix.codex") === true;
    const cdx = store.usage.codex;
    const n = counts.get("codex") ?? 0; // agents that report as Codex
    const running = n ? ` ${plural(n, "agent")} running.` : "";
    const out = [heading("Codex", cdx?.plan ? tag(cdx.plan, C.pale) : null)];
    const quiet = (t) => glass("lim-codex").px(12).py(10).child(div().text_size(11.5).text_color(C.dim).child(t));
    if (!want) out.push(quiet(`Codex limits are off in Matrix settings.${running}`));
    else if (!cdx) out.push(store.usage.loading ? glass("lim-codex").px(12).py(10).child(h_flex().gap(6).items_center().child(spinner()).child(muted("Asking Codex for its limits.", 11.5))) : quiet(`No reading from Codex yet.${running}`));
    else if (cdx.installed === false) out.push(quiet(`Codex isn't installed on this Mac.${running}`));
    else if (cdx.error) out.push(quiet(`${cut(cdx.error, 160)}${running}`));
    else {
      const list = codexLimits().filter((l) => l.percent !== null && l.percent !== undefined);
      if (!list.length) out.push(quiet(`Codex reports no limits.${running}`));
      else {
        let card = glass("lim-codex").p(2).gap(2);
        list.forEach((l, i) => {
          // The window's length decides the name and the pace, whatever slot Codex put it in.
          const m = l.windowMinutes;
          const kind = !m ? l.kind : m === 300 ? "five_hour" : m === 10080 ? "seven_day" : "other";
          const name = !m ? (l.kind === "seven_day" ? "Weekly" : "5-hour") : m === 10080 ? "Weekly" : m % 1440 === 0 ? `${m / 1440}-day` : `${Math.round(m / 60)}-hour`;
          card = card.child(this.limitRow({ ...l, kind, name }, inner + 20, `lim-x-${i}`));
        });
        if (n) card = card.child(div().px(10).pb(8).text_size(11).text_color(C.dim).child(`${plural(n, "agent")} running.`));
        out.push(card);
      }
    }
    return out;
  }

  othersSection(counts, names) {
    const rows = [...counts.entries()].filter(([app]) => !["claude-code", "claude", "codex"].includes(app))
      .sort((a, b) => b[1] - a[1])
      .map(([app, n]) => div().text_size(11.5).text_color(C.dim).child(`No limits to read for ${names.get(app)}. ${plural(n, "agent")} running.`));
    if (!rows.length) return [];
    return [heading("Other agents"), glass("lim-others").px(12).py(10).gap(4).children(rows)];
  }

  spendSection(inner) {
    const w = week();
    const head = heading("This week's spend", tag("API prices", C.pale));
    const kids = [];
    if (!w) {
      kids.push(muted("The week's spend shows after the first reading of the transcripts.", 11.5));
      return [head, glass("lim-spend").p(12).gap(6).children(kids)];
    }
    const share = w.cost > 0 ? Math.round((100 * (w.agentsCost ?? 0)) / w.cost) : 0;
    kids.push(h_flex().items_baseline().gap(8)
      .child(div().font_family(FONT.mono).text_size(22).text_color(C.white).child(usd(w.cost)))
      .child(div().flex_1().text_size(11.5).text_color(C.pale).child(`since ${moment(w.since) ?? "the reset"}`)));
    kids.push(muted(`Agents used ${usd(w.agentsCost ?? 0)} of it (${share}%). ${plural(w.sessions ?? 0, "session")} ran this week.`, 11.5));
    const models = Object.entries(w.byModel ?? {}).filter(([, v]) => v.cost >= 0.005).sort((a, b) => b[1].cost - a[1].cost);
    if (models.length) {
      kids.push(div().pt(6).font_family(FONT.mono).text_size(10).text_color(C.pale).child("BY MODEL"));
      for (const [id, v] of models) {
        const of = w.cost > 0 ? (100 * v.cost) / w.cost : 0;
        const agentShare = v.cost > 0 ? Math.round((100 * (v.agents ?? 0)) / v.cost) : 0;
        kids.push(v_flex().gap(3).py(2)
          .child(h_flex().gap(8).items_center()
            .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(C.white).child(modelName(id)))
            .child(div().flex_none().text_size(10.5).text_color(C.dim).child(agentShare ? `Agents ${agentShare}%` : ""))
            .child(div().flex_none().w(60).text_right().font_family(FONT.mono).text_size(11.5).text_color(C.white).child(usd(v.cost))))
          .child(bar(of, { w: inner, h: 4, colour: C.green })));
      }
    }
    const open = sessions().filter((x) => (x.cost ?? 0) > 0).sort((a, b) => (b.cost ?? 0) - (a.cost ?? 0)).slice(0, 8);
    if (open.length) {
      const col = (t, wd, right) => div().flex_none().w(wd).when(right, (e) => e.text_right()).font_family(FONT.mono).text_size(9.5).text_color(C.dim).child(t);
      kids.push(h_flex().pt(8).gap(8).items_center()
        .child(div().flex_1().font_family(FONT.mono).text_size(10).text_color(C.pale).child("OPEN SESSIONS"))
        .child(col("MODEL", 46, false)).child(col("CONTEXT", 46, true)).child(col("SPEND", 56, true)));
      for (const x of open) {
        kids.push(h_flex().id(`lim-s-${x.address}`).gap(8).items_center().h(22)
          .tooltip(`${x.name || "Unnamed session"} in ${x.address}`)
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(C.white).child(x.name || "Unnamed session"))
          .child(div().flex_none().w(46).font_family(FONT.mono).text_size(10.5).text_color(C.pale).child(family(x.model)))
          .child(div().flex_none().w(46).text_right().font_family(FONT.mono).text_size(10.5).text_color(tone(x.context?.percent)).child(pct(x.context?.percent)))
          .child(div().flex_none().w(56).text_right().font_family(FONT.mono).text_size(11.5).text_color(C.white).child(usd(x.cost))));
      }
    }
    kids.push(div().pt(6).text_size(10.5).text_color(C.dim).child("These figures are what the tokens would cost at API prices in US dollars. They aren't a bill."));
    return [head, glass("lim-spend").p(12).gap(6).children(kids)];
  }

  render() {
    const inner = Math.max(220, this.w - 24 - 24);
    const c = store.usage.claude;
    const counts = new Map();
    const names = new Map();
    for (const a of agents()) {
      const app = a.app || a.program?.key || "agent";
      counts.set(app, (counts.get(app) ?? 0) + 1);
      if (!names.has(app)) names.set(app, APP_NAMES[app] ?? a.program?.name ?? app);
    }
    const root = v_flex().id("lim").size_full().bg(C.black)
      .on_size_change((size, cx) => {
        if (Math.abs(size.width - this.w) >= 1) {
          this.w = size.width;
          cx.notify();
        }
      })
      .child(title("Usage and limits", this.refreshControl()));
    if (!c && !week()) {
      return root.child(store.usage.loading
        ? v_flex().p(16).gap(8).items_center()
          .child(h_flex().gap(6).items_center().child(spinner()).child(div().text_size(12).text_color(C.pale).child("Reading your limits from Claude Code.")))
          .child(div().text_size(11).text_color(C.dim).child("The first reading takes about 20 seconds."))
        : empty("No reading yet.", "The first reading takes about 20 seconds. To start it now, click the refresh button."));
    }
    const acct = this.accountCard();
    return root.child(scroll("lim-scroll").px(12).pb(16)
      .when(Boolean(acct), (e) => e.child(heading("Account")).child(acct))
      .children(this.claudeSection(inner))
      .children(this.extraSection(inner))
      .children(this.codexSection(inner, counts))
      .children(this.othersSection(counts, names))
      .children(this.spendSection(inner)));
  }
}
