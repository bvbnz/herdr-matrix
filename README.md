# Matrix for Herdr

A Matrix layout for [Herdr](https://herdr.dev), the desktop app for running coding agents in terminals side by side. Agent Smith watches the agent you're looking at, and a HUD under the terminals shows your Claude Code limits and context. A console beside the terminals holds 12 panels for your agents' work. RECIPE.md describes every part.

Matrix needs Herdr 0.1.16 or later and runs on macOS and Linux. Windows isn't supported.

## Install

To install Matrix, run the install script from this folder:

```sh
./install.sh
```

The script checks that `herdr-app` and Python 3 are on your PATH. Then it copies the layout, the theme and two mods (`matrix` and `matrix-tabs`) into your Herdr app home, which is `~/.config/herdr-app` unless you set `HERDR_APP_HOME`. It stops if Matrix is already there.

To update an earlier install, run `./install.sh --update`. The old copy moves to `matrix-backups/` in your Herdr app home.

To show the layout, press `ctrl-shift-l` until Matrix appears, or run:

```sh
herdr-app do layout.switch '{"name":"matrix"}'
```

To go back, press `ctrl-shift-l` again.

## What it needs

- Python 3.9 or later, as `python3` or `python`. The mod's helpers use it to read Claude Code's files. Without it, most panels say that Python is missing.
- Claude Code. The limits come from your own `claude` CLI.
- Optional: `gh`, signed in, for pull requests, issues and CI.
- Optional: Codex CLI 0.119.0 or later, for Codex limits. Codex limits are off until you turn them on in the settings. On macOS, older Codex CLI builds are blocked as malware, because OpenAI revoked their signing certificate in April 2026. The mod checks the signature first and never starts a blocked build.

## What changes on your machine

- The install script adds `layouts/matrix.json`, `layouts/matrix.svg`, `themes/matrix.json`, `mods/matrix` and `mods/matrix-tabs` to your Herdr app home.
- The mod keeps its own files in `data/matrix` in your Herdr app home. Its settings are in Herdr's `shared.json`.
- If you click **Use Matrix sounds** in the settings, two lines are added to Herdr's `settings.json`.
- The status line lines in "Claude Code's status line" are optional. If you add them, your status line script saves a small file for each Claude Code session in `~/.claude/state/herdr-matrix/statusline`.

## Uninstall

To remove Matrix, switch Herdr to another layout, then run:

```sh
./uninstall.sh
```

The script moves the layout, the theme, both mods and `data/matrix` to `matrix-backups/` in your Herdr app home. To remove them for good, delete that folder. The script tells you if Herdr's `settings.json` still points at the Matrix sounds.

## Agent Smith

Smith acts out what the agent you're looking at is doing:

- While the agent thinks, he rests a hand on his chin or tilts his head.
- While it writes, he talks.
- While its tools run or its subagents work, he holds his earpiece.
- While it waits for you, he drums his fingers or leans in to the glass.
- When a limit or the context window is nearly full, he lowers his glasses.

He nods when you send a prompt, and he glances aside when you move to another agent. To make him lean in, rest the pointer on him. To make him lower his glasses, click him.

## The panels

The console beside the terminals has these panels. To show a panel, click its icon in the console's rail.

| Panel | What it shows |
|---|---|
| Usage and limits | Your account, each limit with its reset time and pace, extra usage, Codex, and spend by model at API prices |
| Context window | What fills the followed agent's context, a forecast of turns until auto-compaction, and Compact now |
| Task map | Your repo's PLAN.md as cards, or its branches, worktrees and stacked pull requests, with each agent placed on its card |
| Plan and to-dos | The agent's latest plan and to-do list, and your recent plan files |
| Code review | A diff you can comment on line by line, then send to an agent, plus the open GitHub review threads |
| Git | A commit graph, pull requests grouped as stacks with CI counts, issues, and Linear when `LINEAR_API_KEY` is set |
| Files and editor | The files the agent read and edited, a file tree, and an editor that refuses to save over an agent's changes |
| Worktrees | Worktrees with the agents in each, branches, and new or removed worktrees through Herdr's own dialog |
| CI and background work | GitHub Actions runs and releases, and background shells and dev servers under each agent |
| Automations | Scheduled agents: a prompt, a schedule and a folder, each run in a fresh worktree if you want |
| Revive | Agents that a restart left as plain shells, revived in the same pane with the same flags, and forks of live sessions |
| Remote | Machines and SSH hosts, phone pushes, a Telegram gateway, saved sets of spaces, Claude Code skills and plugins, and Herdr mods |

Automations start agents with your default permission mode. Revive keeps the original command's flags. When those flags include bypass mode, the card says so before you revive it.

## Split panes and zoom

When a tab has two or more panes, each pane's header shows a tile for every pane in the tab. A tile shows the agent's logo in the colour of its status. The logo is green while the agent works and amber when it needs you. The tile of the pane you are in is white.

To go to another pane, click its tile. To see a pane's name, its status and its agent's last words, rest the pointer on its tile.

When you zoom a pane, the other panes stay behind it, and their tiles stay in the header. An amber count shows beside the tiles ("1 OF 2") and on the tab ("1/2"). When you click a tile in a zoomed tab, the zoom moves to that pane. You can work in one pane at a time and step through the others. To show every pane again, click the count.

When an agent in a hidden pane needs you, its tile turns amber and Smith glances aside.

To step through the panes with keys, bind `matrix.pane-next` and `matrix.pane-prev`. A zoomed tab stays zoomed.

## Presenter mode

To record or share your screen without showing your other work, go to a space you want to show and run `matrix.present`. Repeat it in each space you want to show. The spaces list, the agents list and the panels then show only those spaces, and the Limits panel hides your name and email address. To show everything again, run `matrix.present-off`.

The Remote panel still shows your machines, skills and mods while presenting. The Editor still lists every file the followed agent read.

## Keys

To use keys, add the bindings you want to the `global` section of `keys.json` in your Herdr app home. For example, on macOS:

```json
"cmd-o": "matrix.recent-read",
"cmd-e": "matrix.recent-edit",
"ctrl-alt-r": "matrix.rain"
```

On Linux, use `ctrl` where macOS uses `cmd`. The commands are `rain` (step the amount), `rain-off`, `rain-few`, `rain-some`, `rain-full`, `dim`, `normal`, `bright`, `power` (step the power mode), `power-full`, `power-balanced`, `power-saver`, `power-still`, `watch-next` (show the next agent's sentinel), `watch-off`, `pane-next` and `pane-prev` (step through the panes of the tab on screen), `settings` (open or close the settings), `present` and `present-off` (presenter mode), `recent-read` and `recent-edit`. When you edit keys.json, the whole file becomes yours, and Herdr no longer adds new default keys to it.

## Settings

To open the settings, click the gear in the HUD.

The settings also cover two optional checks on your agents, and both are off until you turn them on. The first flags a research subagent that doesn't run on Sonnet or Haiku. The second shows a LINT light when an agent writes a draft and hasn't run your writing linter since.

The settings cover the rain's amount (none, few, some or full) and its brightness (dim, normal or bright). With few, each 160 by 150 px tile of rain has one streak, and it shows about 60% of the time. Some has three streaks and full has ten.

**Rain behind the chat window** is off unless you turn it on. When it's on, Herdr's layout file changes about three times a second, so the rain behind the terminals can move. It moves only in the Full power mode. On macOS, a change to the layout closes any menu that is open in the menu bar. So the rain behind the chat window also holds while the pointer is outside the window or near its edge.

Power sets how much moves: full, balanced, saver or still. For what each mode does, see "Power use". The alert settings cover sounds, the Dock badge, the window title, and phone pushes through ntfy or Telegram.

Herdr plays its own sound when an agent needs you or finishes. To hear the Matrix sounds there too, click **Use Matrix sounds** in the settings. That writes two lines to Herdr's settings.json, and **Restore Herdr's sounds** takes them out.

The Telegram gateway answers only a private chat between you and your bot, and only messages you type yourself. It ignores group chats and forwarded messages. It answers `/agents` and `/status`. `/reply 2 Run the tests` types your text into agent 2 from your last `/agents` list. An agent in bypass mode acts on that text without asking you.

## Claude Code's status line

The HUD shows the model, the output style, the folder, the branch and the context window. A Claude Code status line usually shows the same figures. The following lines give the HUD exact context figures, and they hide the status line while Herdr shows the Matrix layout. To use them, add them to your status line script after it reads its input into `$input`:

```sh
if [ -n "$HC_TERMINAL_SOCKET" ]; then
  _sid=$(printf '%s' "$input" | jq -r '.session_id // empty')
  if [ -n "$_sid" ]; then
    _dir="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/state/herdr-matrix/statusline"
    mkdir -p "$_dir" && printf '%s' "$input" | jq -c --argjson at "$(date +%s)000" '. + {_at: $at}' > "$_dir/$_sid.json"
  fi
  grep -Eq '"layout" *: *"matrix"' "${HERDR_APP_HOME:-${XDG_CONFIG_HOME:-$HOME/.config}/herdr-app}/shared.json" 2>/dev/null && exit 0
fi
```

The lines need `jq`. Outside Herdr, and under other Herdr layouts, the status line draws as before. Claude Code runs the script again when a reply arrives. After you switch layouts, the status line changes with the next reply. Without these lines, the HUD estimates the window size and shows the figure with `~`.

## What it reads and sends

The mod runs on your computer with your access, like any Herdr mod. It reads these Claude Code files, from `CLAUDE_CONFIG_DIR` when you set it and from `~/.claude` otherwise:

- `sessions/`, to match each terminal to its Claude Code session.
- The transcripts in `projects/`, for each session's model, context, tool calls, plan, to-do list, files and last words.
- `plans/`, for the Plan panel.
- `skills/` and `settings.json` (the `enabledPlugins` list only), for the Remote panel.
- `~/.claude.json`, for your account's name, email address, organisation, plan and rate-limit tier. It also lists other Claude Code config folders in your home folder, such as `~/.claude-work`, so you can switch accounts.

It runs these programs: `claude`, `codex` (only when Codex limits are on), `git`, `gh`, `hc`, `herdr-app`, `ps`, `lsof`, Python 3, and small system tools such as `find`, `stat` and `cp`. On macOS it also runs `pmset` for the battery check and `defaults` for the Reduce motion setting.

To read your limits, the mod starts `claude` every 2 minutes while a Matrix view is open and asks it for its usage figures. It sends no prompt. Claude Code contacts Anthropic each time it starts, as it does when you run it yourself. Codex does the same when its limits are on.

The CI panel lists the background processes under each agent with their command lines. It shortens each command line and masks anything that looks like a password, a key or a token. The mod reads no credential files. The Git panel reads `LINEAR_API_KEY` from Herdr's environment and sends it only to Linear.

It keeps a cache of what it read in `data/matrix`, including plan text, last words and file paths. The mod itself sends nothing over the network unless you set up ntfy or Telegram pushes, the Telegram gateway, or Linear. A push carries the space, tab and session names, sub-agent task names and a short status. It never carries code or full file paths.

Matrix keeps the ntfy topic and the Telegram bot token in Herdr's `shared.json` as plain text, and other Herdr mods can read that file. An ntfy topic works as a password, so pick one that's hard to guess.

## Known limits

- Matrix runs on macOS and Linux. It was built and tested on macOS. On Linux, links open with `xdg-open`, and the background-process list needs `ps` and `lsof`.
- Herdr can't run an animation behind a terminal. With "Rain behind the chat window" on, the mod steps a still picture three times a second instead.
- Matrix replaces Herdr's tab bar with a copy (`matrix-tabs`), because Herdr's own tab bar closes the console on a space switch. A later Herdr version can change its tab bar without the copy following.
- Spend figures are API-price estimates, not a bill.

## Power use

Everything that moves steps on one clock. The clock runs 24 times a second and stops while another app is in front. To trade movement for CPU and battery, click the battery button in the HUD. Each click steps to the next power mode. The button shows three cells for Full, two for Balanced, one for Saver and none for Still.

| Mode | What moves | Herdr's CPU on a MacBook Pro |
|---|---|---|
| Full | Smith at 24 frames a second while a gesture starts or ends, and 12 the rest of the time. The rain at 12 steps a second, and the rain behind the chat window. | About 23% |
| Balanced | Smith at 12 frames a second and the rain at 12 steps a second. The rain behind the chat window holds still. | About 18% |
| Saver | Smith at 6 frames a second and the rain at 6 steps a second, both at their usual speed. Agent logos hold still. The HUD's data refreshes every 5 seconds while an agent works, and every 10 when idle. | About 14% |
| Still | Nothing. Smith holds one pose for each status, and the data refreshes as in Saver. | About 10% |

Each figure is the share of one CPU core, measured with Herdr in front and one Claude Code agent working in it. Herdr's default layout used about 5% under the same conditions.

**On battery, use Saver** is on unless you turn it off in the settings. While the computer runs on battery, Full and Balanced drop to Saver, and the battery button turns amber. Matrix checks the power source once a minute.

Smith's 12 picture sheets take about 115 MB of memory once Herdr has loaded them.

## Credits

- The Matrix Rain font is M PLUS 1 Code by the M+ FONTS Project, under the SIL Open Font License 1.1 (`mods/matrix/fonts/OFL-MatrixRain.txt`). It is cut down to the rain's glyphs and mirrored.
- `mods/matrix-tabs` is a copy of Herdr's tab bar, and `mods/matrix/views/spaces.js` keeps the logic of Herdr's spaces list. Both come from Herdr 0.1.16.
- Asking the CLIs for their limits follows the herdr-usage-limits mod by Anton Nozikov and herdr-mod-ai-usage by jmalicki (both MIT).
- The Matrix and Agent Smith belong to Warner Bros. This is a fan theme.
- The Claude and Codex logos belong to Anthropic and OpenAI. They mark which agent runs in a terminal.
- The three alert sounds were made for Matrix with Mirelo Text to Audio on Higgsfield.
- The code is under the MIT licence (`LICENSE`).
