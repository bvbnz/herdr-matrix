#!/usr/bin/env python3
"""Recent Claude Code sessions in one folder, for the Matrix mod's revive panel.

Claude Code keeps each session's transcript in ~/.claude/projects/<folder>/,
where <folder> is the session's start folder with every character other than
a letter or a digit written as "-". This prints the newest sessions there,
each with a name: the name the person gave it, else Claude's own title, else
the first thing the person typed.

Transcripts can be tens of megabytes, so titles are found with mmap from the
end of the file, and the first prompt is read from the first few hundred lines,
passing over any line longer than 64 KB (a pasted file or an image, never a
typed prompt). It reads nothing else and writes nothing.

Usage: python3 -I revive-sessions.py '{"cwd": "/path", "count": 15}'
Prints: {"folder": path | null, "sessions": [{"id", "title", "at", "size", "cwd"}]}
"""

import glob
import json
import mmap
import os
import re
import sys

HOME = os.path.expanduser("~")
CLAUDE = os.path.expanduser(os.environ.get("CLAUDE_CONFIG_DIR") or os.path.join(HOME, ".claude"))
PROJECTS = os.path.join(CLAUDE, "projects")
UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
LINE_CAP = 64 * 1024


def project_folder(cwd):
    name = re.sub(r"[^A-Za-z0-9]", "-", cwd)
    path = os.path.join(PROJECTS, name)
    if os.path.isdir(path):
        return path
    # Long folder names are cut and given a hash.
    if len(name) > 200:
        hits = sorted(glob.glob(os.path.join(PROJECTS, glob.escape(name[:200]) + "*")))
        if hits:
            return hits[0]
    return None


def last_record(mm, kind):
    """The last record of this type, parsed, or None."""
    for marker in (b'"type":"' + kind + b'"', b'"type": "' + kind + b'"'):
        at = mm.rfind(marker)
        if at < 0:
            continue
        start = mm.rfind(b"\n", 0, at) + 1
        end = mm.find(b"\n", at)
        if end < 0:
            end = len(mm)
        try:
            return json.loads(mm[start:end])
        except Exception:
            return None
    return None


def short_lines(f, cap=LINE_CAP):
    """The file's lines, each None when it is longer than `cap` bytes. A long
    line is passed over a block at a time, never held whole."""
    while True:
        line = f.readline(cap + 1)
        if not line:
            return
        if len(line) <= cap or line.endswith(b"\n"):
            yield line if len(line) <= cap else None
            continue
        while line and not line.endswith(b"\n"):
            line = f.readline(1024 * 1024)
        yield None


def first_prompt(path):
    """The first thing the person typed, and the folder the session ran in."""
    cwd = None
    try:
        with open(path, "rb") as f:
            for n, line in enumerate(short_lines(f)):
                if n > 400:
                    break
                if line is None:
                    continue
                try:
                    r = json.loads(line)
                except Exception:
                    continue
                if cwd is None and isinstance(r.get("cwd"), str):
                    cwd = r["cwd"]
                if r.get("type") != "user" or r.get("isMeta") or r.get("isSidechain"):
                    continue
                content = (r.get("message") or {}).get("content")
                texts = []
                if isinstance(content, str):
                    texts = [content]
                elif isinstance(content, list):
                    texts = [b.get("text", "") for b in content if isinstance(b, dict) and b.get("type") == "text"]
                for t in texts:
                    t = t.strip()
                    if t and not t.startswith("<"):
                        return " ".join(t.split())[:160], cwd
    except OSError:
        pass
    return None, cwd


def describe(path):
    sid = os.path.basename(path)[:-6]
    st = os.stat(path)
    title = None
    try:
        with open(path, "rb") as f:
            if st.st_size > 0:
                with mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as mm:
                    custom = last_record(mm, b"custom-title")
                    if custom and custom.get("customTitle"):
                        title = custom["customTitle"]
                    else:
                        ai = last_record(mm, b"ai-title")
                        if ai and ai.get("aiTitle"):
                            title = ai["aiTitle"]
    except (OSError, ValueError):
        pass
    prompt, cwd = first_prompt(path)
    if not title and not prompt:
        return None
    return {"id": sid, "title": title or prompt, "fromPrompt": not title, "at": int(st.st_mtime * 1000), "size": st.st_size, "cwd": cwd}


def main():
    try:
        req = json.loads(sys.argv[1]) if len(sys.argv) > 1 else {}
    except ValueError:
        req = {}
    if not isinstance(req, dict):
        req = {}
    cwd = req.get("cwd") if isinstance(req.get("cwd"), str) else ""
    count = req.get("count")
    count = max(1, min(int(count), 200)) if isinstance(count, (int, float)) and not isinstance(count, bool) else 15
    folder = project_folder(cwd) if cwd else None
    out = []
    if folder:
        files = [p for p in glob.glob(os.path.join(folder, "*.jsonl")) if UUID.match(os.path.basename(p)[:-6])]
        files.sort(key=lambda p: os.path.getmtime(p), reverse=True)
        for path in files:
            if len(out) >= count:
                break
            try:
                item = describe(path)
            except OSError:
                item = None
            if item:
                out.append(item)
    print(json.dumps({"folder": folder, "sessions": out}))


if __name__ == "__main__":
    main()
