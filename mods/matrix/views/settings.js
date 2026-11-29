// Matrix settings: the rain, the alerts and the phone. Opens as a window
// from the gear in the HUD.

import { div } from "gpui-kit";
import { h_flex, v_flex, InputState } from "gpui-base";
import { props, closeOverlay, shared, setShared, appHome, readTextFile, writeTextFile, playSound } from "herdr";
import { C, FONT } from "../kit/theme.js";
import { rainSettings, setRain, AMOUNTS, BRIGHTNESS } from "../kit/rain.js";
import { POWERS, chosenPower, setPower, batterySaver, setBatterySaver } from "../kit/power.js";
import { alertSettings, setAlertSettings, push } from "../kit/store.js";
import { title, heading, button, field, muted, scroll, rule } from "../kit/ui.js";
import { backdropOn, setBackdrop } from "../kit/backdrop.js";

const MATRIX_SOUNDS = { done: "mods/matrix/sounds/finished.mp3", blocked: "mods/matrix/sounds/needs-you.mp3" };

export default class Settings {
  init(_p, cx) {
    const a = alertSettings();
    this.inputs = {};
    const mk = (key, value, save) => {
      const st = InputState.new({ value: value ?? "" });
      st.on("change", (_e, cx) => { save(st.value()); cx.notify(); });
      this.inputs[key] = st;
    };
    // Pushes carry agent names and what they wait for, so they go over https only.
    // An address that doesn't start with https:// isn't saved: the last good one stays.
    this.serverNote = "";
    mk("server", a.ntfy.server, (v) => {
      const server = v.trim();
      if (server && !/^https:\/\//i.test(server)) {
        this.serverNote = "Matrix didn't save this address. It must start with https:// so that nobody on the network can read your pushes.";
        return;
      }
      this.serverNote = "";
      setAlertSettings({ ntfy: { ...alertSettings().ntfy, server } });
    });
    mk("topic", a.ntfy.topic, (v) => setAlertSettings({ ntfy: { ...alertSettings().ntfy, topic: v.trim() } }));
    mk("token", a.telegram.token, (v) => setAlertSettings({ telegram: { ...alertSettings().telegram, token: v.trim() } }));
    // The bot token and the ntfy topic are secrets (anyone with the topic can
    // read the pushes): show dots, not the text.
    this.inputs.token.set_masked?.(true);
    this.inputs.topic.set_masked?.(true);
    mk("chat", a.telegram.chat, (v) => setAlertSettings({ telegram: { ...alertSettings().telegram, chat: v.trim() } }));
    mk("lint", shared("matrix.lintScript") ?? "", (v) => setShared("matrix.lintScript", v.trim()));
    this.note = "";
    this.herdrSounds = null;
    cx.spawn(async (cx) => {
      this.herdrSounds = await this.readSounds();
      cx.notify();
    });
  }

  async readSounds() {
    try {
      const text = await readTextFile(`${appHome()}/settings.json`);
      const s = JSON.parse(text ?? "{}");
      return { text, uses: s.sounds?.done === MATRIX_SOUNDS.done && s.sounds?.blocked === MATRIX_SOUNDS.blocked };
    } catch (_e) {
      return null;
    }
  }

  async setHerdrSounds(on) {
    const path = `${appHome()}/settings.json`;
    const text = await readTextFile(path);
    const s = JSON.parse(text ?? "{}");
    const sounds = { ...(s.sounds ?? { enabled: true }) };
    if (on) Object.assign(sounds, MATRIX_SOUNDS);
    else {
      delete sounds.done;
      delete sounds.blocked;
    }
    s.sounds = sounds;
    await writeTextFile(path, `${JSON.stringify(s, null, 2)}\n`, text);
  }

  choice(id, list, current, pick) {
    return h_flex().gap(4).children(list.map((v) => div().id(`${id}-${v}`).px(10).h(26).flex().items_center().rounded(4)
      .border_1().border_color(v === current ? C.edgeHi : C.line).bg(v === current ? C.selected : C.black)
      .font_family(FONT.mono).text_size(10.5).text_color(v === current ? C.green : C.pale)
      .cursor_pointer().hover((s) => s.bg(C.hover))
      .on_click((_e, cx) => { pick(v); cx.notify(); })
      .child(v.toUpperCase())));
  }

  check(id, labelText, on, flip) {
    return h_flex().id(id).gap(8).items_center().py(4).cursor_pointer()
      .on_click((_e, cx) => { flip(!on); cx.notify(); })
      .child(div().w(14).h(14).rounded(3).border_1().border_color(on ? C.green : C.edge).bg(on ? C.green : C.black)
        .flex().items_center().justify_center().text_size(10).text_color(C.black).child(on ? "✓" : ""))
      .child(div().text_size(12).text_color(C.white).child(labelText));
  }

  render() {
    const p = props() ?? {};
    const r = rainSettings();
    const a = alertSettings();
    const row = (labelText, el) => v_flex().gap(5).py(4).child(div().text_size(11.5).text_color(C.pale).child(labelText)).child(el);
    return v_flex().id("settings").size_full().bg(C.black).border_1().border_color(C.edge).rounded(8).overflow_hidden()
      .child(title("Matrix settings", div().id("set-close").text_size(12).text_color(C.dim).cursor_pointer()
        .hover((s) => s.text_color(C.white)).on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click(() => closeOverlay(p.overlay)).child("Close")))
      .child(scroll("set-scroll").px(16).pb(16)
        .child(heading("Code rain"))
        .child(row("Amount", this.choice("amt", AMOUNTS, r.amount, (v) => setRain({ amount: v }))))
        .child(row("Brightness", this.choice("bri", BRIGHTNESS, r.brightness, (v) => setRain({ brightness: v }))))
        .child(muted("The three streaks in the HUD step through the amounts too.", 11))
        .child(row("Power: how much moves. Full moves the most and uses the most battery. Still moves nothing.",
          this.choice("pow", POWERS, chosenPower(), (v) => setPower(v))))
        .child(muted("The battery button in the HUD steps through the same modes. Everything holds still while another app is in front.", 11))
        .child(this.check("chk-battery", "On battery, use Saver", batterySaver(), (v) => setBatterySaver(v)))
        .child(muted("Full and Balanced drop to Saver while the computer runs on battery. Matrix checks the power source once a minute.", 11))
        .child(this.check("chk-backdrop", "Rain behind the chat window", backdropOn(), (v) => setBackdrop(v)))
        .child(muted("It moves only in the Full power mode. While it moves, Matrix rewrites the layout file, layouts/matrix.json, about three times a second.", 11))
        .child(rule())
        .child(heading("Alerts in this window"))
        .child(this.check("chk-sounds", "Play Matrix sounds when an agent fails or a limit passes 85% or 95%", a.sounds, (v) => setAlertSettings({ sounds: v })))
        .child(this.check("chk-badge", "Show how many agents need you on the Dock icon", a.badge, (v) => setAlertSettings({ badge: v })))
        .child(this.check("chk-title", "Show how many agents need you in the window title", a.title, (v) => setAlertSettings({ title: v })))
        .child(row("Herdr plays its own sound when an agent needs you or finishes. To hear the Matrix sounds there too, use the button.",
          h_flex().gap(6)
            .child(button("snd-use", this.herdrSounds?.uses ? "Matrix sounds in use" : "Use Matrix sounds", (_e, cx) => {
              cx.spawn(async (cx) => { await this.setHerdrSounds(true); this.herdrSounds = await this.readSounds(); cx.notify(); });
            }, { kind: this.herdrSounds?.uses ? "primary" : "plain", disabled: !this.herdrSounds }))
            .child(button("snd-restore", "Restore Herdr's sounds", (_e, cx) => {
              cx.spawn(async (cx) => { await this.setHerdrSounds(false); this.herdrSounds = await this.readSounds(); cx.notify(); });
            }, { disabled: !this.herdrSounds?.uses }))
            .child(button("snd-test", "Play", () => playSound(MATRIX_SOUNDS.blocked)))))
        .child(rule())
        .child(heading("Phone"))
        .child(muted("Get a push on your phone through ntfy or Telegram. Leave both empty to send nothing.", 11))
        .child(row("ntfy server", field(this.inputs.server, { mono: true })))
        .when(Boolean(this.serverNote), (el) => el.child(div().pb(4).text_size(11).text_color(C.amber).child(this.serverNote)))
        .child(row("ntfy topic (subscribe to the same topic in the ntfy app)", field(this.inputs.topic, { mono: true })))
        .child(row("Telegram bot token", field(this.inputs.token, { mono: true })))
        .child(row("Telegram chat ID", field(this.inputs.chat, { mono: true })))
        .child(heading("Send a push when"))
        .child(this.check("push-blocked", "An agent needs you", a.push.blocked, (v) => setAlertSettings({ push: { ...a.push, blocked: v } })))
        .child(this.check("push-done", "An agent finishes its turn", a.push.done, (v) => setAlertSettings({ push: { ...a.push, done: v } })))
        .child(this.check("push-failed", "An agent fails", a.push.failed, (v) => setAlertSettings({ push: { ...a.push, failed: v } })))
        .child(this.check("push-limit", "A limit passes 85% or 95%", a.push.limit, (v) => setAlertSettings({ push: { ...a.push, limit: v } })))
        .child(h_flex().gap(8).items_center().pt(6)
          .child(button("push-test", "Send a test push", (_e, cx) => {
            cx.spawn(async (cx) => {
              const n = await push("Herdr Matrix", "This is a test push from the Matrix mod.");
              this.note = n ? `Sent through ${n === 2 ? "ntfy and Telegram" : "one service"}.` : "Nothing is set up to send to.";
              cx.notify();
            });
          }))
          .child(muted(this.note, 11)))
        .child(rule())
        .child(heading("Agent checks"))
        .child(this.check("chk-research", "Flag research subagents that don't run on Sonnet or Haiku", shared("matrix.researchRule") === true, (v) => setShared("matrix.researchRule", v)))
        .child(muted("A subagent whose type or task says research shows its model in amber in the HUD. A subagent that writes a report is exempt.", 11))
        .child(row("Writing linter: part of its command line, such as lint.py", field(this.inputs.lint, { mono: true })))
        .child(muted("When an agent writes a draft and hasn't run this linter since, a LINT light in the HUD turns amber. Leave it empty to hide the light.", 11))
        .child(rule())
        .child(heading("Limits"))
        .child(this.check("chk-codex", "Ask Codex for its limits too", shared("matrix.codex") === true, (v) => setShared("matrix.codex", v)))
        .when(Boolean(shared("matrix.factPin")), (el) => el.child(h_flex().pt(6).child(button("unpin", "Unpin the pinned fact", () => setShared("matrix.factPin", null))))));
  }
}
