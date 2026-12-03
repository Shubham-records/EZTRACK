"""Make agents query the graphify graph before searching the codebase.

pre:  PreToolUse on Grep|Glob|Bash. Denies a search until a graphify
      query/explain/path/section has run in this session.
edit: PostToolUse on Edit|Write. Reminds to run `graphify update .`.
"""
import json
import os
import re
import sys
import tempfile

GRAPH = os.path.join(os.path.dirname(__file__), "..", "..", "graphify-out", "graph.json")
LOOKUP = re.compile(r"\bgraphify\s+(query|explain|path|section)\b")
SEARCH = re.compile(r"(^|[|;&(\n]\s*)(grep|rg|find|ag|ack|Select-String)\b")


def marker(session_id):
    safe = re.sub(r"[^A-Za-z0-9_-]", "", session_id or "unknown")
    return os.path.join(tempfile.gettempdir(), f"graphify_gate_{safe}")


def main():
    mode = sys.argv[1] if len(sys.argv) > 1 else ""
    data = json.load(sys.stdin)
    tool = data.get("tool_name", "")
    tin = data.get("tool_input") or {}
    cmd = tin.get("command", "") if tool in ("Bash", "PowerShell") else ""
    mark = marker(data.get("session_id"))

    if mode == "edit":
        path = tin.get("file_path", "")
        if re.search(r"\.(py|js|jsx|ts|tsx)$", path):
            print(json.dumps({"hookSpecificOutput": {
                "hookEventName": "PostToolUse",
                "additionalContext": "Code changed: run `graphify update .` before finishing this task."}}))
        return

    # mode == "pre"
    if not os.path.exists(GRAPH) or os.path.exists(mark):
        return
    if tool in ("Bash", "PowerShell"):
        if LOOKUP.search(cmd):
            open(mark, "w").close()  # the lookup itself unlocks searching
            return
        if not SEARCH.search(cmd):
            return
    print(json.dumps({"hookSpecificOutput": {
        "hookEventName": "PreToolUse",
        "permissionDecision": "deny",
        "permissionDecisionReason": (
            "Blocked by project rule: run `graphify query \"<question>\"` "
            "(or `graphify explain`/`path`/`section`) before your first search. "
            "After that, grep/Glob are allowed for lines the graph located.")}}))


if __name__ == "__main__":
    main()
