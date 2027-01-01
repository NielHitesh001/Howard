"""Select the small subset of tools shown to a local Ollama model."""

from __future__ import annotations

import re
from collections.abc import Sequence
from typing import Any

PC_FALLBACK = (
    "desktop_elements",
    "desktop_click",
    "desktop_type",
    "desktop_keys",
    "open_app",
    "open_website",
)


def _named(name: str, text: str) -> bool:
    return re.search(rf"(?<![a-z0-9_]){re.escape(name)}(?![a-z0-9_])", text) is not None


def select_local_tools(
    messages: list[dict[str, Any]],
    tools: list[dict[str, Any]] | None,
    groups: Sequence[tuple[re.Pattern[str], tuple[str, ...]]],
    pc_task: re.Pattern[str],
    *,
    max_tools: int = 6,
    project_marker: str = "UNTRUSTED DATA from local project index",
) -> list[dict[str, Any]] | None:
    """Return None for plain chat, or up to ``max_tools`` best-matching tools."""
    if not tools:
        return None
    last_i = max(
        (i for i, m in enumerate(messages) if m.get("role") == "user"),
        default=-1,
    )
    last = str(messages[last_i].get("content") or "") if last_i >= 0 else ""
    if not last.strip():
        return None
    by_name = {t["function"]["name"]: t for t in tools}
    score: dict[str, int] = {}

    def add(name: str, w: int) -> None:
        if name in by_name:
            score[name] = score.get(name, 0) + w

    low = last.lower()
    for n in by_name:
        if _named(n, low):
            add(n, 3)
    for pat, names in groups:
        hits = len(pat.findall(last))
        if hits:
            for n in names:
                add(n, hits)

    def called(msgs: list[dict[str, Any]]) -> list[str]:
        return [
            (tc.get("function") or {}).get("name", "")
            for m in msgs
            for tc in (m.get("tool_calls") or [])
        ]

    for n in called(messages[last_i + 1 :]):
        add(n, 2)
    if not score and len(last.split()) <= 6:
        for n in called(messages[max(0, last_i - 6) : last_i]):
            add(n, 1)
    if not score and pc_task.search(last):
        for n in PC_FALLBACK:
            add(n, 1)
    if any(
        project_marker in str(m.get("content") or "")
        for m in messages
        if m.get("role") == "system"
    ):
        score.pop("project_search", None)
        score.pop("web_search", None)
    if not score:
        return None
    order = list(by_name)
    keep = set(sorted(score, key=lambda n: (-score[n], order.index(n)))[:max_tools])
    return [by_name[n] for n in order if n in keep]
