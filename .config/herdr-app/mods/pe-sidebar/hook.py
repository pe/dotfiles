#!/usr/bin/env python3
"""Claude Code Stop hook: the one thing the pe-usage-tap mod can't see. At the end of a turn
Claude Code lists the background tasks (commands, monitors, subagents) that are still running;
this writes their ids to the terminal's `pe_running` label, which the pe-sidebar uses to drop
what has ended by itself from the `pe_work` rows the mod keeps. Prints nothing.

Set in ~/.claude/settings.json as "hooks": {"Stop": [{"hooks": [{"type": "command",
"async": true, "command": "python3 -I ~/.config/herdr-app/mods/pe-sidebar/hook.py"}]}]}.
Python 3, standard library only."""

import json, os, re, shutil, subprocess, sys, time


def main():
    try:
        s = json.load(sys.stdin)
    except Exception:
        return
    term = os.environ.get("HC_TERMINAL_ID", "")
    tasks = s.get("background_tasks") if isinstance(s, dict) else None
    if not re.fullmatch(r"[A-Za-z0-9_.-]+", term) or not isinstance(tasks, list):
        return
    ids = [t["id"] for t in tasks if isinstance(t, dict) and t.get("status") == "running" and isinstance(t.get("id"), str)]
    value = json.dumps({"session": s.get("session_id"), "at": int(time.time()), "ids": ids}, separators=(",", ":"))
    exe = shutil.which("hc") or os.path.join(os.path.expanduser("~"), ".local", "bin", "hc")
    try:
        subprocess.run([exe, "label", term, f"pe_running={value}"], capture_output=True, text=True, timeout=5)
    except Exception:
        pass


if __name__ == "__main__":
    main()
