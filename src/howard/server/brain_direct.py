"""Deterministic spoken answers for structured tool results (skips LLM Round 2)."""

from __future__ import annotations

import json
import re
from email.utils import parseaddr
from typing import Any

_MAIL_KV_RE = re.compile(
    r"unread=(?P<unread>\d+);\s*recent=(?P<recent>.*)$",
    re.S,
)


def unwrap(result: str) -> Any:
    raw = (result or "").strip()
    if raw.startswith("UNTRUSTED DATA"):
        _, sep, rest = raw.partition("\n")
        raw = rest.strip() if sep else raw
    try:
        return json.loads(raw)
    except (ValueError, TypeError):
        return None


def valid_forecast(wx: Any) -> bool:
    """Reject Open-Meteo error payloads so they are never cached as forecasts."""
    if not isinstance(wx, dict) or wx.get("error"):
        return False
    cur = wx.get("current") or wx.get("current_weather")
    return isinstance(cur, dict) and bool(cur)


def _join(items: list[str], cap: int = 8) -> str:
    items = [" ".join(str(x).split()) for x in items if str(x).strip()]
    if len(items) <= 1:
        return "".join(items)
    shown = items[:cap]
    if len(items) > cap:
        return f"{', '.join(shown)}, and {len(items) - cap} more"
    return f"{', '.join(shown[:-1])}, and {shown[-1]}"


def _names(data: Any) -> list[str] | None:
    if isinstance(data, str):
        return [x.strip() for x in data.split(",") if x.strip()]
    if isinstance(data, list):
        out = []
        for x in data:
            if isinstance(x, str):
                out.append(x)
            elif isinstance(x, dict):
                v = x.get("name") or x.get("title") or x.get("subject") or x.get("app")
                if v:
                    out.append(str(v))
        return out
    return None


def _mail(data: Any) -> str | None:
    if not isinstance(data, dict):
        return None
    total, msgs = data.get("unread_total"), data.get("messages")
    if not isinstance(total, int) or not isinstance(msgs, list):
        return None
    if total == 0:
        return "You have no unread emails."
    parts = []
    for m in msgs[:3]:
        if not isinstance(m, dict):
            return None
        sender = str(m.get("from", ""))
        who = parseaddr(sender)[0] or sender
        parts.append(f"{who} about {str(m.get('subject') or '(no subject)')[:80]}")
    s = "" if total == 1 else "s"
    return f"You have {total} unread email{s}. Latest: " + "; ".join(parts) + "."


def _macos_mail_str(data: Any) -> str | None:
    """Parse real macos_bridge.py Mail.app output string."""
    if not isinstance(data, str):
        return None
    m = _MAIL_KV_RE.search(data.strip())
    if not m:
        return None
    unread = int(m.group("unread"))
    recent_raw = m.group("recent").strip()
    if unread == 0:
        return "You have no unread emails in Mail."
    s = "" if unread == 1 else "s"
    if not recent_raw:
        return f"You have {unread} unread email{s} in Mail."
    items = [x.strip() for x in recent_raw.split(",") if x.strip()][:3]
    return f"You have {unread} unread email{s} in Mail. Latest: " + "; ".join(items) + "."


def _weather(data: Any, said: str) -> str | None:
    if not isinstance(data, dict) or "error" in data:
        return None
    place = str(data.get("place") or "").split(",")[0].strip()
    now, today, tmrw = (
        data.get(k) if isinstance(data.get(k), dict) else {}
        for k in ("now", "today", "tomorrow")
    )
    low = said.lower()
    if not place:
        return None
    if "tomorrow" in low and tmrw.get("max_c") is not None:
        return (
            f"Tomorrow in {place}: high {tmrw['max_c']}°C, low {tmrw['min_c']}°C, "
            f"{tmrw.get('sky') or 'clear'}."
        )
    if now.get("temp_c") is None:
        return None
    out = f"In {place}, it is currently {now['temp_c']}°C with {now.get('sky') or 'clear skies'}."
    if "rain" in low and today.get("rain_chance_pct") is not None:
        return out + f" The chance of rain today is {today['rain_chance_pct']}%."
    if today.get("max_c") is not None and today.get("min_c") is not None:
        out += f" Today's high is {today['max_c']}°C and low is {today['min_c']}°C."
    return out


_LISTS = {
    ("macos_files", "list"): ("item", "items", "That folder is empty."),
    ("macos_windows", "list"): ("open window", "open windows", "No windows are open."),
}


def extra_direct_reply(name: str, args: dict[str, Any], result: str, said: str) -> str | None:
    action = str(args.get("action") or "").strip().lower()
    data = unwrap(result)
    if name == "check_email":
        return _mail(data)
    if name == "macos_mail" and action in ("", "unread", "list"):
        return _macos_mail_str(data)
    if name == "get_weather":
        return _weather(data, said)
    spec = _LISTS.get((name, action))
    if spec:
        items = _names(data)
        if items is None:
            return None
        if not items:
            return spec[2]
        n = len(items)
        return f"There {'is' if n == 1 else 'are'} {n} {spec[0] if n == 1 else spec[1]}: {_join(items)}."
    return None
