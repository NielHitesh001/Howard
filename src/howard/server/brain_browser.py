"""Resolve the target macOS browser for navigation and prefetch commands."""

from __future__ import annotations

import os
import re
import subprocess
import sys
from collections.abc import Callable

BROWSERS = {
    "safari": "Safari",
    "chrome": "Chrome",
    "google chrome": "Chrome",
    "edge": "Edge",
    "microsoft edge": "Edge",
    "msedge": "Edge",
    "firefox": "Firefox",
    "brave": "Brave",
    "brave browser": "Brave",
    "arc": "Arc",
}
_MENTION = re.compile(r"\b(safari|chrome|edge|firefox|brave|arc)\b", re.I)
_last = {"name": ""}


def _canon(raw: str) -> str:
    key = re.sub(r"\.exe$", "", raw.strip().lower())
    return BROWSERS.get(key, "")


def frontmost_app() -> str:
    """Return the frontmost macOS app name, or '' if unavailable."""
    if sys.platform != "darwin":
        return ""
    try:
        out = subprocess.run(
            [
                "/usr/bin/osascript",
                "-e",
                'tell application "System Events" to get name '
                "of first application process whose frontmost is true",
            ],
            capture_output=True,
            text=True,
            timeout=1.5,
            check=False,
        )
        return out.stdout.strip()
    except Exception:
        return ""


def default_browser() -> str:
    return "Safari" if sys.platform == "darwin" else "Chrome"


def resolve_browser(
    text: str = "",
    frontmost: Callable[[], str] = frontmost_app,
) -> str:
    """Priority: ``HOWARD_BROWSER`` > sentence mention > frontmost > last used > default."""
    pinned = _canon(os.environ.get("HOWARD_BROWSER", ""))
    if pinned:
        return pinned
    if m := _MENTION.search(text or ""):
        _last["name"] = _canon(m.group(1))
        return _last["name"]
    if front := _canon(frontmost()):
        _last["name"] = front
        return front
    return _last["name"] or default_browser()
