"""Howard's voice: quick to start, without redoing what it says often."""

import numpy as np
import pytest

from howard import howard_voice as v

SR = 24000


def test_trim_leaves_a_breath_around_the_words():
    words = np.full(SR, 0.5, np.float32)
    quiet = np.zeros(SR // 2, np.float32)
    out = v.trim(np.concatenate([quiet, words, quiet]), SR)
    assert len(out) / SR == pytest.approx(1.23, abs=0.01)
    assert len(v.trim(quiet, SR)) == len(quiet)  # nothing said: nothing to cut


def test_only_short_lines_are_kept(monkeypatch):
    made = []

    def synth(text, voice, rate="-6%"):
        made.append(text)
        return np.zeros(4, np.float32), SR

    monkeypatch.setattr(v, "_synth", synth)
    v._short.cache_clear()
    for text in ("Done.", "Done.", "long " * 20, "long " * 20):
        v.synth(text)
    v._short.cache_clear()
    assert made == ["Done.", "long " * 20, "long " * 20]


def test_split_tts_clauses_and_streaming_chunks(monkeypatch):
    calls = []

    def fake_synth(text, voice, rate="-6%"):
        calls.append(text)
        return np.full(1200, 0.25, np.float32), SR

    monkeypatch.setattr(v, "_synth", fake_synth)
    v._short.cache_clear()

    sent = "The operating system kernel manages hardware resources while scheduling active processes across every processor core."
    clauses = v.split_tts_clauses(sent)
    assert len(clauses) >= 2
    assert clauses[0].startswith("The operating system kernel")

    chunks = list(v.synth_stream(sent, voice="bm_george", rate=1.05))
    assert len(chunks) == len(clauses)
    assert all(sr == SR and len(arr) == 1200 for arr, sr, _ in chunks)

    hdr = v.streaming_wav_header(SR)
    assert len(hdr) == 44 and hdr[:4] == b"RIFF" and hdr[8:12] == b"WAVE"
    pcm = v.pcm16_bytes(chunks[0][0])
    assert len(pcm) == 2400

    # Short <=60 char phrase hits LRU cache on second synth_stream call
    v._short.cache_clear()
    first = list(v.synth_stream("Howard online.", voice="bm_george"))
    second = list(v.synth_stream("Howard online.", voice="bm_george"))
    assert first[0][2] is False
    assert second[0][2] is True
