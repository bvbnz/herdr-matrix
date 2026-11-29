#!/usr/bin/env python3
"""What the remote panel lists: Claude Code skills and plugins, and Herdr mods.

    python3 -I remote-inventory.py '{"repo": "/path/to/repo" | null, "appHome": "~/.config/herdr-app"}'

Prints one JSON object:

    { "skills":  [ { name, description, path, scope: "personal" | "repo" } ],
      "plugins": [ { id, name, marketplace, on } ],
      "mods":    [ { folder, path, title, shipped } ] }

Skills come from ~/.claude/skills/*/SKILL.md (CLAUDE_CONFIG_DIR/skills when
that is set) and <repo>/.claude/skills/*/SKILL.md (name and description from
the front matter). Plugins come from `enabledPlugins` in ~/.claude/settings.json
(CLAUDE_CONFIG_DIR/settings.json). Mods are the folders in
<appHome>/mods; a mod is Herdr's own when installed.json names it. It reads
files only.
"""

import glob
import json
import os
import re
import sys

HOME = os.path.expanduser("~")
CLAUDE = os.path.expanduser(os.environ.get("CLAUDE_CONFIG_DIR") or os.path.join(HOME, ".claude"))


def front_matter(path):
    """The simple keys of a SKILL.md's YAML front matter, block scalars included."""
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            text = f.read(65536)
    except OSError:
        return {}
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        return {}
    out = {}
    key = None
    block = None  # lines of a | or > value
    fold = False
    for line in lines[1:]:
        if line.strip() == "---":
            break
        m = re.match(r"^([A-Za-z0-9_-]+):\s*(.*)$", line)
        if m and not line.startswith((" ", "\t")):
            if key and block is not None:
                out[key] = (" " if fold else "\n").join(s.strip() for s in block).strip()
            key, value = m.group(1), m.group(2).strip()
            block = None
            if value in ("|", "|-", "|+", ">", ">-", ">+"):
                block = []
                fold = value.startswith(">")
            else:
                if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
                    value = value[1:-1]
                out[key] = value
        elif block is not None:
            block.append(line)
        elif key and line.startswith((" ", "\t")) and isinstance(out.get(key), str):
            out[key] = f"{out[key]} {line.strip()}".strip()  # a plain value that wraps
    if key and block is not None:
        out[key] = (" " if fold else "\n").join(s.strip() for s in block).strip()
    return out


def skills_in(folder, scope):
    found = []
    for path in sorted(glob.glob(os.path.join(glob.escape(folder), "*", "SKILL.md"))):
        meta = front_matter(path)
        name = meta.get("name") or os.path.basename(os.path.dirname(path))
        desc = re.sub(r"\s+", " ", meta.get("description", "")).strip()
        found.append({"name": name, "description": desc[:400], "path": path, "scope": scope})
    return found


def plugins():
    try:
        with open(os.path.join(CLAUDE, "settings.json"), encoding="utf-8") as f:
            settings = json.load(f)
    except (OSError, ValueError):
        return []
    enabled = settings.get("enabledPlugins") if isinstance(settings, dict) else None
    if not isinstance(enabled, dict):
        return []
    out = []
    for pid, on in sorted(enabled.items()):
        name, _, market = pid.partition("@")
        out.append({"id": pid, "name": name, "marketplace": market, "on": bool(on)})
    return out


def mods(app_home):
    root = os.path.join(app_home, "mods")
    try:
        with open(os.path.join(app_home, "installed.json"), encoding="utf-8") as f:
            shipped = {k for k in json.load(f) if isinstance(k, str) and ":" not in k}
    except (OSError, ValueError, TypeError):
        shipped = set()
    out = []
    try:
        names = sorted(os.listdir(root))
    except OSError:
        return out
    for name in names:
        path = os.path.join(root, name)
        if name.startswith(".") or not os.path.isdir(path):
            continue
        title = ""
        try:
            with open(os.path.join(path, "mod.json"), encoding="utf-8") as f:
                meta = json.load(f)
            title = (meta.get("title") if isinstance(meta, dict) else "") or ""
        except (OSError, ValueError):
            pass
        if not isinstance(title, str):
            title = str(title)
        out.append({"folder": name, "path": path, "title": title, "shipped": name in shipped})
    return out


def main():
    try:
        req = json.loads(sys.argv[1]) if len(sys.argv) > 1 else {}
    except ValueError:
        req = {}
    if not isinstance(req, dict):
        req = {}
    app_home = req.get("appHome") if isinstance(req.get("appHome"), str) and req.get("appHome") else os.path.join(HOME, ".config", "herdr-app")
    skills = skills_in(os.path.join(CLAUDE, "skills"), "personal")
    repo = req.get("repo")
    if isinstance(repo, str) and repo:
        skills += skills_in(os.path.join(repo, ".claude", "skills"), "repo")
    json.dump({"skills": skills, "plugins": plugins(), "mods": mods(app_home)}, sys.stdout, separators=(",", ":"))


if __name__ == "__main__":
    main()
