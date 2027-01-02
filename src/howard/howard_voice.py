"""Howard's voice: a deep Edge neural voice plus a metallic, layered effect.

Used by the desktop app, the HUD (/v1/howard/speak) and Telegram voice notes.
ponytail: plain numpy/scipy filters (comb + doubling + ring mod), no DSP library.
Tune with HOWARD_VOICE / HOWARD_PITCH / HOWARD_FX (0 = clean, 1 = default, 2 = heavy).
"""

from __future__ import annotations

import asyncio
from collections.abc import Iterator
import functools
import io
import os
import re
import struct
import threading

import numpy as np

from howard import languages

VOICE = os.environ.get("HOWARD_VOICE", "en-US-ChristopherNeural")
PITCH = os.environ.get("HOWARD_PITCH", "-12Hz")
RATE = os.environ.get("HOWARD_RATE", "-6%")
# Map HUD voice IDs (Kokoro-style keys) to Edge Neural voices so the Voice picker works on Howard engine too.
_VOICE_MAP: dict[str, str] = {
    "bm_george": "en-GB-RyanNeural",
    "bm_lewis": "en-GB-ThomasNeural",
    "bf_emma": "en-GB-SoniaNeural",
    "bf_isabella": "en-GB-LibbyNeural",
    "am_adam": "en-US-GuyNeural",
    "am_michael": "en-US-ChristopherNeural",
    "af_heart": "en-US-AriaNeural",
    "af_bella": "en-US-JennyNeural",
}


def resolve_voice(voice: str | None) -> str:
    v = (voice or "").strip()
    if not v:
        return VOICE
    return _VOICE_MAP.get(v, v)


def resolve_rate(rate: float | str | None) -> str:
    if rate is None or rate == "":
        return RATE
    if isinstance(rate, str):
        return rate
    pct = max(-50, min(100, round((float(rate) - 1.0) * 100 - 6)))
    return f"{pct:+d}%"
# Hindi (Devanagari) read by an English voice comes out mangled: it gets a Hindi voice.
HINDI_VOICE = os.environ.get("HOWARD_HINDI_VOICE", languages.get("hi")["tts_voice"])
# Hindi in Latin letters ("haan sir, koi aur baat") too: the model often writes it that
# way, and the Hindi voice reads it far better (Whisper check: 0.97 vs 0.78 match).
# ponytail: a word list, not a language model; grow it from what Howard actually says.
_HINGLISH = set(languages.get("hi")["latin_words"])


def is_hindi(text: str) -> bool:
    """Devanagari, or mostly Hindi words written in Latin letters."""
    if re.search(languages.get("hi")["script"], text):
        return True
    words = re.findall(r"[a-z]+", text.lower())
    hits = sum(w in _HINGLISH for w in words)
    return hits >= 2 and hits >= 0.25 * len(words)


def fx(audio: np.ndarray, sr: int, amount: float | None = None) -> np.ndarray:
    """Metallic resonance + a second, slightly late voice + a faint digital buzz."""
    from scipy.signal import butter, lfilter

    k = float(os.environ.get("HOWARD_FX", "1")) if amount is None else amount
    x = audio.mean(axis=1) if audio.ndim > 1 else audio
    x = x.astype(np.float32)
    if k <= 0:
        return x
    d = int(sr * 0.0085)  # ~118 Hz comb = hollow metal-mask ring
    a = np.zeros(d + 1)
    a[0], a[d] = 1.0, -0.5
    comb = lfilter([1.0], a, x)
    late = np.concatenate([np.zeros(int(sr * 0.021), np.float32), x])[
        : len(x)
    ]  # layered "many voices"
    b, a2 = butter(2, 260 / (sr / 2))
    low = lfilter(b, a2, x)
    t = np.arange(len(x)) / sr
    ring = x * np.sin(2 * np.pi * 46 * t)
    y = x + k * (0.32 * comb + 0.28 * late + 0.55 * low + 0.12 * ring)
    peak = float(np.max(np.abs(y))) or 1.0
    return (y / peak * 0.9).astype(np.float32)


def trim(audio: np.ndarray, sr: int) -> np.ndarray:
    """Cut the silence around a sentence down to a breath: Edge adds about a second,
    which was heard as Howard being slow, before and between its sentences."""
    loud = np.flatnonzero(
        np.abs(audio if audio.ndim == 1 else audio.mean(axis=1)) > 0.01
    )
    if not len(loud):
        return audio
    return audio[max(0, loud[0] - int(sr * 0.03)) : loud[-1] + int(sr * 0.2)]


def warm() -> None:
    """Import the voice libraries in the background so the first reply isn't late.

    scipy.signal alone took ~40 s to import on a busy PC, and the HUD waited on
    it before speaking the first sentence after every server start.
    """

    def load() -> None:
        import edge_tts  # noqa: F401
        import scipy.signal  # noqa: F401
        import soundfile  # noqa: F401

    threading.Thread(target=load, name="howard-voice-warm", daemon=True).start()


_CLAUSE_PUNCT_RE = re.compile(r"(?<=[,;:.!?…।—–-])\s+")
_PHRASE_CONNECTOR_RE = re.compile(
    r"\s+(?=(?:while|because|although|though|whereas|whether|unless|until|"
    r"which|that|where|when|before|after|across|through|during|without|"
    r"and|but|or|so|with|for|from|into|under|over)\b)",
    re.I,
)


def split_tts_clauses(text: str, min_words: int = 4, max_words_unsplit: int = 9) -> list[str]:
    """Split a sentence into natural prosodic sub-clauses for low-latency TTS streaming.

    1. Splits at punctuation breaks (commas, semicolons, colons, dashes), merging tiny
       fragments (< ``min_words``) into their neighbor so intonation stays natural.
    2. If any unpunctuated clause exceeds ``max_words_unsplit`` words, splits once at a
       natural conjunction/preposition boundary (or midpoint word boundary for long
       run-ons) so the first audio chunk arrives well before full-sentence synthesis.
    """
    cleaned = re.sub(r"\s+", " ", (text or "")).strip()
    if not cleaned:
        return []
    raw_parts = [p.strip() for p in _CLAUSE_PUNCT_RE.split(cleaned) if p.strip()]
    merged: list[str] = []
    for part in raw_parts:
        if merged and len(merged[-1].split()) < min_words:
            merged[-1] = f"{merged[-1]} {part}"
        else:
            merged.append(part)
    if len(merged) > 1 and len(merged[-1].split()) < 3:
        tail = merged.pop()
        merged[-1] = f"{merged[-1]} {tail}"

    out: list[str] = []
    for clause in merged:
        words = clause.split()
        if len(words) <= max_words_unsplit:
            out.append(clause)
            continue
        # Try a natural conjunction/preposition break near the first 4..9 words.
        best_split: tuple[str, str] | None = None
        for m in _PHRASE_CONNECTOR_RE.finditer(clause):
            left = clause[: m.start()].strip()
            right = clause[m.end() :].strip()
            lw, rw = len(left.split()), len(right.split())
            if lw >= min_words and rw >= 3:
                best_split = (left, right)
                if lw <= max_words_unsplit:
                    break
        if best_split is not None:
            out.append(best_split[0])
            out.extend(split_tts_clauses(best_split[1], min_words=min_words, max_words_unsplit=max_words_unsplit))
        elif len(words) >= 13:
            mid = min(7, len(words) // 2)
            out.append(" ".join(words[:mid]))
            out.extend(split_tts_clauses(" ".join(words[mid:]), min_words=min_words, max_words_unsplit=max_words_unsplit))
        else:
            out.append(clause)
    return out


def streaming_wav_header(sr: int = 24000, channels: int = 1, bits_per_sample: int = 16) -> bytes:
    """44-byte RIFF/WAVE PCM header with streaming (0x7FFFFFFF) data length."""
    byte_rate = sr * channels * (bits_per_sample // 8)
    block_align = channels * (bits_per_sample // 8)
    stream_len = 0x7FFFFFFF
    return struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF",
        stream_len,
        b"WAVE",
        b"fmt ",
        16,
        1,  # PCM
        channels,
        sr,
        byte_rate,
        block_align,
        bits_per_sample,
        b"data",
        stream_len - 36,
    )


def pcm16_bytes(audio: np.ndarray) -> bytes:
    """Convert float32 mono [-1, 1] audio samples to 16-bit signed LE PCM bytes."""
    x = audio.mean(axis=1) if audio.ndim > 1 else audio
    pcm = (np.clip(x, -1.0, 1.0) * 32767.0).astype("<i2")
    return pcm.tobytes()


def synth_stream(
    text: str, voice: str | None = None, rate: float | str | None = None
) -> Iterator[tuple[np.ndarray, int, bool]]:
    """Incremental generator yielding ``(mono_float32_chunk, sample_rate, cached)``.

    Short lines (<= 60 chars) hit the in-memory ``_short`` LRU cache in one shot
    (``cached=True`` on hit). Longer sentences split into prosodic clauses via
    ``split_tts_clauses`` so chunk 0 arrives as soon as the opening clause finishes
    synthesizing rather than waiting for the entire sentence.
    """
    rv = resolve_voice(voice)
    rr = resolve_rate(rate)
    cleaned = (text or "").strip()
    if not cleaned:
        return
    if len(cleaned) <= 60:
        before = _short.cache_info().hits
        audio, sr = _short(cleaned, rv, rr)
        cached = _short.cache_info().hits > before
        yield audio, sr, cached
        return

    clauses = split_tts_clauses(cleaned) or [cleaned]
    if len(clauses) == 1:
        audio, sr = _synth(clauses[0], rv, rr)
        if len(audio):
            yield audio, sr, False
        return

    from concurrent.futures import Future, ThreadPoolExecutor

    def _synth_one(clause: str) -> tuple[np.ndarray, int, bool]:
        if len(clause) <= 60:
            before = _short.cache_info().hits
            a, s = _short(clause, rv, rr)
            return a, s, _short.cache_info().hits > before
        a, s = _synth(clause, rv, rr)
        return a, s, False

    # Synthesize clauses concurrently (up to 3 workers) so Edge-TTS TLS/WebSocket
    # handshakes overlap while still yielding chunks strictly in sentence order
    # the instant clause 0 finishes.
    pool = ThreadPoolExecutor(max_workers=min(3, len(clauses)), thread_name_prefix="howard-tts")
    futures: list[Future[tuple[np.ndarray, int, bool]]] = [
        pool.submit(_synth_one, c) for c in clauses
    ]
    try:
        for fut in futures:
            audio, sr, cached = fut.result()
            if len(audio):
                yield audio, sr, cached
    finally:
        for fut in futures:
            fut.cancel()
        pool.shutdown(wait=False, cancel_futures=True)


def synth(
    text: str, voice: str | None = None, rate: float | str | None = None
) -> tuple[np.ndarray, int]:
    """Text -> (mono float32 audio with the Howard effect, sample rate). Needs internet
    (Edge TTS), about a second: short lines it says often ("Done.") are kept."""
    rv = resolve_voice(voice)
    rr = resolve_rate(rate)
    if len(text) <= 60:
        return _short(text, rv, rr)
    return _synth(text, rv, rr)


@functools.lru_cache(maxsize=64)
def _short(text: str, resolved_voice: str, resolved_rate: str) -> tuple[np.ndarray, int]:
    audio, sr = _synth(text, resolved_voice, resolved_rate)
    audio.flags.writeable = False  # shared by every later caller
    return audio, sr


def _synth(text: str, resolved_voice: str, resolved_rate: str) -> tuple[np.ndarray, int]:
    import edge_tts
    import soundfile as sf

    async def grab() -> bytes:
        buf = b""
        async for chunk in edge_tts.Communicate(
            text,
            HINDI_VOICE if is_hindi(text) else resolved_voice,
            rate=resolved_rate,
            pitch=PITCH,
        ).stream():
            if chunk["type"] == "audio":
                buf += chunk["data"]
        return buf

    data, sr = sf.read(io.BytesIO(asyncio.run(grab())), dtype="float32")
    return fx(trim(data, sr), sr), sr


def wav_bytes(
    audio: np.ndarray, sr: int, fmt: str = "WAV", subtype: str | None = None
) -> bytes:
    import soundfile as sf

    out = io.BytesIO()
    sf.write(out, audio, sr, format=fmt, subtype=subtype)
    return out.getvalue()


if __name__ == "__main__":
    import sys

    sr = 24000
    tone = np.sin(2 * np.pi * 220 * np.arange(sr) / sr).astype(np.float32) * 0.5
    y = fx(tone, sr)
    assert (
        y.shape == tone.shape and np.max(np.abs(y)) <= 0.91 and not np.allclose(y, tone)
    )
    assert np.allclose(fx(tone, sr, 0), tone)
    assert is_hindi("Haan, sir, Vishal sir ne kiya hai. Koi aur baat?")
    assert is_hindi(
        "Aaj Hyderabad mein clear sky hai, temperature 23.7°C aur feels like 24.9°C."
    )
    assert is_hindi("नमस्ते सर")
    assert not is_hindi("It's 12:26 AM. Your latest email is from GitHub.")
    assert not is_hindi("Open my email and read the latest message to me.")
    print("howard fx ok")
    if len(sys.argv) > 1:  # python -m howard.howard_voice out.wav "text"
        a, r = synth(
            sys.argv[2] if len(sys.argv) > 2 else "I am Howard. How can I help, sir?"
        )
        open(sys.argv[1], "wb").write(wav_bytes(a, r))
        print("wrote", sys.argv[1])
