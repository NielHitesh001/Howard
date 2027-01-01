from __future__ import annotations

import pytest

howard_desktop = pytest.importorskip("howard.howard_desktop")


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        (None, "en"),
        ("", "en"),
        ("   ", "en"),
        ("pt", "pt"),
        (" PT ", "pt"),
        ("es", "es"),
    ],
)
def test_stt_language(monkeypatch, value, expected):
    if value is None:
        monkeypatch.delenv("HOWARD_STT_LANGUAGE", raising=False)
    else:
        monkeypatch.setenv("HOWARD_STT_LANGUAGE", value)
    assert howard_desktop._stt_language() == expected


def test_system_prompt_without_reply_language(monkeypatch):
    monkeypatch.delenv("HOWARD_REPLY_LANGUAGE", raising=False)
    assert howard_desktop.Brain.system_prompt() == howard_desktop.Brain.SYSTEM


def test_system_prompt_with_reply_language(monkeypatch):
    monkeypatch.setenv("HOWARD_REPLY_LANGUAGE", "Brazilian Portuguese")
    prompt = howard_desktop.Brain.system_prompt()
    assert prompt.startswith(howard_desktop.Brain.SYSTEM)
    expected_suffix = (
        "Always reply in Brazilian Portuguese, whatever language the request is in."
    )
    assert prompt.endswith(expected_suffix)


@pytest.mark.parametrize(
    ("text", "spoken"),
    [
        ("Hello, sir.", True),
        ("Привет, сэр.", True),  # Russian
        ("नमस्ते सर।", True),  # Hindi, Devanagari
        ("42.", True),
        ("...", False),  # punctuation only: nothing to say
        ("___ ", False),
    ],
)
def test_mouth_speaks_sentences_in_any_script(text, spoken):
    mouth = howard_desktop.Mouth.__new__(howard_desktop.Mouth)  # no voice threads
    mouth.q, mouth.gen = howard_desktop.queue.Queue(), 0
    mouth.say(text)
    assert (not mouth.q.empty()) == spoken
