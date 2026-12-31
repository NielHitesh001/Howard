"""Pending-confirmation store for Howard (Open Ultron)'s brain.

Drop-in replacement for the plain ``_DRAFTS = {}`` dict (same ``[]``, ``get``,
``pop``, ``in``, ``values`` API). Adds TTL expiry, thread-safety via ``RLock``,
atomic ``pop``, and opt-in ``0600`` disk persistence so a hot reload inside the
TTL doesn't lose a question waiting for confirmation.
"""

from __future__ import annotations

import json
import logging
import os
import tempfile
import threading
import time
from collections.abc import Callable, Iterator, MutableMapping
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)


class DraftStore(MutableMapping):
    def __init__(
        self,
        ttl: float = 120.0,
        path: Path | None = None,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self._ttl, self._path, self._clock = ttl, path, clock
        self._data: dict[str, dict[str, Any]] = {}
        self._lock = threading.RLock()
        self.restored = 0
        if path is not None:
            self._load()

    def _expired(self, d: dict[str, Any]) -> bool:
        return self._clock() - float(d.get("ts", 0)) > self._ttl

    def _purge(self) -> bool:
        dead = [k for k, d in self._data.items() if self._expired(d)]
        for k in dead:
            del self._data[k]
        return bool(dead)

    def _flush(self) -> None:
        if self._path is None:
            return
        try:
            self._path.parent.mkdir(parents=True, exist_ok=True)
            fd, tmp = tempfile.mkstemp(dir=self._path.parent, prefix=".drafts-")
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(self._data, f)
            os.chmod(tmp, 0o600)
            os.replace(tmp, self._path)
        except (OSError, TypeError, ValueError):
            logger.warning("Draft persistence failed; keeping drafts in memory only")

    def _load(self) -> None:
        try:
            raw = json.loads(self._path.read_text(encoding="utf-8"))  # type: ignore[union-attr]
        except (OSError, ValueError):
            return
        if not isinstance(raw, dict):
            return
        for k, d in raw.items():
            if isinstance(k, str) and isinstance(d, dict) and not self._expired(d):
                self._data[k] = d
        self.restored = len(self._data)

    def __getitem__(self, key: str) -> dict[str, Any]:
        with self._lock:
            if self._purge():
                self._flush()
            return self._data[key]

    def __setitem__(self, key: str, value: dict[str, Any]) -> None:
        with self._lock:
            value.setdefault("ts", self._clock())
            self._purge()
            self._data[key] = value
            self._flush()

    def __delitem__(self, key: str) -> None:
        with self._lock:
            del self._data[key]
            self._flush()

    def __iter__(self) -> Iterator[str]:
        with self._lock:
            self._purge()
            return iter(list(self._data))

    def __len__(self) -> int:
        with self._lock:
            self._purge()
            return len(self._data)

    def pop(self, key: str, *default: Any) -> Any:
        with self._lock:
            self._purge()
            if key in self._data:
                out = self._data.pop(key)
                self._flush()
                return out
        if default:
            return default[0]
        raise KeyError(key)

    def values(self) -> list[dict[str, Any]]:  # type: ignore[override]
        with self._lock:
            self._purge()
            return list(self._data.values())
