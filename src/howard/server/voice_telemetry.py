"""Lightweight in-process voice-cycle timing telemetry.

Records real per-stage timings across STT, Brain (TTFT / first sentence / tool RTT),
TTS synthesis, and client-observed end-to-end cycles without adding external deps
or touching disk on the hot path.
"""

from __future__ import annotations

import logging
import statistics
import threading
import time
from collections import deque
from typing import Any

logger = logging.getLogger(__name__)

_MAX_SAMPLES = 100
_lock = threading.Lock()
_stt_samples: deque[dict[str, Any]] = deque(maxlen=_MAX_SAMPLES)
_brain_samples: deque[dict[str, Any]] = deque(maxlen=_MAX_SAMPLES)
_tts_samples: deque[dict[str, Any]] = deque(maxlen=_MAX_SAMPLES)
_client_samples: deque[dict[str, Any]] = deque(maxlen=_MAX_SAMPLES)


def _summary(values: list[float]) -> dict[str, Any]:
    if not values:
        return {"count": 0, "mean_ms": None, "p50_ms": None, "min_ms": None, "max_ms": None}
    return {
        "count": len(values),
        "mean_ms": round(statistics.mean(values), 1),
        "p50_ms": round(statistics.median(values), 1),
        "min_ms": round(min(values), 1),
        "max_ms": round(max(values), 1),
    }


def record_stt(
    *,
    stt_ms: float,
    voice_id_ms: float = 0.0,
    audio_duration_s: float = 0.0,
    backend: str = "",
    model_size: str = "",
    text: str = "",
) -> dict[str, Any]:
    entry = {
        "ts": round(time.time(), 3),
        "stt_ms": round(float(stt_ms), 1),
        "voice_id_ms": round(float(voice_id_ms), 1),
        "audio_duration_s": round(float(audio_duration_s), 3),
        "backend": backend,
        "model_size": model_size,
        "text_preview": text[:80],
    }
    with _lock:
        _stt_samples.append(entry)
    logger.info(
        "[voice-timing] stage=stt stt_ms=%.1f voice_id_ms=%.1f dur_s=%.2f backend=%s model=%s text=%r",
        entry["stt_ms"],
        entry["voice_id_ms"],
        entry["audio_duration_s"],
        backend,
        model_size,
        entry["text_preview"],
    )
    return entry


def record_brain(
    *,
    mode: str,
    ttft_ms: float | None,
    first_sentence_ms: float | None,
    tool_rtt_ms: float,
    tools: list[dict[str, Any]],
    stream_total_ms: float,
    prompt_preview: str = "",
) -> dict[str, Any]:
    entry = {
        "ts": round(time.time(), 3),
        "mode": mode,
        "ttft_ms": round(float(ttft_ms), 1) if ttft_ms is not None else None,
        "first_sentence_ms": (
            round(float(first_sentence_ms), 1) if first_sentence_ms is not None else None
        ),
        "tool_rtt_ms": round(float(tool_rtt_ms), 1),
        "tools": list(tools),
        "stream_total_ms": round(float(stream_total_ms), 1),
        "prompt_preview": prompt_preview[:80],
    }
    with _lock:
        _brain_samples.append(entry)
    logger.info(
        "[voice-timing] stage=brain mode=%s ttft_ms=%s first_sentence_ms=%s tool_rtt_ms=%.1f total_ms=%.1f tools=%s prompt=%r",
        mode,
        entry["ttft_ms"],
        entry["first_sentence_ms"],
        entry["tool_rtt_ms"],
        entry["stream_total_ms"],
        entry["tools"],
        entry["prompt_preview"],
    )
    return entry


def record_tts(
    *,
    engine: str,
    tts_ms: float,
    chars: int,
    voice_id: str = "",
    cached: bool = False,
) -> dict[str, Any]:
    entry = {
        "ts": round(time.time(), 3),
        "engine": engine,
        "tts_ms": round(float(tts_ms), 1),
        "chars": int(chars),
        "voice_id": voice_id,
        "cached": bool(cached),
    }
    with _lock:
        _tts_samples.append(entry)
    logger.info(
        "[voice-timing] stage=tts engine=%s tts_ms=%.1f chars=%d voice=%s cached=%s",
        engine,
        entry["tts_ms"],
        entry["chars"],
        voice_id,
        entry["cached"],
    )
    return entry


def record_client_cycle(payload: dict[str, Any]) -> dict[str, Any]:
    entry = {
        "ts": round(time.time(), 3),
        "stt_ms": payload.get("stt_ms"),
        "ttft_ms": payload.get("ttft_ms"),
        "tool_ms": payload.get("tool_ms"),
        "tts_ms": payload.get("tts_ms"),
        "total_ms": payload.get("total_ms"),
        "ears": payload.get("ears", ""),
        "tts_engine": payload.get("tts_engine", ""),
        "mode": payload.get("mode", ""),
    }
    with _lock:
        _client_samples.append(entry)
    logger.info(
        "[voice-timing] stage=client mode=%s ears=%s tts=%s stt_ms=%s ttft_ms=%s tool_ms=%s tts_ms=%s total_ms=%s",
        entry["mode"],
        entry["ears"],
        entry["tts_engine"],
        entry["stt_ms"],
        entry["ttft_ms"],
        entry["tool_ms"],
        entry["tts_ms"],
        entry["total_ms"],
    )
    return entry


def snapshot(limit: int = 25) -> dict[str, Any]:
    cap = max(1, min(int(limit), _MAX_SAMPLES))
    with _lock:
        stt = list(_stt_samples)[-cap:]
        brain = list(_brain_samples)[-cap:]
        tts = list(_tts_samples)[-cap:]
        client = list(_client_samples)[-cap:]
    return {
        "summary": {
            "stt": _summary([e["stt_ms"] for e in stt if e.get("stt_ms") is not None]),
            "brain_ttft": _summary(
                [e["ttft_ms"] for e in brain if e.get("ttft_ms") is not None]
            ),
            "brain_first_sentence": _summary(
                [
                    e["first_sentence_ms"]
                    for e in brain
                    if e.get("first_sentence_ms") is not None
                ]
            ),
            "brain_tool_rtt": _summary(
                [e["tool_rtt_ms"] for e in brain if e.get("tools")]
            ),
            "brain_total": _summary(
                [
                    e["stream_total_ms"]
                    for e in brain
                    if e.get("stream_total_ms") is not None
                ]
            ),
            "tts": _summary([e["tts_ms"] for e in tts if e.get("tts_ms") is not None]),
            "client_total": _summary(
                [e["total_ms"] for e in client if e.get("total_ms") is not None]
            ),
        },
        "stt": stt,
        "brain": brain,
        "tts": tts,
        "client_cycles": client,
    }


def clear() -> None:
    with _lock:
        _stt_samples.clear()
        _brain_samples.clear()
        _tts_samples.clear()
        _client_samples.clear()
