#!/usr/bin/env python3
"""What fills a Claude Code session's context window, by category.

Reads the session's transcript (JSON lines) from the last compaction on and
sums the characters in each category. The mod scales those shares to the
token count Claude Code measured, so every figure is an estimate.

Categories:
  system     the system prompt and tool definitions (the latest
             api-request-shape record, which may sit before the compaction)
  prompts    your prompts, including queued ones
  summary    the summary a compaction leaves
  replies    Claude's replies
  thinking   Claude's thinking: reported as output tokens and visible
             characters, so the mod can work out the hidden part
  calls      tool calls (the inputs Claude sent)
  results    tool results, grouped by tool: Read, Bash, Grep/Glob, Agent,
             MCP tools, Others
  extras     attachments and reminders, grouped: Skills, Files,
             Instructions, Tool lists, Reminders

It also counts what happened since the compaction, for the forecast:
prompts, tool calls, and the token count the compaction left.

Reads only the transcript it is given, and only a .jsonl file in Claude
Code's projects folder (CLAUDE_CONFIG_DIR/projects, else ~/.claude/projects).
Writes nothing. Caps the work: at most the last 24 MB after the compaction,
96 MB scanned backwards to find the compaction and the system prompt, 8
seconds for those backward scans and about 16 seconds in all, so the mod's
20-second limit is never reached. When a cap cuts the reading short, the
answer says "partial": true.

Usage: python3 -I context-breakdown.py <transcript.jsonl>
"""

import json
import os
import sys
import time

START = time.monotonic()
SCAN_UNTIL = START + 8.0    # the backward scans stop here
READ_UNTIL = START + 16.0   # and the reading forwards here
HOME = os.path.expanduser("~")
PROJECTS = os.path.join(os.path.expanduser(os.environ.get("CLAUDE_CONFIG_DIR") or os.path.join(HOME, ".claude")), "projects")

TAIL_CAP = 24 * 1024 * 1024
SCAN_CAP = 96 * 1024 * 1024
CHUNK = 4 * 1024 * 1024
RECORD_CAP = 4 * 1024 * 1024  # a compaction or request-shape record is never longer
CHARS_PER_TOKEN = 4
IMAGE_TOKENS = 1600  # about what one full-size image costs, counted as characters

BOUNDARY = b'"subtype":"compact_boundary"'
SHAPE = b'"type":"api-request-shape"'

# Attachments that are a full snapshot each time: only the latest counts.
SNAPSHOT = {"deferred_tools_record", "environment", "command_permissions", "auto_mode", "model",
            "credential_org", "remote_session_change", "session_context", "date"}
# Records of what was sent elsewhere, not context of their own.
SKIP = {"prompt_snapshot"}
SKILLS = {"invoked_skills", "skill_listing"}
FILES = {"file", "compact_file_reference", "edited_text_file", "edited_image_file", "directory",
         "selected_lines_in_ide", "opened_file_in_ide", "pdf_reference", "image"}
INSTRUCTIONS = {"instructions", "nested_memory", "memory", "relevant_memories", "claude_md"}
TOOL_LISTS = {"deferred_tools_delta", "deferred_tools_record", "mcp_instructions_delta", "agent_listing_delta",
              "mcp_resource", "tool_listing"}
PROMPTISH = {"queued_command"}


def strlen(value, depth=0):
    """Characters of text in a value: its strings, not the JSON around them."""
    if depth > 12:
        return 0
    if isinstance(value, str):
        return len(value)
    if isinstance(value, dict):
        if value.get("type") in ("image", "document") and isinstance(value.get("source"), dict):
            return IMAGE_TOKENS * CHARS_PER_TOKEN
        return sum(strlen(v, depth + 1) for k, v in value.items() if k not in ("type", "id", "uuid", "tool_use_id", "signature"))
    if isinstance(value, list):
        return sum(strlen(v, depth + 1) for v in value)
    return 0


def line_start(f, offset):
    """The offset where the line holding `offset` starts."""
    pos = offset
    while pos > 0:
        start = max(0, pos - 1024 * 1024)
        f.seek(start)
        block = f.read(pos - start)
        i = block.rfind(b"\n")
        if i >= 0:
            return start + i + 1
        pos = start
    return 0


def find_back(f, size, needle, check):
    """The start of the last line that holds `needle` and passes `check`, or
    None. Scans backwards, at most SCAN_CAP bytes and until SCAN_UNTIL. Also
    says if it gave up."""
    pos = size
    while pos > 0:
        if size - pos >= SCAN_CAP or time.monotonic() >= SCAN_UNTIL:
            return None, True
        start = max(0, pos - CHUNK)
        f.seek(start)
        block = f.read(min(size, pos + len(needle)) - start)
        i = block.rfind(needle)
        next_pos = start
        while i >= 0:
            at = line_start(f, start + i)
            f.seek(at)
            line = f.readline(RECORD_CAP + 1)
            if len(line) <= RECORD_CAP:  # a longer line is some other record quoting it
                try:
                    rec = json.loads(line)
                    if check(rec):
                        return at, False
                except Exception:
                    pass
            if time.monotonic() >= SCAN_UNTIL:
                return None, True
            # Other hits in the same line are the same record: look before it.
            if at <= start:
                next_pos = at
                break
            i = block.rfind(needle, 0, at - start)
        pos = next_pos
    return None, False


def read_line_at(f, offset):
    f.seek(offset)
    return f.readline()


def tool_group(name):
    name = name or ""
    if name == "Read" or name == "NotebookRead":
        return "Read"
    if name == "Bash" or name == "BashOutput":
        return "Bash"
    if name in ("Grep", "Glob", "LS"):
        return "Grep/Glob"
    if name in ("Agent", "Task", "TaskOutput"):
        return "Agent"
    if name.startswith("mcp__"):
        return "MCP tools"
    return "Others"


def extra_group(kind):
    if kind in SKILLS:
        return "Skills"
    if kind in FILES:
        return "Files"
    if kind in INSTRUCTIONS:
        return "Instructions"
    if kind in TOOL_LISTS:
        return "Tool lists"
    return "Reminders"


def main():
    path = sys.argv[1] if len(sys.argv) > 1 else ""
    out = {"ok": False}
    # The mod shows the error after "The transcript couldn't be read: ".
    real = os.path.realpath(path) if path else ""
    if not real.endswith(".jsonl") or not real.startswith(os.path.realpath(PROJECTS) + os.sep):
        out["error"] = "it isn't a .jsonl file in Claude Code's projects folder."
        print(json.dumps(out))
        return
    path = real
    try:
        size = os.path.getsize(path)
    except OSError as e:
        out["error"] = str(e.strerror or e)
        print(json.dumps(out))
        return

    chars = {"system": 0, "prompts": 0, "summary": 0, "replies": 0, "calls": 0, "results": 0, "extras": 0}
    results = {}
    extras = {}
    snapshots = {}
    since = {"boundary": False, "prompts": 0, "calls": 0, "postTokens": None, "preTokens": None, "trigger": None,
             "at": None, "firstTokens": None, "images": 0}

    with open(path, "rb") as f:
        boundary_at, cut = find_back(f, size, BOUNDARY, lambda r: r.get("type") == "system" and r.get("subtype") == "compact_boundary")
        shape_at, _ = find_back(f, size, SHAPE, lambda r: r.get("type") == "api-request-shape")
        partial = False
        start = boundary_at
        if start is None:
            start = 0
            if cut or size > TAIL_CAP:
                start = max(0, size - TAIL_CAP)
                partial = start > 0
        elif size - start > TAIL_CAP:
            start = size - TAIL_CAP
            partial = True

        # The system prompt and tools, from the latest shape record.
        system_found = False
        if shape_at is not None:
            try:
                rec = json.loads(read_line_at(f, shape_at))
                shape = rec.get("shape") or {}
                chars["system"] += strlen(shape.get("system"))
                chars["system"] += len(json.dumps(shape.get("tools") or [], separators=(",", ":")))
                system_found = True
            except Exception:
                pass

        f.seek(start)
        if start > 0 and start != boundary_at:
            f.readline()  # skip the cut line
        names = {}  # tool_use id -> tool name
        msgs = {}   # assistant message id -> [visible chars, output tokens, thinking chars]
        for n, raw in enumerate(f):
            if n % 200 == 0 and time.monotonic() >= READ_UNTIL:
                partial = True
                break
            if not raw.strip():
                continue
            # Records the mod never counts: skip them before parsing.
            head = raw[:200]
            if b'"api-request' in head or b'"file-history' in head or b'"queue-operation"' in head:
                continue
            try:
                r = json.loads(raw)
            except Exception:
                continue
            kind = r.get("type")
            if r.get("isSidechain"):
                continue
            if kind == "system":
                if r.get("subtype") == "compact_boundary":
                    # A later boundary than the one found (the file grew): start again from it.
                    meta = r.get("compactMetadata") or {}
                    since.update(boundary=True, prompts=0, calls=0, postTokens=meta.get("postTokens"),
                                 preTokens=meta.get("preTokens"), trigger=meta.get("trigger"), firstTokens=None)
                    since["at"] = r.get("timestamp")
                    sys_chars = chars["system"]
                    chars = {k: 0 for k in chars}
                    chars["system"] = sys_chars
                    results, extras, snapshots, msgs = {}, {}, {}, {}
                continue
            if kind == "attachment":
                a = r.get("attachment") or {}
                t = a.get("type") or "other"
                if t in SKIP:
                    continue
                n = strlen(a)
                if t in PROMPTISH:
                    chars["prompts"] += n
                    continue
                if t in SNAPSHOT:
                    snapshots[t] = n
                    continue
                g = extra_group(t)
                extras[g] = extras.get(g, 0) + n
                chars["extras"] += n
                continue
            if kind == "user":
                msg = r.get("message") or {}
                content = msg.get("content")
                if r.get("isCompactSummary"):
                    chars["summary"] += strlen(content)
                    continue
                if isinstance(content, str):
                    blocks = [{"type": "text", "text": content}]
                else:
                    blocks = [c for c in (content or []) if isinstance(c, dict)]
                prompt = False
                for c in blocks:
                    t = c.get("type")
                    if t == "tool_result":
                        g = tool_group(names.get(c.get("tool_use_id")))
                        n = strlen(c.get("content"))
                        results[g] = results.get(g, 0) + n
                        chars["results"] += n
                        if isinstance(c.get("content"), list):
                            since["images"] += sum(1 for x in c["content"] if isinstance(x, dict) and x.get("type") == "image")
                    elif t == "text":
                        text = c.get("text") or ""
                        if r.get("isMeta"):
                            g = "Skills" if text.startswith("Base directory for this skill") else "Reminders"
                            extras[g] = extras.get(g, 0) + len(text)
                            chars["extras"] += len(text)
                        elif text.lstrip().startswith("<system-reminder>"):
                            extras["Reminders"] = extras.get("Reminders", 0) + len(text)
                            chars["extras"] += len(text)
                        else:
                            chars["prompts"] += len(text)
                            if not (text.startswith("<") and ("command-name" in text[:200] or "local-command" in text[:200])):
                                prompt = True
                    elif t in ("image", "document"):
                        chars["prompts"] += strlen(c)
                        since["images"] += 1
                    else:
                        chars["prompts"] += strlen(c)
                if prompt:
                    since["prompts"] += 1
                continue
            if kind != "assistant":
                continue
            msg = r.get("message") or {}
            if msg.get("model") == "<synthetic>":
                continue
            mid = msg.get("id") or r.get("uuid")
            entry = msgs.setdefault(mid, [0, 0, 0])
            usage = msg.get("usage") or {}
            entry[1] = max(entry[1], int(usage.get("output_tokens") or 0))
            if since["firstTokens"] is None and usage:
                first = int(usage.get("input_tokens") or 0) + int(usage.get("cache_read_input_tokens") or 0) + int(usage.get("cache_creation_input_tokens") or 0)
                if first > 0:
                    since["firstTokens"] = first
            for c in msg.get("content") or []:
                if not isinstance(c, dict):
                    continue
                t = c.get("type")
                if t == "text":
                    n = len(c.get("text") or "")
                    chars["replies"] += n
                    entry[0] += n
                elif t == "thinking":
                    entry[2] += len(c.get("thinking") or "")
                elif t == "redacted_thinking":
                    pass
                elif t == "tool_use":
                    names[c.get("id")] = c.get("name")
                    n = len(c.get("name") or "") + len(json.dumps(c.get("input") or {}, separators=(",", ":")))
                    chars["calls"] += n
                    entry[0] += n
                    since["calls"] += 1

        # Thinking is often hidden in the transcript (only a summary or a
        # signature is kept), so the mod works it out from the output tokens:
        # what they don't explain by the visible replies and calls.
        thinking = {"shown": 0, "outTokens": 0, "visibleOut": 0}
        for visible, out_tokens, shown in msgs.values():
            thinking["shown"] += shown
            thinking["outTokens"] += out_tokens
            thinking["visibleOut"] += visible

    for n in snapshots.values():
        chars["extras"] += n
    snap_total = sum(snapshots.values())
    if snap_total:
        extras["Reminders"] = extras.get("Reminders", 0) + snap_total

    out.update({
        "ok": True, "size": size, "partial": partial, "systemFound": system_found,
        "chars": chars, "thinking": thinking, "results": results, "extras": extras, "total": sum(chars.values()),
        "since": since, "charsPerToken": CHARS_PER_TOKEN,
    })
    print(json.dumps(out, separators=(",", ":")))


if __name__ == "__main__":
    main()
