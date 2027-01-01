"""Fail-closed confirmation policy for tool calls.

Three levels:
- ``READ``: no side effect; runs immediately.
- ``ACT``: reversible, low blast radius; runs immediately.
- ``CONFIRM``: irreversible, destructive, or unknown tool/action; staged until
  the user explicitly confirms (voice-ID guarded when spoken).

Action names match the real ``macos_bridge.py`` contract exactly.
"""

from __future__ import annotations

import json
import os
import time
from collections.abc import Callable, Iterable
from typing import Any

READ, ACT, CONFIRM = "read", "act", "confirm"

_READ = {
    "check_email",
    "get_weather",
    "app_usage",
    "web_search",
    "project_search",
    "system_status",
    "list_reminders",
    "recall",
    "calendar_events",
    "morning_brief",
    "read_screen",
    "read_clipboard",
    "find_files",
    "startup_apps",
    "desktop_elements",
    "desktop_point",
    "browser_read",
    "bugbounty_findings",
    "macos_permissions",
}
_ACT = {
    "draft_email",
    "open_app",
    "open_website",
    "media_control",
    "set_brightness",
    "lock_pc",
    "open_file",
    "desktop_click",
    "desktop_type",
    "desktop_keys",
    "browser_open",
    "browser_click",
    "browser_type",
    "browser_key",
    "browser_devtools",
    "remember",
    "forget",
    "set_reminder",
    "cancel_reminder",
    "add_calendar_event",
    "sentinel_mode",
    "bugbounty_scope",
    "bugbounty_recon",
    "bugbounty_report",
}
_STRICT_ONLY = {"desktop_type", "desktop_keys", "browser_type", "browser_key"}
_ALWAYS_CONFIRM = {
    "macos_shell",
    "move_file",
    "close_app",
    "power",
    "clean_temp_files",
    "set_startup_app",
}
# Verified against src/howard/server/macos_bridge.py
_ACTION_ALLOW: dict[str, set[str]] = {
    "macos_files": {"list", "read"},
    "macos_windows": {"list", "focus"},
    "macos_mail": {"list", "unread", "draft"},
    "macos_calendar": {"list", "create"},
    "macos_reminders": {"list", "create", "complete"},
    "macos_notes": {"list", "search", "create"},
    "macos_system": {
        "get_status",
        "get_volume",
        "set_volume",
        "get_brightness",
        "set_brightness",
        "set_dark_mode",
        "set_wifi",
        "set_focus_mode",
    },
}
_DEFAULT_ACTION = {
    "macos_files": "list",
    "macos_windows": "list",
    "macos_mail": "unread",
    "macos_reminders": "list",
    "macos_notes": "list",
    "macos_calendar": "list",
    "macos_system": "get_status",
}
_SELF_DEV_CONFIRM = {"apply", "go"}


def known_tools() -> set[str]:
    return _READ | _ACT | _ALWAYS_CONFIRM | set(_ACTION_ALLOW) | {"self_dev"}


def unclassified(names: Iterable[str]) -> list[str]:
    known = known_tools()
    return sorted(n for n in names if n not in known)


def classify(name: str, args: dict[str, Any] | None = None) -> str:
    args = args or {}
    action = str(args.get("action") or _DEFAULT_ACTION.get(name, "")).strip().lower()
    if name in _ALWAYS_CONFIRM:
        return CONFIRM
    if name == "self_dev":
        return CONFIRM if action in _SELF_DEV_CONFIRM else ACT
    if name in _ACTION_ALLOW:
        return ACT if action in _ACTION_ALLOW[name] else CONFIRM
    if name in _STRICT_ONLY and os.environ.get("HOWARD_STRICT_CONFIRM") == "1":
        return CONFIRM
    if name in _READ:
        return READ
    if name in _ACT:
        return ACT
    return CONFIRM


def confirm_text(
    name: str, args: dict[str, Any], redactor: Callable[[str], str] = str
) -> str:
    bits = ", ".join(f"{k}={str(v)[:80]}" for k, v in list(args.items())[:4])
    what = redactor(f"{name} ({bits})" if bits else name)[:200]
    return f"I'm about to run {what}. Say yes to do it, or cancel."


def stage(
    mod_name: str,
    name: str,
    args: dict[str, Any],
    said: str,
    redactor: Callable[[str], str] = str,
    now: Callable[[], float] = time.time,
) -> dict[str, Any]:
    return {
        "ts": now(),
        "kind": "pc",
        "tool": name,
        "mod": mod_name,
        "say": confirm_text(name, args, redactor),
        "action": "__run__",
        "args": {"name": name, "args": args, "said": said},
    }


def run_approved(mod: Any, payload: dict[str, Any]) -> str:
    """Execute a staged call after confirmation without prompting twice."""
    res = mod.run(payload["name"], payload["args"], payload.get("said", ""))
    if isinstance(res, dict) and "confirm" in res:
        return str(mod.execute(res["action"], res["args"]))
    if isinstance(res, dict) and "final" in res:
        return str(res["final"])
    return res if isinstance(res, str) else json.dumps(res, default=str)
