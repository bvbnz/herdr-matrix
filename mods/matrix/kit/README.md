# Matrix mod: build guide for views

This folder is the Matrix mod for the Herdr desktop app (herdr-app 0.1.16). Every block in `layouts/matrix.json` loads this one mod with a `view` prop, and `main.js` hands the block to `views/<view>.js`. All views share one data store (`kit/store.js`) and one kit (`kit/ui.js`, `kit/theme.js`, `kit/format.js`, `kit/clock.js`, `kit/rain.js`, `kit/cast.js`, `kit/smith.js`, `kit/smith-reel.js`, `kit/dance.js`, `kit/platform.js`, `kit/tree.js`, `kit/backdrop.js`).

Read `~/.config/herdr-app/AGENTS.md` sections "Mods", "Check before you finish", "A mod", "UI" and "The herdr module" before you write a view. The type files `~/.config/herdr-app/herdr.d.ts` and `~/.config/herdr-app/gpui-kit.d.ts` are the truth for every function name. `gpui-kit.d.ts` is 20,000 lines: grep it, don't read it whole. `views/hud.js` and `views/settings.js` are working examples of the patterns below.

## The view contract

A view is a plain class (not a `View` subclass) with three methods:

```js
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { attach, detach } from "../kit/store.js";

export default class Example {
  init(props, cx) {        // once; props are the layout's props ({ view: "example" })
    attach(this, cx);      // joins the store: the view redraws when data changes
  }
  close() {                // optional; when the block goes
    detach(this);
  }
  render(cx) {             // returns one element that fills its block
    return v_flex().size_full().bg(C.black) /* ... */;
  }
}
```

Rules from Herdr that bite:

- Multi-line text in one element shows only its first line. Put each line in its own element.
- No `setTimeout`, `setInterval` or top-level `await`. Use `cx.timer.every(ms, (cx) => ...)`, `cx.timer.after`, `cx.spawn(async (cx) => ...)` and `await cx.sleep(ms)`.
- Never keep a `cx` and use it later. Every callback gets its own: `on_click((e, cx) => ...)`.
- `.transition(prop, ...)` must already be on the element in the render before the value changes, or nothing animates.
- Animate natively (`.frames`, `.loop`, `.transition`, `.spin`). A timer that only calls `cx.notify()` redraws the whole window and costs battery.
- `.tooltip(text)` works on `div`, `h_flex` and `v_flex` that have an `.id(...)`.
- Every interactive element needs a unique `.id(...)` within the view.
- Inside a clickable row, a nested button stops the press with `.on_mouse_down("left", (_e, cx) => cx.stop_propagation())`.
- Lists need a definite height: give the scrolling column `flex_1().min_h(0)` inside a `size_full()` parent, or use `scroll(id)` from the kit.
- Images and SVGs are paths from `~/.config/herdr-app`: `image("mods/matrix/media/x.png")`, `svg("mods/matrix/icons/x.svg")`.
- `exec(cmd, args, { cwd, timeout })` runs a program; `hc(args)` runs herdr-core; `run(command, args)` runs an app command (`herdr-app commands` lists them all).
- `readTextFile` reads up to 1 MiB; `writeTextFile(path, text, expected)` writes only under `~/.config/herdr-app` and needs the old text (null for a new file).
- `checking()` is true under `herdr-app check`: guard anything that runs programs or writes files in `init` with `if (checking()) return;`. `attach` already does.

## The store (`kit/store.js`)

Call `attach(this, cx)` in init and `detach(this)` in close. Then read in render:

- `sessionFor(address)`: the Claude Code session in a terminal, or null. The shape is below.
- `sessions()`: every session, each with its `address`.
- `followed()`: the agent the HUD follows, an `AgentInfo` from `agents()`, or null.
- `limits()`: Claude Code limits, `[{ kind, name, percent, resetsAt, severity, active }]`. `kind` is `weekly_all`, `weekly_scoped` (a model's own week; `name` is like "Fable weekly"), `five_hour`, or another the CLI reports.
- `codexLimits()`: `[{ kind: "five_hour" | "seven_day", percent, resetsAt, windowMinutes }]`, empty when Codex didn't answer.
- `account()`: `{ email, name, org, role, plan, tier, billing, extraUsage, configDir }`.
- A session from the feed can carry `partial: true` while the helper is still reading the earlier part of a long transcript. Its totals grow until the flag goes.
- The background helper (CI panel) adds `missing: ["ps"]` or `["lsof"]` to an address when that command isn't installed, so the view can say why a list is empty.
- `claudeDir()`: Claude Code's folder, from `CLAUDE_CONFIG_DIR` when it is set, else `~/.claude`. Use it for every Claude Code path.
- `store.usage`: `{ claude: { installed, at, plan, limits, named, extra, account, others, error }, codex: { installed, at, plan, limits, error }, loading }`.
- `week()`: `{ since, byModel: { [modelId]: { input, output, cacheRead, cacheWrite, cost, agents } }, cost, agentsCost, sessions }`, at API prices in US dollars.
- `events()`: recent alerts, newest first: `{ at, kind: "blocked" | "done" | "failed" | "limit", address, text }`.
- `refreshUsage()`, `refreshFeed()`: ask for fresh data now.
- `dataDir()`: `~/.config/herdr-app/data/matrix`, for a view's own files. `modDir()`: this mod's folder.

A session (from `helpers/feed.py`):

```
{
  sessionId, pid, transcript, cwd, name, version, startedAt, lastAt, model, permissionMode, branch, argv,
  turn: { count, startedAt, lastMs, phase: "thinking" | "writing" | "calling" | "idle", tool, toolDetail, toolAt },
  context: { tokens, window, percent, compactAt, compactions, preCompact, exact },
  calls: { total, buckets: [12 counts, 15 s each, newest last], tools: { [name]: count } },
  files: { changed: [paths, newest first], read: [paths, newest first] },
  byModel: { [modelId]: { input, output, cacheRead, cacheWrite, cost, agents } }, cost, agentsCost,
  subagents: [{ id, description, type, model, status: "running" | "done" | "failed" | "stalled",
                startedAt, lastAt, endedAt, phase, tool, toolDetail, calls, context, tokens, lastWords, background }],
  todos: [{ content, status, activeForm }] | null, plan: markdown | null, planAt,
  lastWords, asking, lint: "checked" | "unchecked" | null, errorAt
}
```

Times are milliseconds since the epoch. Paths are absolute. A view can also read Herdr's live data straight from `herdr`: `agents()`, `terminals()`, `panes()`, `spaces()`, `focused()`, `machines()`. Those redraw the view by themselves when they change.

## The kit

`kit/theme.js`: `C` (palette: `black`, `white`, `green`, `bright`, `mint`, `pale`, `dim`, `faint`, `track`, `line`, `edge`, `glass`, `hover`, `selected`, `soft`, `mute`, `rule`, `veil`, `veilHi`, `amber`, `red`, `blue`, `violet`), `FONT` (`ui`, `mono`, `rain`), `STATUS`, `tone(percent)`, `statusColour(status)`.

`kit/dance.js`: `logo(kind, size, colour)` (a still Claude or Codex logo), `logoKind(program)`, and `Dance` (a logo that dances while its agent works: `new Dance(kind)`, `mount(cx)` outside render, `set({ active, colour, size })`, `element()`).

`kit/platform.js`: `platform()` ("macos", "linux" or "windows"), `isMac()`, `openUrl(url)`, `openPath(path, { text })`, and `runPython(script, args, options)`, which tries `python3` then `python` and resolves with `PYTHON_MISSING` as its stderr when neither starts. Never call `open` or `python3` directly.

`kit/tree.js`: `findNode(node, id)` finds a node in Herdr's layout tree.

`kit/backdrop.js`: `backdropOn()` and `setBackdrop(on)` for the rain behind the chat window, which the HUD starts with `startBackdrop(cx)`.

`kit/ui.js`: `glass(id)`, `title(text, right)`, `heading(text, right)`, `label(text, colour)`, `text(value, colour, size)`, `muted(value, size)`, `figure(value, colour, size)`, `bar(percent, { w, h, colour, mark, tick })`, `meter({ id, name, percent, mark, tick, w, about, detail, colour })`, `tag(value, colour, filled)`, `dot(colour, pulse, size)`, `spinner(colour)`, `button(id, label, onClick, { kind: "primary" | "danger" | "plain", small, disabled, title })`, `link(id, text, onClick, colour)`, `kv(key, value, colour)`, `empty(text, hint)`, `sparkline(values, { w, h, colour })`, `scroll(id)`, `sentinelIcon(n, colour, size)`, `programIcon(program, size, colour)`, `icon(name, size, colour)`, `field(inputState, { focused, w, h, mono })`, `Arm` (two-click confirm: `arm.press(key)` returns true on the second click within 4 s; `arm.armed(key)`), `rule()`.

Icons in `icons/`: limits, context, map, plan, review, git, editor, worktrees, ci, automations, revive, remote, files, changes, refresh, stop, send, gear, bell, phone, play, plus, close, chevron, down, agents, pin, reply, eye, terminal, check, warn, skill, machine, mod. Add your own one-colour 16x16 SVGs there with new names if you need more.

`kit/format.js`: `tokens(n)`, `span(ms)`, `brief(ms)`, `ago(at)`, `moment(when, isBrief)`, `modelName(id)`, `family(id)`, `pct(n)`, `dollars(n)`, `base(path)`, `tilde(path, home)`, `cut(text, n)`, `toolName(name)`, `pace(limit)`, `plural(n, word)`.

`kit/rain.js`: `Rain`, a code-rain field drawn from pre-rendered sprite sheets in its own small nested view, so it costs almost nothing. In init: `this.rain = new Rain({ id: "my-rain" }); this.rain.mount(cx);`. From the root's `on_size_change((size) => this.rain.resize(size.width, size.height))`. In render: `this.rain.element()` as the first child of a `relative()` box, with your content in an `absolute()` layer over it. `tick()` exists for older code and does nothing. Use it in a header strip or an empty state, not behind dense text.

Performance rule: never use `.transition(...)`, `.spring(...)` or an animated GIF/WebP for anything that runs all the time. While one is on screen Herdr repaints the whole window on every display refresh (measured: a third of a CPU). Use `.frames([...], ms)` with ms of 500 or more for blinks and spinners, and `.loop(...)` only briefly. A transition for a one-off change (a fade when something opens) is fine.

`kit/cast.js`: `Stage` for Smith and sentinel tiles. In init, `stage.mount(cx, size)`. From a timer or a handler (never from render), `stage.want(pose)`, `stage.react(name)` for one of Smith's one-off gestures (`nod`, `glare`, `look` or `lean`), and `stage.show(on)` when another tile takes its place. In render, `stage.element(size)`. Also `smithPose(...)`, `sentinelPose(sub)` and `SENTINEL_WORDS`.

`kit/smith.js`: `Director`, which picks Smith's frame 24 times a second. It has no drawing code, so it runs under Node for tests. `kit/smith-reel.js` is its data, made by `tools/build-smith-reel.py` in the share package. Don't edit it by hand.

`kit/clock.js`: `onTick(cx, step, { every })` runs `step(cx, moving, frames)` every `every` frames of the 24-a-second clock (default 2, which is 12 a second). Return true to redraw, or "stop" to end the loop. Use an even `every`, so your steps land on the same frames as the rain's and the window repaints once.

`kit/power.js`: `power()` is the mode in effect: full, balanced, saver or still. The clock already follows it: Saver doubles every `every`, and Still stops the clock. Check it yourself only for motion that doesn't come from the clock.

`kit/present.js`: presenter mode. `presenting()` is the list of space IDs shown, or null when the mode is off. `shownSpace(id)` and `shownTerminal(address)` say whether to show a space or a terminal. Filter every list of spaces, agents or sessions through them.

`kit/send.js`: `sendText(address, text, { force })` types text into an agent's terminal with `hc send`. It takes out control characters and puts `--` before the address. Send all text to agents through it.

`kit/repo-home.js`: `repoHome(cwd, address)` is the folder to ask git about for a terminal. It is the terminal's own folder when that folder is in a repo. When it isn't, it is the repo the agent last changed or read a file in. With no such file, it is the one repo inside the folder. Use it wherever a view takes a repo from a terminal's folder. The store's loop does the looking. The first call returns the terminal's folder, and later calls return the repo after it is found.

## The look

True black background, white body text, and grey secondary text: `C.soft` for words and `C.mute` for details such as places and times. Matrix green (`C.green`) is for headings, status, links and focus. Lines, hovers and the selected row are white glass (`C.rule`, `C.veil`, `C.veilHi`). The older names `pale`, `mint`, `dim`, `faint`, `line`, `edge`, `hover` and `selected` hold the same neutral values, so code that uses them follows the rule. Buttons and links are white glass, and a chosen option in a row of choices has green text on a white edge. Red, amber and green keep their meaning: danger, warning, success. Panel titles and labels are mono capitals (`title`, `label`). Body text is the UI font at 11.5 to 13 px. Use `title(...)` as each panel's top bar, 30 px high.

## Words on screen

Every label, button, empty state, tooltip and message follows the same writing rules: sentence case, plain verbs, present tense, second person, the condition before the instruction ("To stop the agent, click Stop"), no em or en dashes, no exclamation marks, no filler words that talk down to the reader, NZ/British spelling (colour, organise), and "stop" or "end" for processes, never "kill" in text a person reads. Name things the same way every time.

## How to build and test a view

Work in your own development copy so a half-written file never breaks the live mod:

1. Copy the mod to `~/.config/herdr-app/mods/matrix-dev-<view>/` (everything except `media/`, `sounds/` and `fonts/`; views load those from `mods/matrix/...`).
2. In that copy, set `mod.json` to `{ "place": "none", "title": "Matrix dev <view>", "focusable": true, "overlay": { "kind": "window", "width": 440, "height": 760 } }` and change the fallback view name in its `main.js` from `"settings"` to your view.
3. Write `views/<view>.js` there. Run `herdr-app check ~/.config/herdr-app/mods/matrix-dev-<view>` after every change. It renders every view once. It must pass.
4. To see it, run `herdr-app do mod.open '{"name":"matrix-dev-<view>"}'` (a floating window), wait two seconds, run `herdr-app shot <your-screenshots-folder>/<view>-N.png`, then run the same `mod.open` again to close the window. Other builders open windows too: if another window covers yours, close yours and try again a little later. Look at the screenshot with the Read tool and fix what's wrong.
5. When it passes and looks right, copy your finished `views/<view>.js` (and any new `views/<view>-*.js` modules, `helpers/<view>-*` scripts and icons) into `~/.config/herdr-app/mods/matrix/`, run `herdr-app check ~/.config/herdr-app/mods/matrix`, and confirm it passes. Then delete your development copy.

Don't edit `kit/`, `main.js`, `views/index.js`, another builder's views, `layouts/`, `themes/`, `settings.json` or `keys.json`. If you need a kit change, put the helper in your own view module and say so in your report. Don't switch the window's layout (`layout.switch`), don't run `app.reset`, and don't touch the owner's terminals, agents, git branches or remotes beyond reading them. Never push to GitHub or post anywhere.
