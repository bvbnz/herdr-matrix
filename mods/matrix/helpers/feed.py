#!/usr/bin/env python3
"""The Matrix mod's data feed.

Reads Claude Code's own files and prints one JSON object for the mod:

- For each terminal running Claude Code (by the process id Herdr reports),
  its session: model, context, turn, tools, files, subagents, plan, todos,
  spend, and what it is doing now.
- "week": tokens and spend by model across every session in the last seven
  days (or since the weekly limit last reset), and the agents' share. It is
  worked out when the request asks for it; other runs repeat the last one.

It reads transcripts from where it left off last time, so each run reads
only what is new, 8 MB at a time. A run spends at most about 20 seconds
reading; whatever it has not reached by then, the next run picks up. A
transcript seen for the first time is read from its last 8 MB first, so the
model, context and current turn are right at once. The part before that is
read afterwards, when a run has time, and only then do the totals (turns,
tool calls, tokens, spend) count it. Until then the session says
"partial": true.

Nothing here writes outside the cache file the mod names (and its .lock and
temporary files beside it), sends anything anywhere, or reads credentials.
The cache is written only when it changed, under a lock, by replacing the
whole file at once.

The output changes only when something happened: it carries no clock. The
tool-call buckets move on fixed 15-second steps, and the week's "since" is
the start of its first counted hour.

Usage: python3 -I feed.py '<request json>'
Request: {"terminals": [{"address", "pid", "cwd", "argv"}], "cache": path,
          "week": bool, "weekStart": ms, "budget": seconds (for tests)}
"""

import glob
import json
import os
import re
import sys
import time
from datetime import datetime

try:
    import fcntl
except ImportError:  # Windows, which the mod doesn't support yet
    fcntl = None

START = time.monotonic()
NOW = time.time() * 1000
HOME = os.path.expanduser("~")
CLAUDE = os.path.expanduser(os.environ.get("CLAUDE_CONFIG_DIR") or os.path.join(HOME, ".claude"))
PROJECTS = os.path.join(CLAUDE, "projects")
SESSIONS = os.path.join(CLAUDE, "sessions")
STATUSLINE = os.path.join(CLAUDE, "state", "herdr-matrix", "statusline")

CACHE_VERSION = 2
CHUNK = 8 * 1024 * 1024       # bytes read at a time
TAIL = 8 * 1024 * 1024        # a new transcript's last part, read first
MAX_LINE = 64 * 1024 * 1024   # a longer line is skipped, never held whole
BUDGET_S = 20.0               # seconds a run spends reading, at most
LOCK_WAIT_S = 8.0             # how long to wait for another run's lock
DEADLINE = [START + BUDGET_S]
UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.IGNORECASE)

# $ per million tokens: input, cache write, cache read, output.
# Source: https://platform.claude.com/docs/en/about-claude/pricing, read 15 Nov 2026.
PRICES = {
    "fable-5-2": (8, 10, 0.2, 40), "fable-5-1": (10, 12.5, 0.25, 50), "fable-5": (10, 12.5, 1, 50),
    "mythos-5-2": (8, 10, 0.2, 40), "mythos-5-1": (10, 12.5, 0.25, 50), "mythos-5": (10, 12.5, 1, 50),
    "opus-5-5": (4, 5, 0.2, 20), "opus-5": (5, 6.25, 0.5, 25), "opus-4-8": (5, 6.25, 0.5, 25),
    "opus-4-7": (5, 6.25, 0.5, 25), "opus-4-6": (5, 6.25, 0.5, 25), "opus-4-5": (5, 6.25, 0.5, 25),
    "opus-4-1": (15, 18.75, 1.5, 75), "opus-4": (15, 18.75, 1.5, 75),
    "sonnet-5-5": (2, 2.5, 0.1, 10), "sonnet-5": (2, 2.5, 0.2, 10), "sonnet-4-6": (3, 3.75, 0.3, 15),
    "sonnet-4-5": (3, 3.75, 0.3, 15), "sonnet-4": (3, 3.75, 0.3, 15),
    "haiku-5-5": (0.1, 0.125, 0.01, 0.5), "haiku-4-5": (1, 1.25, 0.1, 5),
}
FAMILY = re.compile(r"(fable|mythos|opus|sonnet|haiku)-(\d{1,2})(?!\d)(?:-(\d{1,2})(?!\d))?")

EDIT_TOOLS = {"Edit", "Write", "MultiEdit", "NotebookEdit"}
READ_TOOLS = {"Read", "NotebookRead"}
DRAFT_EXT = (".md", ".html", ".txt", ".eml", ".docx")
# A writing linter to watch for, from the settings ("lintScript"): a part of
# its command line. Empty: no LINT light.
LINT_MARK = ""
BUCKET_MS = 15_000
BUCKETS = 12
HOUR_MS = 3_600_000


def out_of_time():
    return time.monotonic() >= DEADLINE[0]


def price_of(model):
    m = FAMILY.search(model or "")
    if not m:
        return PRICES["sonnet-5-5"], True
    fam, major, minor = m.group(1), m.group(2), m.group(3)
    for key in (f"{fam}-{major}-{minor}" if minor else None, f"{fam}-{major}"):
        if key and key in PRICES:
            return PRICES[key], False
    best = [k for k in PRICES if k.startswith(fam + "-")]
    return (PRICES[best[0]] if best else PRICES["sonnet-5-5"]), True


def cost_of(model, t):
    p, _ = price_of(model)
    return (t.get("input", 0) * p[0] + t.get("cacheWrite", 0) * p[1] + t.get("cacheRead", 0) * p[2] + t.get("output", 0) * p[3]) / 1e6


def ts(record):
    t = record.get("timestamp")
    if not t or not isinstance(t, str):
        return None
    try:
        return datetime.fromisoformat(t.replace("Z", "+00:00")).timestamp() * 1000
    except ValueError:
        return None


def short(text, n):
    s = re.sub(r"\s+", " ", str(text or "")[: n * 8]).strip()
    return s if len(s) <= n else s[: n - 1] + "…"


def tool_detail(name, inp):
    if not isinstance(inp, dict):
        return ""
    for key in ("file_path", "notebook_path", "path", "pattern", "command", "url", "query", "description", "skill", "prompt"):
        v = inp.get(key)
        if isinstance(v, str) and v:
            if key in ("file_path", "notebook_path", "path"):
                return v.replace(HOME, "~")
            return short(v, 90)
    return ""


def new_agg():
    return {
        "prompts": 0, "promptAt": None, "lastAt": None, "turnMs": [], "turnOpen": None,
        "model": None, "context": None, "calls": 0, "callTimes": [], "tools": {},
        "changed": [], "read": [], "seen": [], "byModel": {}, "lastWords": "", "phase": "idle",
        "tool": None, "toolDetail": "", "toolAt": None, "pendingAsk": None, "plan": None, "planAt": None,
        "todos": None, "compactions": 0, "preCompact": None, "branch": None, "draftAt": None, "lintAt": None,
        "lintOk": None, "effort": None, "errorAt": None, "agentResults": {}, "title": None, "cwd": None, "version": None,
        "permissionMode": None, "maxContext": 0,
    }


def push_unique(lst, item, cap):
    if item in lst:
        lst.remove(item)
    lst.append(item)
    del lst[:-cap]


def add_tokens(agg, model, usage):
    t = agg["byModel"].setdefault(model or "unknown", {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0})
    t["input"] += int(usage.get("input_tokens") or 0)
    t["output"] += int(usage.get("output_tokens") or 0)
    t["cacheRead"] += int(usage.get("cache_read_input_tokens") or 0)
    t["cacheWrite"] += int(usage.get("cache_creation_input_tokens") or 0)


def apply_todo_ops(todos, ops):
    """Marks to-dos done (1-based) and starts the next one, as update_plan does."""
    for op in ops:
        for i in op.get("done") or []:
            if isinstance(i, int) and 1 <= i <= len(todos):
                todos[i - 1]["status"] = "completed"
        start = op.get("start")
        if isinstance(start, int) and 1 <= start <= len(todos):
            for t in todos:
                if t["status"] == "in_progress":
                    t["status"] = "pending"
            todos[start - 1]["status"] = "in_progress"


def fold(agg, r, main=True):
    """Adds one transcript record to the running aggregate."""
    if not isinstance(r, dict):
        return
    kind = r.get("type")
    if kind == "api-request":
        # The effort level each request asked for: low, medium, high, xhigh or max.
        effort = ((r.get("params") or {}).get("output_config") or {}).get("effort")
        if isinstance(effort, str) and effort:
            agg["effort"] = effort
    at = ts(r)
    if at:
        agg["lastAt"] = at
    if r.get("gitBranch"):
        agg["branch"] = r["gitBranch"]
    if r.get("cwd"):
        agg["cwd"] = r["cwd"]
    if r.get("version"):
        agg["version"] = r["version"]
    if kind == "ai-title":
        agg["title"] = r.get("aiTitle")
        return
    if kind == "permission-mode":
        agg["permissionMode"] = r.get("permissionMode")
        return
    if kind == "system":
        sub = r.get("subtype")
        if sub == "compact_boundary":
            agg["compactions"] += 1
            meta = r.get("compactMetadata") or {}
            agg["preCompact"] = meta.get("preTokens")
            agg["maxContext"] = max(agg.get("maxContext") or 0, int(meta.get("preTokens") or 0))
            agg["context"] = None
        elif sub in ("api_error",) or r.get("level") == "error":
            agg["errorAt"] = at
        return
    if kind == "user":
        msg = r.get("message") or {}
        content = msg.get("content")
        if r.get("isMeta") or (main and r.get("isSidechain")):
            return
        if isinstance(content, list) and any(isinstance(c, dict) and c.get("type") == "tool_result" for c in content):
            for c in content:
                if isinstance(c, dict) and c.get("type") == "tool_result":
                    tid = c.get("tool_use_id")
                    if tid and agg["pendingAsk"] == tid:
                        agg["pendingAsk"] = None
                    if tid:
                        agg["agentResults"][tid] = {"error": bool(c.get("is_error")), "at": at}
                        if len(agg["agentResults"]) > 400:
                            for k in list(agg["agentResults"])[:100]:
                                del agg["agentResults"][k]
            agg["phase"] = "thinking"
            agg["tool"] = None
            return
        text = content if isinstance(content, str) else " ".join(c.get("text", "") for c in (content or []) if isinstance(c, dict) and c.get("type") == "text")
        if not text or text.startswith("<") and ("command-name" in text[:200] or "local-command" in text[:200] or "system-reminder" in text[:60]):
            return
        if agg["promptAt"] and agg.get("answerAt"):
            agg["turnMs"].append(max(0, agg["answerAt"] - agg["promptAt"]))
            del agg["turnMs"][:-20]
        elif "firstIds" in agg and "bridge" not in agg:
            # The later part of a two-part read: the turn before this prompt
            # began in the earlier part, so merge_agg times it.
            agg["bridge"] = agg.get("answerAt")
        agg["prompts"] += 1
        agg["promptAt"] = at
        agg["answerAt"] = None
        agg["phase"] = "thinking"
        agg["pendingAsk"] = None
        return
    if kind != "assistant":
        return
    msg = r.get("message") or {}
    model = msg.get("model")
    usage = msg.get("usage") or {}
    mid = msg.get("id") or r.get("requestId")
    if model and model != "<synthetic>":
        agg["model"] = model
    if r.get("isApiErrorMessage"):
        agg["errorAt"] = at
    # "skip": messages the later part of a two-part read already counted.
    if mid and mid not in agg["seen"] and usage and mid not in agg.get("skip", ()):
        push_unique(agg["seen"], mid, 64)
        first = agg.get("firstIds")
        if first is not None and len(first) < 4 and mid not in first:
            first.append(mid)
        add_tokens(agg, model, usage)
        ctx = int(usage.get("input_tokens") or 0) + int(usage.get("cache_read_input_tokens") or 0) + int(usage.get("cache_creation_input_tokens") or 0) + int(usage.get("output_tokens") or 0)
        if ctx > 0:
            agg["context"] = ctx
            agg["maxContext"] = max(agg.get("maxContext") or 0, ctx)
    agg["answerAt"] = at
    for c in msg.get("content") or []:
        if not isinstance(c, dict):
            continue
        t = c.get("type")
        if t == "thinking":
            agg["phase"] = "thinking"
        elif t == "text":
            words = short(c.get("text"), 400)
            if words:
                agg["lastWords"] = words
                agg["phase"] = "writing"
        elif t == "tool_use":
            name = c.get("name") or "tool"
            inp = c.get("input") or {}
            if not isinstance(inp, dict):
                inp = {}
            agg["calls"] += 1
            agg["tools"][name] = agg["tools"].get(name, 0) + 1
            if at:
                agg["callTimes"].append(at)
                del agg["callTimes"][:-400]
            agg["phase"] = "calling"
            agg["tool"] = name
            agg["toolDetail"] = tool_detail(name, inp)
            agg["toolAt"] = at
            path = inp.get("file_path") or inp.get("notebook_path")
            if name in EDIT_TOOLS and path:
                push_unique(agg["changed"], path, 60)
                if str(path).lower().endswith(DRAFT_EXT):
                    agg["draftAt"] = at
            elif name in READ_TOOLS and path:
                push_unique(agg["read"], path, 60)
            elif name == "Bash" and LINT_MARK and LINT_MARK in str(inp.get("command", "")):
                agg["lintAt"] = at
            elif name == "AskUserQuestion":
                agg["pendingAsk"] = c.get("id")
            elif name == "ExitPlanMode" and inp.get("plan"):
                agg["plan"] = str(inp.get("plan"))[:20000]
                agg["planAt"] = at
            elif name.endswith("update_plan"):
                # The desktop app's turn plan: a list of items, then updates
                # that mark items done (1-based) and start the next one.
                if isinstance(inp.get("items"), list):
                    agg["todos"] = [{"content": short(x.get("content"), 140), "status": x.get("status") or "pending", "activeForm": short(x.get("content"), 140)} for x in inp["items"][:40] if isinstance(x, dict)]
                elif agg.get("todos") is None and "firstIds" in agg:
                    # Updates to a list from the earlier part of a two-part
                    # read: merge_agg applies them.
                    agg.setdefault("todoOps", []).append({"done": inp.get("done"), "start": inp.get("start")})
                    del agg["todoOps"][:-200]
                apply_todo_ops(agg.get("todos") or [], [inp])
            elif name == "TodoWrite" and isinstance(inp.get("todos"), list):
                agg["todos"] = [{"content": short(x.get("content"), 140), "status": x.get("status"), "activeForm": short(x.get("activeForm"), 140)} for x in inp["todos"][:40] if isinstance(x, dict)]


def merge_agg(early, late):
    """One aggregate from a transcript read in two parts: `early`, then `late`."""
    out = dict(late)
    for k in ("prompts", "calls", "compactions"):
        out[k] = (early.get(k) or 0) + (late.get(k) or 0)
    tools = dict(early["tools"])
    for k, v in late["tools"].items():
        tools[k] = tools.get(k, 0) + v
    out["tools"] = tools
    by_model = {m: dict(t) for m, t in early["byModel"].items()}
    for m, t in late["byModel"].items():
        row = by_model.setdefault(m, {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0})
        for k in ("input", "output", "cacheRead", "cacheWrite"):
            row[k] = row.get(k, 0) + t.get(k, 0)
    out["byModel"] = by_model
    turn_ms = list(early["turnMs"])
    if "bridge" in late:
        answer = late["bridge"] if late["bridge"] is not None else early.get("answerAt")
        if early.get("promptAt") and answer:
            turn_ms.append(max(0, answer - early["promptAt"]))
    out["turnMs"] = (turn_ms + late["turnMs"])[-20:]
    out["callTimes"] = (early["callTimes"] + late["callTimes"])[-400:]
    for k in ("changed", "read"):
        lst = list(early[k])
        for p in late[k]:
            push_unique(lst, p, 60)
        out[k] = lst
    results = dict(early["agentResults"])
    for k, v in late["agentResults"].items():  # as fold() keeps them
        results[k] = v
        if len(results) > 400:
            for old in list(results)[:100]:
                del results[old]
    out["agentResults"] = results
    out["maxContext"] = max(early.get("maxContext") or 0, late.get("maxContext") or 0)
    # What the later part never said, the earlier part may have.
    for k in ("model", "effort", "title", "permissionMode", "branch", "cwd", "version", "plan", "planAt", "todos", "preCompact",
              "draftAt", "lintAt", "errorAt", "lastAt", "promptAt", "answerAt", "toolAt"):
        if out.get(k) is None:
            out[k] = early.get(k)
    if not out.get("lastWords"):
        out["lastWords"] = early.get("lastWords") or ""
    if out.get("context") is None and not late.get("compactions"):
        out["context"] = early.get("context")
    if late.get("todos") is None and late.get("todoOps") and early.get("todos"):
        out["todos"] = [dict(t) for t in early["todos"]]
        apply_todo_ops(out["todos"], late["todoOps"])
    for k in ("firstIds", "skip", "bridge", "todoOps"):
        out.pop(k, None)
    return out


def scan(path, offset, handle, stop=None):
    """Calls handle(line) for each whole line from `offset` on (up to `stop`
    when given), reading a chunk at a time, until the lines or the run's time
    run out. Returns the offset just past the last line it took."""
    with open(path, "rb") as f:
        f.seek(offset)
        carry = b""        # the start of a line that runs on into the next chunk
        skipping = False   # inside a line too long to keep
        while not out_of_time():
            want = CHUNK if stop is None else min(CHUNK, stop - offset - len(carry))
            if want <= 0:
                break
            data = f.read(want)
            if not data:
                break
            buf = carry + data
            end = buf.rfind(b"\n")
            if end < 0:
                carry = buf
            else:
                body = buf[: end + 1]
                carry = buf[end + 1:]
                if skipping:
                    body = body[body.find(b"\n") + 1:]
                    skipping = False
                for line in body.split(b"\n"):
                    if line.strip():
                        handle(line)
                offset += end + 1
            if len(carry) > MAX_LINE:
                # Too long to be worth holding: pass over the rest of it.
                offset += len(carry)
                carry = b""
                skipping = True
    return offset


def tail_start(path, size):
    """Where a first read starts: the first line that begins in the last TAIL bytes."""
    if size <= TAIL:
        return 0
    with open(path, "rb") as f:
        pos = size - TAIL
        while pos > 0:
            low = max(0, pos - 1024 * 1024)
            f.seek(low)
            i = f.read(pos - low).rfind(b"\n")
            if i >= 0:
                return low + i + 1
            pos = low
    return 0


def folder(agg, main):
    def handle(line):
        try:
            fold(agg, json.loads(line), main)
        except Exception:
            pass
    return handle


def advance(entry, path, main=True):
    """Reads what is new in a transcript into entry["agg"]. A transcript seen
    for the first time starts at its last TAIL bytes, and entry["head"] keeps
    the part before that for backfill()."""
    try:
        st = os.stat(path)
    except OSError:
        return
    cur = entry.get("cursor")
    if not isinstance(cur, dict) or cur.get("ino") != st.st_ino or cur.get("offset", 0) > st.st_size or not isinstance(entry.get("agg"), dict):
        # New, replaced, or cut short: what was counted no longer holds.
        start = tail_start(path, st.st_size)
        entry["agg"] = new_agg()
        entry.pop("head", None)
        if start > 0:
            entry["agg"]["firstIds"] = []
            entry["head"] = {"end": start, "offset": 0, "agg": None}
        cur = {"ino": st.st_ino, "offset": start}
    if cur["offset"] < st.st_size:
        cur = {"ino": st.st_ino, "offset": scan(path, cur["offset"], folder(entry["agg"], main))}
    entry["cursor"] = cur


def backfill(entry, path, main=True):
    """Reads the part of a transcript before its first read, when there is
    time, and folds it into the totals once it is all in."""
    head = entry.get("head")
    if not isinstance(head, dict) or out_of_time():
        return
    if not isinstance(head.get("agg"), dict):
        head["agg"] = new_agg()
        head["agg"]["skip"] = list(entry["agg"].get("firstIds") or [])
    try:
        head["offset"] = scan(path, head["offset"], folder(head["agg"], main), stop=head["end"])
    except OSError:
        return
    if head["offset"] >= head["end"]:
        entry["agg"] = merge_agg(head["agg"], entry["agg"])
        del entry["head"]


def mtime(path):
    try:
        return os.path.getmtime(path)
    except OSError:
        return 0


def find_transcript(session_id):
    hits = glob.glob(os.path.join(glob.escape(PROJECTS), "*", glob.escape(session_id) + ".jsonl"))
    return max(hits, key=mtime) if hits else None


def load_json(path):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return None


def load_dict(path):
    d = load_json(path)
    return d if isinstance(d, dict) else None


def num(v, default=0):
    return v if isinstance(v, (int, float)) and not isinstance(v, bool) else default


def window_of(model, statusline, most=0):
    if statusline:
        size = (statusline.get("context_window") or {}).get("context_window_size")
        if isinstance(size, (int, float)) and size > 0:
            return int(size)
    # A session that has ever held more than 200k tokens has the 1M window.
    if (model and "[1m]" in model) or most > 200_000:
        return 1_000_000
    return 200_000


def compact_at(window):
    # Claude Code compacts on its own before the window fills: about 33k
    # tokens short of a 200k window. An estimate; the app shows it as one.
    return max(0, window - min(int(window * 0.165), 33_000))


def open_session(term, cache, keep):
    """Finds a terminal's session and its subagents, and reads what is new in
    the session's transcript. Returns the work for session_out, a finished
    answer, or None when the terminal has no Claude Code session to show."""
    pid = term.get("pid")
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        return None
    meta = load_dict(os.path.join(SESSIONS, f"{pid}.json"))
    sid = meta.get("sessionId") if meta else None
    if not isinstance(sid, str) or not UUID.match(sid):
        return None
    path = find_transcript(sid)
    if not path:
        return {"done": {"sessionId": sid, "pid": pid, "cwd": meta.get("cwd"), "name": meta.get("name"), "missing": True}}
    entry = cache.get(path)
    if not isinstance(entry, dict) or entry.get("sid") != sid:
        entry = {"sid": sid, "cursor": None, "agg": None}
    cache[path] = entry
    keep.add(path)
    advance(entry, path)
    subs = []
    sub_dir = os.path.join(path[:-6], "subagents")
    if os.path.isdir(sub_dir):
        for sub_path in sorted(glob.glob(os.path.join(glob.escape(sub_dir), "agent-*.jsonl")), key=mtime)[-12:]:
            key = "sub:" + sub_path
            sub = cache.get(key)
            if not isinstance(sub, dict):
                sub = {"cursor": None, "agg": None, "first": None}
            cache[key] = sub
            keep.add(key)
            subs.append((sub_path, sub))
    return {"term": term, "pid": pid, "meta": meta, "sid": sid, "path": path, "entry": entry, "subs": subs}


def open_subagents(job):
    """Reads what is new in a session's subagents' transcripts."""
    for sub_path, sub in job["subs"]:
        advance(sub, sub_path, main=False)
        if sub.get("first") is None:
            try:
                with open(sub_path, "rb") as f:
                    sub["first"] = ts(json.loads(f.readline(1024 * 1024)))
            except Exception:
                sub["first"] = None


def subagent_out(path, entry, agent_results, parent_model):
    agg = entry["agg"]
    aid = os.path.basename(path)[6:-6]
    meta = load_dict(path[:-6] + ".meta.json") or {}
    background = meta.get("requestShape") == "background"
    # A background agent's tool call returns at once ("launched"), so only
    # its own finished flag says it has ended.
    result = None if background else agent_results.get(meta.get("toolUseId") or "")
    finished = bool(meta.get("finished")) or result is not None
    # A background agent you stop gets stoppedByUser, and never finished.
    stopped = bool(meta.get("stoppedByUser"))
    stale = agg["lastAt"] and NOW - agg["lastAt"] > 15 * 60_000
    status = "failed" if result and result.get("error") else ("stopped" if stopped else ("done" if finished else ("stalled" if stale else "running")))
    tokens = sum(t["input"] + t["output"] + t["cacheRead"] + t["cacheWrite"] for t in agg["byModel"].values())
    return {
        "id": aid, "description": meta.get("description") or "", "type": meta.get("agentType") or "",
        # Until its first reply names the model, the one it was asked for:
        # an alias such as "sonnet", or the session's own when it inherits.
        # (pickedEffortModel is the session's model, not the agent's.)
        "model": agg["model"] or (parent_model if meta.get("model") in (None, "", "inherit") else meta.get("model")) or meta.get("pickedEffortModel"), "status": status,
        "startedAt": entry.get("first"), "lastAt": agg["lastAt"], "endedAt": result.get("at") if result else None,
        "phase": agg["phase"], "tool": agg["tool"], "toolDetail": agg["toolDetail"], "calls": agg["calls"],
        "context": agg["context"], "tokens": tokens, "lastWords": agg["lastWords"],
        "byModel": agg["byModel"], "background": background,
    }


def session_out(job):
    term, pid, meta, sid, path = job["term"], job["pid"], job["meta"], job["sid"], job["path"]
    agg = job["entry"]["agg"]
    status = load_dict(os.path.join(STATUSLINE, f"{sid}.json"))
    window = window_of(agg["model"], status, agg.get("maxContext") or 0)
    ctx = agg["context"]
    sl_ctx = ((status or {}).get("context_window") or {}) if status else {}
    if not isinstance(sl_ctx, dict):
        sl_ctx = {}
    if sl_ctx.get("total_input_tokens") is not None and num(status.get("_at")) >= (agg["lastAt"] or 0) - 5000:
        ctx = int(num(sl_ctx.get("total_input_tokens"))) + int(num(sl_ctx.get("total_output_tokens"))) or ctx
    # Fixed 15-second steps, so the buckets only move when a step ends.
    step = int(NOW // BUCKET_MS)
    buckets = [0] * BUCKETS
    for t in agg["callTimes"]:
        i = step - int(t // BUCKET_MS)
        if 0 <= i < BUCKETS:
            buckets[BUCKETS - 1 - i] += 1
    subs = [subagent_out(p, e, agg["agentResults"], agg["model"]) for p, e in job["subs"]]
    by_model = {}
    for m, t in agg["byModel"].items():
        by_model[m] = dict(t, cost=round(cost_of(m, t), 4), main=True)
    for s in subs:
        for m, t in (s.get("byModel") or {}).items():
            row = by_model.setdefault(m, {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "cost": 0, "agents": 0})
            for k in ("input", "output", "cacheRead", "cacheWrite"):
                row[k] = row.get(k, 0) + t.get(k, 0)
            c = cost_of(m, t)
            row["cost"] = round(row.get("cost", 0) + c, 4)
            row["agents"] = round(row.get("agents", 0) + c, 4)
        s.pop("byModel", None)
    lint = None
    if LINT_MARK and agg["draftAt"]:
        lint = "checked" if (agg["lintAt"] or 0) >= agg["draftAt"] else "unchecked"
    turn_ms = agg["turnMs"][-1] if agg["turnMs"] else None
    style = (status or {}).get("output_style") or {}
    # The status line knows the effort level now; the transcript knows the last one asked for.
    level = ((status or {}).get("effort") or {}).get("level") if isinstance((status or {}).get("effort"), dict) else None
    effort = level if isinstance(level, str) and level else agg.get("effort")
    cost = (status or {}).get("cost") or {}
    out = {
        "sessionId": sid, "pid": pid, "transcript": path, "cwd": agg["cwd"] or meta.get("cwd"),
        "name": agg["title"] or meta.get("name"), "version": agg["version"] or meta.get("version"),
        "startedAt": meta.get("startedAt"), "lastAt": agg["lastAt"], "model": agg["model"],
        "permissionMode": agg["permissionMode"], "branch": agg["branch"],
        "outputStyle": style.get("name") if isinstance(style, dict) else None,
        "effort": effort,
        "turn": {"count": agg["prompts"], "startedAt": agg["promptAt"], "lastMs": turn_ms, "phase": agg["phase"],
                 "tool": agg["tool"], "toolDetail": agg["toolDetail"], "toolAt": agg["toolAt"]},
        "context": {"tokens": ctx, "window": window, "percent": round(100 * ctx / window, 1) if ctx else None,
                    "compactAt": compact_at(window), "compactions": agg["compactions"], "preCompact": agg["preCompact"],
                    "exact": bool(status)},
        "calls": {"total": agg["calls"], "buckets": buckets, "tools": dict(sorted(agg["tools"].items(), key=lambda kv: -kv[1])[:12])},
        "files": {"changed": list(reversed(agg["changed"][-30:])), "read": list(reversed(agg["read"][-30:]))},
        "byModel": by_model, "cost": round(sum(v.get("cost", 0) for v in by_model.values()), 4),
        "agentsCost": round(sum(v.get("agents", 0) for v in by_model.values()), 4),
        "subagents": subs, "todos": agg["todos"], "plan": agg["plan"], "planAt": agg["planAt"],
        "lastWords": agg["lastWords"], "asking": bool(agg["pendingAsk"]), "lint": lint,
        "errorAt": agg["errorAt"], "statusline": {"cost": cost.get("total_cost_usd") if isinstance(cost, dict) else None} if status else None,
        "argv": term.get("argv"),
    }
    # The part before the first read isn't in the totals yet.
    if job["entry"].get("head") or any(e.get("head") for _p, e in job["subs"]):
        out["partial"] = True
    return out


def week_ledger(cache, since):
    """Tokens and spend by model in every transcript since `since` (ms)."""
    led = cache.get("week")
    if not isinstance(led, dict) or not isinstance(led.get("files"), dict):
        led = cache["week"] = {"files": {}}
    files = led["files"]
    cutoff = since / 1000 - 3600
    root = glob.escape(PROJECTS)
    found = []
    for path in glob.glob(os.path.join(root, "*", "*.jsonl")) + glob.glob(os.path.join(root, "*", "*", "subagents", "*.jsonl")):
        try:
            st = os.stat(path)
        except OSError:
            continue
        if st.st_mtime >= cutoff:
            found.append((path, st))
    wanted = {p for p, _st in found}
    for path in list(files):
        if path not in wanted:
            del files[path]
    low = since // HOUR_MS
    pending = False
    for path, st in found:
        entry = files.get(path)
        cur = entry.get("cursor") if isinstance(entry, dict) else None
        if not isinstance(entry, dict) or (cur and (cur.get("ino") != st.st_ino or cur.get("offset", 0) > st.st_size)):
            entry = {"cursor": None, "hours": {}, "seen": []}
            cur = None
        offset = cur.get("offset", 0) if cur else 0
        if offset < st.st_size:
            def handle(line, entry=entry):
                if b'"assistant"' not in line or b'"usage"' not in line:
                    return
                try:
                    r = json.loads(line)
                except ValueError:
                    return
                if not isinstance(r, dict) or r.get("type") != "assistant":
                    return
                msg = r.get("message") or {}
                mid = msg.get("id")
                if not mid or mid in entry["seen"]:
                    return
                entry["seen"].append(mid)
                del entry["seen"][:-64]
                model = msg.get("model") or "unknown"
                if model == "<synthetic>":
                    return
                hour = str(int((ts(r) or 0) // HOUR_MS))
                u = msg.get("usage") or {}
                try:
                    add = (int(u.get("input_tokens") or 0), int(u.get("cache_creation_input_tokens") or 0),
                           int(u.get("cache_read_input_tokens") or 0), int(u.get("output_tokens") or 0))
                except (TypeError, ValueError):
                    return
                row = entry["hours"].setdefault(hour, {}).setdefault(model, [0, 0, 0, 0])
                for i in range(4):
                    row[i] += add[i]
            try:
                offset = scan(path, offset, handle)
            except OSError:
                continue
            if offset < st.st_size and out_of_time():
                pending = True
        entry["cursor"] = {"ino": st.st_ino, "offset": offset}
        # Hours before the window are no longer wanted.
        entry["hours"] = {h: v for h, v in entry["hours"].items() if int(h) >= low - 1}
        files[path] = entry
    if pending:
        led["pending"] = True
    else:
        led.pop("pending", None)
    by_model = {}
    agents = 0.0
    total = 0.0
    sessions = 0
    for path, entry in files.items():
        is_agent = "/subagents/" in path
        used = False
        for h, models in entry["hours"].items():
            if int(h) < low:
                continue
            for model, (i, cw, cr, o) in models.items():
                t = {"input": i, "cacheWrite": cw, "cacheRead": cr, "output": o}
                c = cost_of(model, t)
                row = by_model.setdefault(model, {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "cost": 0.0, "agents": 0.0})
                for k in t:
                    row[k] += t[k]
                row["cost"] += c
                total += c
                used = True
                if is_agent:
                    row["agents"] += c
                    agents += c
        if used and not is_agent:
            sessions += 1
    for row in by_model.values():
        row["cost"] = round(row["cost"], 4)
        row["agents"] = round(row["agents"], 4)
    # Counted by the hour, so the week runs from the start of its first hour.
    out = {"since": low * HOUR_MS, "byModel": by_model, "cost": round(total, 4), "agentsCost": round(agents, 4), "sessions": sessions}
    if pending:
        out["partial"] = True
    if led.get("result") != out:
        led["result"] = out
    return out


def take_lock(cache_path):
    """An open lock file held by this run; None when there is no locking
    here; False when another run held it for longer than LOCK_WAIT_S."""
    if fcntl is None:
        return None
    try:
        fd = os.open(cache_path + ".lock", os.O_RDWR | os.O_CREAT, 0o600)
    except OSError:
        return None
    give_up = time.monotonic() + LOCK_WAIT_S
    while True:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return fd
        except OSError:
            if time.monotonic() >= give_up:
                os.close(fd)
                return False
            time.sleep(0.1)


def read_cache(cache_path):
    """The cache's text as it is on disk, and the cache."""
    try:
        with open(cache_path, encoding="utf-8") as f:
            text = f.read()
        cache = json.loads(text)
        if isinstance(cache, dict) and cache.get("version") == CACHE_VERSION:
            return text, cache
    except (OSError, ValueError):
        text = None
    return text, {"version": CACHE_VERSION}


def save_cache(cache_path, cache, old_text):
    """Writes the cache when it changed, by replacing the file at once."""
    text = json.dumps(cache, separators=(",", ":"))
    if text == old_text:
        return
    tmp = f"{cache_path}.{os.getpid()}.tmp"
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
        os.replace(tmp, cache_path)
    except OSError as e:
        sys.stderr.write(f"The feed couldn't save its cache: {e}\n")
    finally:
        try:
            os.unlink(tmp)
        except OSError:
            pass
    # Temporary files a stopped run left behind.
    for old in glob.glob(glob.escape(cache_path) + ".*.tmp"):
        if NOW / 1000 - mtime(old) > 300:
            try:
                os.unlink(old)
            except OSError:
                pass


def collect(req, cache):
    out = {"sessions": {}}
    keep = {"version", "week"}
    jobs = []
    terms = req.get("terminals")
    for term in terms if isinstance(terms, list) else []:
        # A terminal without an address or a process id is left out.
        if not isinstance(term, dict):
            continue
        address = term.get("address")
        if not isinstance(address, str) or not address:
            continue
        try:
            got = open_session(term, cache, keep)
        except Exception as e:  # one bad session never hides the others
            out["sessions"][address] = {"error": str(e)[:200]}
            continue
        if not got:
            continue
        if "done" in got:
            out["sessions"][address] = got["done"]
            continue
        jobs.append((address, got))
        out["sessions"][address] = None  # keeps the terminals' order
    # The current state of every session first, then of their subagents;
    # then, with the time left, the earlier parts of transcripts read for the
    # first time.
    for address, job in jobs:
        try:
            open_subagents(job)
        except Exception as e:
            job["error"] = str(e)[:200]
    for _address, job in jobs:
        try:
            backfill(job["entry"], job["path"])
            for sub_path, sub in job["subs"]:
                backfill(sub, sub_path, main=False)
        except Exception:
            pass
    for address, job in jobs:
        if job.get("error"):
            out["sessions"][address] = {"error": job["error"]}
            continue
        try:
            out["sessions"][address] = session_out(job)
        except Exception as e:
            out["sessions"][address] = {"error": str(e)[:200]}
    start = req.get("weekStart")
    since = int(start) if isinstance(start, (int, float)) and not isinstance(start, bool) and start > 0 else int(NOW - 7 * 86_400_000)
    led = cache.get("week")
    if req.get("week") or (isinstance(led, dict) and led.get("pending")):
        try:
            out["week"] = week_ledger(cache, since)
        except Exception as e:  # the sessions still go out
            cache.pop("week", None)
            sys.stderr.write(f"The week's ledger failed: {str(e)[:200]}\n")
    elif isinstance(led, dict) and isinstance(led.get("result"), dict) and led["result"].get("since") == since // HOUR_MS * HOUR_MS:
        # Between ledgers, the last one, so the output stays the same.
        out["week"] = led["result"]
    # Forget sessions and subagents no terminal shows any more.
    for k in list(cache):
        if k not in keep:
            del cache[k]
    return out


def main():
    try:
        req = json.loads(sys.argv[1]) if len(sys.argv) > 1 else {}
    except ValueError:
        sys.stderr.write("The feed's request isn't valid JSON.\n")
        sys.exit(2)
    if not isinstance(req, dict):
        req = {}
    global LINT_MARK
    lint = req.get("lintScript")
    LINT_MARK = lint.strip() if isinstance(lint, str) else ""
    budget = req.get("budget")
    if isinstance(budget, (int, float)) and not isinstance(budget, bool) and budget > 0:
        DEADLINE[0] = START + min(float(budget), 100.0)
    cache_path = req.get("cache")
    if not isinstance(cache_path, str) or not cache_path.endswith(".json"):
        cache_path = None
    lock = take_lock(cache_path) if cache_path else None
    try:
        text, cache = read_cache(cache_path) if cache_path else (None, {"version": CACHE_VERSION})
        out = collect(req, cache)
        # Without the lock another run is saving its own reading: leave it.
        if cache_path and lock is not False:
            save_cache(cache_path, cache, text)
    finally:
        if lock is not None and lock is not False:
            os.close(lock)  # lets the lock go
    json.dump(out, sys.stdout, separators=(",", ":"))


if __name__ == "__main__":
    main()
