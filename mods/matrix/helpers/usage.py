#!/usr/bin/env python3
"""Usage limits for the Matrix mod, from your own agent CLIs.

Claude Code: runs `claude -p` briefly and sends it the `get_usage` control
request, so the CLI answers with your 5-hour, weekly and per-model limits.
No prompt is sent and no turn starts. `--safe-mode` keeps hooks, MCP servers
and customisations out of it. The account comes from ~/.claude.json.

Codex: asks `codex app-server` for account/rateLimits/read over JSON-RPC.

Neither reads a token or a credential file. Approach credit: the
herdr-usage-limits mod by Anton Nozikov and herdr-mod-ai-usage by
jmalicki (both MIT).

Usage: python3 -I usage.py [claude] [codex]
"""

import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import time

HOME = os.path.expanduser("~")
REQUEST_ID = "herdr-matrix"


def claude_account():
    cfg_dir = os.environ.get("CLAUDE_CONFIG_DIR")
    path = os.path.join(cfg_dir, ".claude.json") if cfg_dir else os.path.join(HOME, ".claude.json")
    try:
        with open(path) as f:
            d = json.load(f)
    except Exception:
        return None
    a = d.get("oauthAccount") or {}
    return {
        "email": a.get("emailAddress"),
        "name": a.get("displayName") or a.get("fullName"),
        "org": a.get("organizationName"),
        "role": a.get("organizationRole"),
        "plan": a.get("planDisplayName"),
        "tier": a.get("userRateLimitTier") or a.get("organizationRateLimitTier"),
        "billing": a.get("billingType"),
        "extraUsage": a.get("hasExtraUsageEnabled"),
        "configDir": cfg_dir or os.path.join(HOME, ".claude"),
    }


def other_accounts():
    """Other Claude Code config folders on this machine, for switching accounts."""
    found = []
    for name in sorted(os.listdir(HOME)):
        if not name.startswith(".claude-") and not name.startswith(".claude_"):
            continue
        cfg = os.path.join(HOME, name, ".claude.json")
        try:
            with open(cfg) as f:
                a = (json.load(f).get("oauthAccount") or {})
        except Exception:
            continue
        found.append({"configDir": os.path.join(HOME, name), "email": a.get("emailAddress"), "plan": a.get("planDisplayName")})
    return found


def last_line(path):
    """The last line a program wrote to a file, or ""."""
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            lines = [l.strip() for l in f.read()[-8192:].splitlines() if l.strip()]
    except OSError:
        return ""
    return lines[-1][:200] if lines else ""


def stop(p):
    """Ends a program started in its own session, and anything it started."""
    try:
        p.stdin.close()
    except Exception:
        pass
    try:
        p.wait(timeout=2)
    except subprocess.TimeoutExpired:
        pass
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(p.pid, sig)
        except (ProcessLookupError, PermissionError):
            break
        try:
            p.wait(timeout=2)
            break
        except subprocess.TimeoutExpired:
            continue
    try:
        p.wait(timeout=2)
    except subprocess.TimeoutExpired:
        pass


def ask(name, argv, lines, done, timeout=15):
    """Runs a CLI with lines on stdin until `done(message)` is true for a JSON
    line of its output. Returns (message, None), or (None, why it didn't
    answer)."""
    with tempfile.TemporaryDirectory() as tmp:
        out_path = os.path.join(tmp, "out")
        err_path = os.path.join(tmp, "err")
        with open(out_path, "w") as out, open(err_path, "w") as err:
            try:
                # Its own session, so a stop reaches everything it starts.
                p = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=out, stderr=err, text=True, start_new_session=True)
            except OSError as e:
                return None, f"{name} didn't start: {e.strerror or e}"
        try:
            try:
                for line in lines:
                    p.stdin.write(line + "\n")
                p.stdin.flush()
            except Exception:
                pass
            end = time.monotonic() + timeout
            hit = None
            rest = ""
            with open(out_path, encoding="utf-8", errors="replace") as reader:
                while True:
                    ended = p.poll() is not None
                    rest += reader.read()
                    *whole, rest = rest.split("\n")
                    if ended and rest:
                        whole.append(rest)  # its last line, without a line end
                    for line in whole:
                        try:
                            msg = json.loads(line)
                        except ValueError:
                            continue
                        if isinstance(msg, dict) and done(msg):
                            hit = msg
                            break
                    if hit or ended or time.monotonic() >= end:
                        break
                    time.sleep(0.15)
        finally:
            stop(p)
        if hit:
            return hit, None
        if not ended:
            return None, f"{name} didn't answer in {timeout} seconds."
        said = last_line(err_path)
        why = f"{name} stopped with exit code {p.returncode} before it answered."
        return None, f"{why} It said: {said}" if said else why


def claude_usage():
    cli = shutil.which(os.environ.get("HERDR_USAGE_CLAUDE_BIN", "claude"))
    if not cli:
        return {"installed": False}
    req = json.dumps({"type": "control_request", "request_id": REQUEST_ID, "request": {"subtype": "get_usage", "skip_behaviors": True}})

    def answer(msg):
        if msg.get("type") != "control_response":
            return False
        rid = (msg.get("response") or {}).get("request_id")
        return rid in (None, REQUEST_ID)

    msg, why = ask("Claude Code", [cli, "-p", "--safe-mode", "--no-session-persistence", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"],
                   [req], answer)
    if not msg:
        return {"installed": True, "error": why}
    outer = msg.get("response") or {}
    if outer.get("subtype") == "error":
        return {"installed": True, "error": f"Claude Code refused the usage request: {str(outer.get('error') or 'no reason given')[:200]}"}
    resp = outer.get("response")
    if not isinstance(resp, dict):
        return {"installed": True, "error": "Claude Code's usage answer couldn't be read."}
    rl = resp.get("rate_limits") or {}
    limits = []
    for item in rl.get("limits") or []:
        limits.append({
            "kind": item.get("kind"), "group": item.get("group"), "percent": item.get("percent"),
            "severity": item.get("severity"), "resetsAt": item.get("resets_at"), "scope": item.get("scope"),
            "active": item.get("is_active"),
        })
    # Older answers carry only the named windows.
    if not limits:
        for kind in ("five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet"):
            w = rl.get(kind)
            if isinstance(w, dict) and w.get("utilization") is not None:
                limits.append({"kind": kind, "percent": w.get("utilization"), "resetsAt": w.get("resets_at")})
    named = {}
    for kind in ("five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet", "seven_day_oauth_apps", "seven_day_cowork"):
        w = rl.get(kind)
        if isinstance(w, dict):
            named[kind] = {"percent": w.get("utilization"), "resetsAt": w.get("resets_at"),
                           "usedDollars": w.get("used_dollars"), "limitDollars": w.get("limit_dollars")}
    extra = rl.get("extra_usage") or {}
    return {
        "installed": True, "at": int(time.time() * 1000), "plan": resp.get("subscription_type"),
        "available": resp.get("rate_limits_available"), "limits": limits, "named": named,
        "extra": {"enabled": extra.get("is_enabled"), "used": extra.get("used_credits"), "limit": extra.get("monthly_limit"),
                  "currency": extra.get("currency"), "utilization": extra.get("utilization")},
        "account": claude_account(), "others": other_accounts(),
    }


def revoked_codex(cli):
    """True when macOS would block this Codex CLI as malware.

    OpenAI revoked its macOS signing certificate in April 2026 (the Axios
    supply-chain incident), and macOS blocks Codex CLI builds older than
    0.119.0 with a "Malware Blocked" alert. Launching one only raises that
    alert and leaves a stuck process, so check the signature first without
    running it.
    """
    if sys.platform != "darwin":
        return False
    real = os.path.realpath(cli)
    targets = [real]
    if real.endswith(".js"):
        # The npm package's launcher: the real program sits in vendor/.
        import glob
        root = os.path.dirname(os.path.dirname(real))
        targets = glob.glob(os.path.join(root, "node_modules", "@openai", "codex-darwin-*", "vendor", "*", "codex", "codex"))
    for path in targets:
        try:
            r = subprocess.run(["spctl", "--assess", "--type", "execute", "-vv", path], capture_output=True, text=True, timeout=10)
        except Exception:
            continue
        if "REVOKED" in (r.stdout + r.stderr).upper():
            return True
    return False


def codex_usage():
    cli = shutil.which(os.environ.get("HERDR_USAGE_CODEX_BIN", "codex"))
    if not cli:
        return {"installed": False}
    if revoked_codex(cli):
        return {"installed": True, "revoked": True,
                "error": "macOS blocks this Codex CLI because OpenAI revoked its signing certificate. Update Codex to 0.119.0 or later."}
    lines = [
        json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"clientInfo": {"name": "herdr-matrix", "version": "1.0"}}}),
        json.dumps({"jsonrpc": "2.0", "method": "initialized"}),
        json.dumps({"jsonrpc": "2.0", "id": 2, "method": "account/rateLimits/read", "params": {}}),
    ]
    # The answer to request 2: a JSON-RPC message whose id is 2.
    msg, why = ask("Codex", [cli, "app-server"], lines, lambda m: m.get("id") == 2 and ("result" in m or "error" in m))
    if not msg:
        return {"installed": True, "error": why}
    if msg.get("error"):
        return {"installed": True, "error": str((msg.get("error") or {}).get("message") or "Codex refused the request.")[:200]}
    res = msg.get("result") or {}
    snap = res.get("rateLimits") or res
    limits = []
    for key, kind in (("primary", "five_hour"), ("secondary", "seven_day")):
        w = snap.get(key)
        if isinstance(w, dict):
            resets = w.get("resetsAt") or w.get("resets_at")
            if isinstance(resets, (int, float)):
                resets = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(resets if resets < 1e12 else resets / 1000))
            limits.append({"kind": kind, "percent": w.get("usedPercent") or w.get("used_percent"), "resetsAt": resets,
                           "windowMinutes": w.get("windowDurationMins") or w.get("window_minutes")})
    return {"installed": True, "at": int(time.time() * 1000), "plan": snap.get("planType") or res.get("planType"), "limits": limits}


def main():
    want = sys.argv[1:] or ["claude", "codex"]
    out = {}
    if "claude" in want:
        out["claude"] = claude_usage()
    if "codex" in want:
        out["codex"] = codex_usage()
    json.dump(out, sys.stdout, separators=(",", ":"))


if __name__ == "__main__":
    main()
