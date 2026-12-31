"""Privacy-safe counters, latency percentiles, and recent events for the brain."""

from __future__ import annotations

import json
import logging
import threading
import time
from collections import Counter, deque
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

logger = logging.getLogger("ultron.metrics")
_DROP = {"text", "said", "prompt", "body", "query", "subject", "to", "args"}


def _safe(fields: dict[str, Any]) -> dict[str, Any]:
    return {
        k: (v[:60] if isinstance(v, str) else v)
        for k, v in fields.items()
        if k not in _DROP
    }


def _pct(values: list[float], p: float) -> float:
    s = sorted(values)
    return s[max(0, min(len(s) - 1, int(round(p / 100 * len(s) + 0.5)) - 1))]


def classify_prefetch(text: str | None) -> str:
    if not text:
        return "miss"
    if "page open in the user's" in text:
        return "page"
    if text.startswith("UNTRUSTED DATA from local project index"):
        return "project"
    if text.startswith("UNTRUSTED DATA from weather service"):
        return "weather"
    if text.startswith("UNTRUSTED DATA from web search"):
        return "search"
    if "Tool failed" in text[:200]:
        return "error"
    return "other"


def route_kind(why: str) -> str:
    for needle, label in (
        ("user selected", "user_local"),
        ("refused a moment ago", "omniroute_down_cached"),
        ("isn't pulled", "local_missing"),
        ("didn't answer", "local_failed"),
        ("cloud failed", "cloud_failed"),
        ("failed (", "brain_model_failed"),
    ):
        if needle in why:
            return label
    return "none" if not why else "other"


class Metrics:
    def __init__(self, ring: int = 200) -> None:
        self._lock = threading.Lock()
        self._counts: Counter[str] = Counter()
        self._lat: dict[str, deque[float]] = {}
        self._events: deque[dict[str, Any]] = deque(maxlen=ring)

    def count(self, name: str, n: int = 1) -> None:
        with self._lock:
            self._counts[name] += n

    def timing(self, name: str, ms: float) -> None:
        with self._lock:
            self._lat.setdefault(name, deque(maxlen=200)).append(float(ms))

    def event(self, kind: str, **fields: Any) -> None:
        rec = {"ts": round(time.time(), 3), "kind": kind, **_safe(fields)}
        with self._lock:
            self._counts[f"event.{kind}"] += 1
            self._events.append(rec)
        logger.info("ultron-metric %s", json.dumps(rec, default=str))

    @contextmanager
    def timer(self, name: str) -> Iterator[None]:
        t = time.perf_counter()
        try:
            yield
        finally:
            self.timing(name, (time.perf_counter() - t) * 1000)

    def snapshot(self, events: int = 50) -> dict[str, Any]:
        with self._lock:
            lat = {
                k: {
                    "n": len(v),
                    "p50": round(_pct(list(v), 50), 1),
                    "p95": round(_pct(list(v), 95), 1),
                    "max": round(max(v), 1),
                }
                for k, v in self._lat.items()
                if v
            }
            return {
                "counters": dict(self._counts),
                "latency_ms": lat,
                "recent": list(self._events)[-events:],
            }


METRICS = Metrics()
