#!/usr/bin/env python3
"""Background work under each agent, so an "idle" agent that still runs
something reads as busy.

    python3 -I background.py '[{"address": "t3", "pid": 4321}, ...]'
    python3 -I background.py '{"terminals": [...], "minAge": 3}'

`pid` is the terminal's foreground process (the agent). The helper runs `ps`
once, walks each agent's descendants and reports, per address:

    { "t3": { "processes": [ { pid, command, elapsed, kind, ports, children } ],
              "ports":     [ { port, host, pid, command, elapsed, job } ] } }

`elapsed` is in seconds. `kind` is "shell" for a shell the agent's Bash tool
started (the command is the one it runs) and "process" for anything else.
Commands are cut to about 300 characters, and anything in them that looks
like a secret shows as ***: the value after a flag such as --token,
--password or --api-key, a KEY=value pair whose key has TOKEN, SECRET, PASS
or KEY in it, the password in a URL such as postgres://user:password@host, a
header such as Authorization or X-Api-Key, the password flags of mysql, curl,
redis-cli and sshpass, a bearer token, and keys with a well-known shape.

When `ps` or `lsof` isn't installed, each address also has
"missing": ["ps"] or ["lsof"], and the lists it would fill are empty. It runs
on macOS and Linux.

Left out: the agent's own tooling, which is always there and is not work the
person asked for. On this Mac that is the MCP servers Claude Code starts
(`npm exec @playwright/mcp`, `node .../ms-365-mcp-server` and their children,
Chrome included), `caffeinate` (Claude Code keeps the Mac awake while it
works), language servers, and zombies. Anything younger than `minAge`
seconds (default 3) is left out too: hooks and the status line come and go
in under a second.
"""

import json
import re
import subprocess
import sys

CUT = 300
RAW = 16384  # the most of a command line kept, before it is shown
HIDDEN = "***"

# Claude Code's Bash tool wraps every command in a shell like this one.
SHELL_WRAPPER = re.compile(r"shell-snapshots/snapshot-|/claude-[0-9a-f]+-cwd\b")
EVAL = re.compile(r"""eval '((?:[^']|'"'"'|'\\'')*)(?:'(?: <| &&|$)|$)""")
EXPORTS = re.compile(r"^(?:\s*export\s+[A-Za-z_][A-Za-z0-9_]*=\S*\s*&&\s*)+")

# The agent's own tooling, matched on the agent's direct children only. A shell
# the agent started is never tooling, whatever it runs.
TOOLING = re.compile(
    r"mcp"                                    # MCP servers: @playwright/mcp, ms-365-mcp-server, --mcp
    r"|language-?server|langserver|--stdio\b"  # language servers
    r"|(^|/)(gopls|rust-analyzer|sourcekit-lsp|clangd)(\s|$)"
    r"|(^|/)caffeinate(\s|$)",
    re.IGNORECASE,
)


def seconds(etime):
    """ps's [[dd-]hh:]mm:ss as seconds."""
    days = 0
    if "-" in etime:
        d, etime = etime.split("-", 1)
        days = int(d)
    parts = [int(p) for p in etime.split(":")]
    while len(parts) < 3:
        parts.insert(0, 0)
    h, m, s = parts[-3:]
    return days * 86400 + h * 3600 + m * 60 + s


# Secrets in a command line. Each pattern keeps what comes before the secret
# (group 1) and hides the secret itself, so the command stays readable.
# A value in quotes, as the Bash tool's shell keeps it, or a bare word, as ps
# shows it once the shell has taken the quotes away.
VALUE = r"(\"[^\"]*\"|'[^']*'|[^\s'\"]+)"
# The rest of one command: it stops at the next command in a shell line.
SAME_COMMAND = r"[^;&|\n]*?"

# The value after a flag that names a secret, such as --token x or --pass=x.
SECRET_FLAG = re.compile(
    r"((?<![\w-])--?(?:token|password|passwd|pass|pwd|api[-_]?key|secret(?:[-_]?key)?|access[-_]?key"
    r"|access[-_]token|auth(?:[-_]token)?|credentials?|otp)(?:=|\s+))" + VALUE, re.IGNORECASE)
# A KEY=value pair whose key names a secret, such as PGPASSWORD=x or DB_PASS=x.
SECRET_PAIR = re.compile(
    r"((?<![\w.-])(?:[A-Za-z_][\w.]*?)?(?:token|secret|password|passwd|pass|pwd|credentials?|key)[\w.]*=)"
    r"(\"[^\"]*\"|'[^']*'|[^\s&;'\"]+)", re.IGNORECASE)
# The password in a URL's user part: scheme://user:password@host.
SECRET_URL = re.compile(r"(\b[A-Za-z][A-Za-z0-9+.-]*://[^\s/:@'\"]*:)([^\s/@'\"]+)(?=@)")
# A header whose name points to a secret, after -H or --header. In quotes the
# whole value goes; bare, the word after the name (and after a scheme such as
# Bearer) goes.
HEADER_NAME = r"[\w-]*(?:key|token|auth|cookie|secret|session)[\w-]*"
SECRET_HEADER_QUOTED = re.compile(
    r"((?<![\w-])(?:-H|--header)(?:=|\s*)([\"'])\s*" + HEADER_NAME + r"\s*:\s*"
    r"(?:(?:bearer|basic|token|digest)\s+)?)([^\"']+)(?=\2)", re.IGNORECASE)
SECRET_HEADER_BARE = re.compile(
    r"((?<![\w-])(?:-H|--header)(?:=|\s*)" + HEADER_NAME + r"\s*:\s*"
    r"(?:(?:bearer|basic|token|digest)\s+)?)([^\s'\"]+)", re.IGNORECASE)
# An Authorization header anywhere, with or without its scheme.
SECRET_AUTHORIZATION = re.compile(
    r"(\bauthorization\s*:\s*(?:(?:bearer|basic|token|digest)\s+)?)([^\s'\"]+)", re.IGNORECASE)
# A bearer, basic or token credential outside a header. Only a value with a
# digit in it counts, so "run basic configuration" stays as it is.
SECRET_BEARER = re.compile(
    r"(\b(?:bearer|basic|token)\s+)((?=[A-Za-z._~+/=-]*\d)[A-Za-z0-9._~+/=-]{12,})", re.IGNORECASE)
# Programs whose short flag takes a password. mysql's -p takes it only when it
# is joined to the flag: a bare -p with a space after it asks for one instead.
SECRET_MYSQL = re.compile(
    r"(\b(?:mysql|mysqldump|mysqladmin|mysqlimport|mysqlcheck|mysqlshow|mariadb[\w-]*)\b"
    + SAME_COMMAND + r"\s-p)(\"[^\"]*\"|'[^']*'|[^\s'\"]+)")
SECRET_CURL_USER = re.compile(
    r"(\b(?:curl|wget)\b" + SAME_COMMAND + r"\s(?:-u|--user|--http-user)(?:=|\s*)[\"']?[^\s:'\"]+:)([^\s'\"]+)")
SECRET_REDIS = re.compile(r"(\bredis-cli\b" + SAME_COMMAND + r"\s-a\s+)" + VALUE)
SECRET_SSHPASS = re.compile(r"(\bsshpass\b" + SAME_COMMAND + r"\s-p\s*)" + VALUE)
# Keys with a well-known shape: OpenAI and Anthropic, GitHub, Slack, AWS,
# Google, a JSON web token, npm, and Stripe.
SECRET_SHAPE = re.compile(
    r"\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}"
    r"|xox[abposr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}"
    r"|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*"
    r"|npm_[A-Za-z0-9]{36}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,})")

KEEP_PREFIX = (
    SECRET_FLAG, SECRET_PAIR, SECRET_URL, SECRET_HEADER_BARE, SECRET_AUTHORIZATION,
    SECRET_BEARER, SECRET_MYSQL, SECRET_CURL_USER, SECRET_REDIS, SECRET_SSHPASS,
)


def redact(text):
    # A quoted header goes first: it hides the whole value, spaces and all.
    text = SECRET_HEADER_QUOTED.sub(lambda m: m.group(1) + HIDDEN, text)
    for pattern in KEEP_PREFIX:
        text = pattern.sub(lambda m: m.group(1) + HIDDEN, text)
    return SECRET_SHAPE.sub(HIDDEN, text)


def cut(text, n=CUT):
    text = re.sub(r"\s+", " ", redact(text)).strip()
    return text if len(text) <= n else text[: n - 1] + "…"


def inner(command):
    """The command a Bash-tool shell runs, without its PATH exports."""
    m = EVAL.search(command)
    if not m:
        return command
    body = m.group(1).replace("'\"'\"'", "'").replace("'\\''", "'")
    return EXPORTS.sub("", body).strip() or body


def read_ps(missing):
    """Every process: {pid: {ppid, age, command}}, and {ppid: [pids]}."""
    procs = {}
    kids = {}
    try:
        # -A and -ww mean the same on macOS and on Linux (procps).
        out = subprocess.run(
            ["ps", "-Aww", "-o", "pid=,ppid=,etime=,command="],
            capture_output=True, text=True, errors="replace", timeout=5,
        ).stdout
    except FileNotFoundError:
        missing.append("ps")
        return procs, kids
    except (OSError, subprocess.SubprocessError):
        return procs, kids
    for line in out.splitlines():
        parts = line.split(None, 3)
        if len(parts) < 3:
            continue
        try:
            pid, ppid = int(parts[0]), int(parts[1])
            age = seconds(parts[2])
        except ValueError:
            continue
        command = parts[3][:RAW] if len(parts) > 3 else ""
        procs[pid] = {"ppid": ppid, "age": age, "command": command}
        kids.setdefault(ppid, []).append(pid)
    return procs, kids


def dead(proc):
    c = proc["command"].strip()
    return c == "<defunct>" or c.startswith("(") and c.endswith(")")


def subtree(pid, procs, kids):
    """pid and every live descendant."""
    out = []
    stack = [pid]
    while stack:
        p = stack.pop()
        if p not in procs or dead(procs[p]):
            continue
        out.append(p)
        stack.extend(kids.get(p, []))
    return out


def listening(pids, missing):
    """{pid: [(host, port)]} for TCP sockets these processes listen on."""
    if not pids:
        return {}
    try:
        r = subprocess.run(
            ["lsof", "-nP", "-iTCP", "-sTCP:LISTEN", "-a", "-p", ",".join(str(p) for p in pids), "-Fpn"],
            capture_output=True, text=True, errors="replace", timeout=5,
        )
    except FileNotFoundError:
        missing.append("lsof")
        return {}
    except (OSError, subprocess.SubprocessError):
        return {}
    found = {}
    pid = None
    for line in r.stdout.splitlines():
        if line.startswith("p"):
            pid = int(line[1:]) if line[1:].isdigit() else None
        elif line.startswith("n") and pid is not None:
            name = line[1:]
            host, _, port = name.rpartition(":")
            if port.isdigit():
                found.setdefault(pid, []).append((host.strip("[]") or "*", int(port)))
    return found


def main():
    try:
        raw = json.loads(sys.argv[1]) if len(sys.argv) > 1 else []
    except ValueError:
        sys.stderr.write("The background check's request isn't valid JSON.\n")
        sys.exit(2)
    if isinstance(raw, dict):
        agents = raw.get("terminals", [])
        min_age = raw.get("minAge", 3)
    else:
        agents = raw
        min_age = 3
    if not isinstance(agents, list):
        agents = []
    if not isinstance(min_age, (int, float)) or isinstance(min_age, bool):
        min_age = 3

    missing = []
    procs, kids = read_ps(missing)
    report = {}
    jobs_of = {}
    for agent in agents:
        # A terminal without an address or a process id is left out.
        if not isinstance(agent, dict):
            continue
        address = agent.get("address")
        root = agent.get("pid")
        if not isinstance(address, str) or not address or not isinstance(root, int) or isinstance(root, bool):
            continue
        jobs = []
        for child in kids.get(root, []):
            proc = procs[child]
            if dead(proc):
                continue
            shell = bool(SHELL_WRAPPER.search(proc["command"]))
            if not shell and TOOLING.search(proc["command"]):
                continue
            if proc["age"] < min_age:
                continue
            tree = subtree(child, procs, kids)
            jobs.append({
                "pid": child,
                "command": cut(inner(proc["command"]) if shell else proc["command"]),
                "elapsed": proc["age"],
                "kind": "shell" if shell else "process",
                "children": len(tree) - 1,
                "ports": [],
                "_tree": tree,
            })
        jobs.sort(key=lambda j: -j["elapsed"])
        jobs_of[address] = jobs
        report[address] = {"processes": jobs, "ports": []}

    every = sorted({p for jobs in jobs_of.values() for j in jobs for p in j["_tree"]})
    sockets = listening(every, missing)

    for address, jobs in jobs_of.items():
        ports = report[address]["ports"]
        for job in jobs:
            seen = {}
            for p in job["_tree"]:
                for host, port in sockets.get(p, []):
                    key = (p, port)
                    if key in seen:
                        if host not in seen[key]["host"].split(", "):
                            seen[key]["host"] += f", {host}"
                        continue
                    entry = {
                        "port": port, "host": host, "pid": p,
                        "command": cut(procs[p]["command"]), "elapsed": procs[p]["age"], "job": job["pid"],
                    }
                    seen[key] = entry
                    ports.append(entry)
            job["ports"] = sorted({port for (_p, port) in seen})
            del job["_tree"]
        ports.sort(key=lambda e: e["port"])
        if missing:
            report[address]["missing"] = list(missing)

    json.dump(report, sys.stdout, separators=(",", ":"))


if __name__ == "__main__":
    main()
