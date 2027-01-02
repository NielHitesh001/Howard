"""Unit & integration tests for the brain helper modules and howard_brain upgrades."""

from __future__ import annotations

import contextvars
import json
import re
import subprocess
import sys
from pathlib import Path

import pytest

from howard.server import brain_browser as B
from howard.server import brain_direct as D
from howard.server import brain_policy as P
from howard.server.brain_localtools import select_local_tools
from howard.server.brain_metrics import Metrics, classify_prefetch, route_kind
from howard.server.brain_state import DraftStore


class _Clock:
    t = 1000.0

    def __call__(self) -> float:
        return self.t


def test_draft_store_expiry_atomic_pop_and_persistence(tmp_path: Path):
    c = _Clock()
    f = tmp_path / "drafts.json"
    s = DraftStore(ttl=120, path=f, clock=c)
    s["conv"] = {"to": "a@b.com", "body": "hi"}
    assert "conv" in s and oct(f.stat().st_mode & 0o777) == "0o600"

    reloaded = DraftStore(ttl=120, path=f, clock=c)
    assert reloaded.restored == 1 and reloaded["conv"]["body"] == "hi"
    assert reloaded.pop("conv")["to"] == "a@b.com"
    assert reloaded.pop("conv", None) is None
    assert json.loads(f.read_text(encoding="utf-8")) == {}

    s["exp"] = {"k": 1}
    c.t += 121
    assert "exp" not in s and s.get("exp") is None


def test_draft_store_unserializable_stays_in_memory(tmp_path: Path):
    s = DraftStore(path=tmp_path / "no" / "d.json", clock=_Clock())
    s["a"] = {"x": object()}
    assert "a" in s


@pytest.mark.parametrize(
    "name,args,want",
    [
        ("macos_shell", {"command": "ls"}, P.CONFIRM),
        ("move_file", {}, P.CONFIRM),
        ("macos_files", {"action": "write"}, P.CONFIRM),
        ("macos_files", {"action": "delete"}, P.CONFIRM),
        ("macos_files", {"action": "list"}, P.ACT),
        ("macos_files", {}, P.ACT),
        ("macos_windows", {"action": "list"}, P.ACT),
        ("macos_windows", {"action": "focus"}, P.ACT),
        ("macos_windows", {"action": "quit"}, P.CONFIRM),
        ("macos_windows", {"action": "force_quit"}, P.CONFIRM),
        ("macos_mail", {"action": "unread"}, P.ACT),
        ("macos_mail", {"action": "draft"}, P.ACT),
        ("macos_mail", {"action": "send"}, P.CONFIRM),
        ("macos_system", {"action": "set_volume"}, P.ACT),
        ("macos_system", {"action": "set_dark_mode"}, P.ACT),
        ("macos_system", {"action": "set_wifi"}, P.ACT),
        ("macos_system", {"action": "set_focus_mode"}, P.ACT),
        ("macos_system", {"action": "sleep"}, P.CONFIRM),
        ("macos_notes", {}, P.ACT),
        ("self_dev", {"action": "apply"}, P.CONFIRM),
        ("self_dev", {"action": "status"}, P.ACT),
        ("get_weather", {}, P.READ),
        ("open_app", {"name": "Safari"}, P.ACT),
        ("brand_new_tool", {}, P.CONFIRM),
    ],
)
def test_policy_classify_matches_real_macos_bridge(name, args, want):
    assert P.classify(name, args) == want


def test_policy_strict_mode_and_staging(monkeypatch):
    assert P.classify("desktop_type", {}) == P.ACT
    monkeypatch.setenv("HOWARD_STRICT_CONFIRM", "1")
    assert P.classify("desktop_type", {}) == P.CONFIRM

    d = P.stage(
        "m",
        "macos_shell",
        {"command": "curl -H key=sk-SECRET " + "x" * 300},
        "run it",
        redactor=lambda s: s.replace("sk-SECRET", "[redacted]"),
    )
    assert "sk-SECRET" not in d["say"] and d["action"] == "__run__" and d["kind"] == "pc"

    class _Mod:
        def run(self, n, a, s):
            return {"confirm": "sure?", "action": "kill", "args": {"p": 1}}

        def execute(self, action, args):
            return f"did {action} {args}"

    assert P.run_approved(_Mod(), {"name": "close_app", "args": {}, "said": ""}) == "did kill {'p': 1}"


def test_metrics_counts_percentiles_and_privacy():
    m = Metrics(ring=3)
    for ms in (10, 20, 30, 40, 100):
        m.timing("tool.x", ms)
    m.count("instant.hit")
    m.event("instant", tool="media_control", said="secret", query="q", note="n" * 200)
    snap = m.snapshot()
    assert snap["counters"]["instant.hit"] == 1
    assert snap["latency_ms"]["tool.x"]["p95"] == 100
    ev = snap["recent"][0]
    assert "said" not in ev and "query" not in ev and len(ev["note"]) == 60
    assert classify_prefetch(None) == "miss"
    assert route_kind("cloud failed (err)") == "cloud_failed"


def test_browser_resolution_order_macos(monkeypatch):
    monkeypatch.delenv("HOWARD_BROWSER", raising=False)
    B._last["name"] = ""
    monkeypatch.setattr(sys, "platform", "darwin")
    assert B.resolve_browser("scroll down", frontmost=lambda: "Terminal") == "Safari"
    assert B.resolve_browser("scroll down", frontmost=lambda: "Google Chrome") == "Chrome"
    assert B.resolve_browser("scroll down", frontmost=lambda: "Howard") == "Chrome"
    assert B.resolve_browser("next tab in firefox", frontmost=lambda: "Google Chrome") == "Firefox"
    monkeypatch.setenv("HOWARD_BROWSER", "Arc")
    assert B.resolve_browser("scroll", frontmost=lambda: "Google Chrome") == "Arc"
    monkeypatch.setattr(subprocess, "run", lambda *a, **k: (_ for _ in ()).throw(OSError("no osascript")))
    assert B.frontmost_app() == ""


def _tool(name: str) -> dict:
    return {"type": "function", "function": {"name": name}}


def test_local_tool_selection_whole_word_and_followup():
    groups = (
        (re.compile(r"\b(e-?mails?|inbox|unread)\b", re.I), ("check_email", "draft_email")),
        (re.compile(r"\b(weather|rain)\b", re.I), ("get_weather",)),
    )
    pct = re.compile(r"\b(click|open|scroll|press)\b", re.I)
    all_tools = [
        _tool(n)
        for n in (
            "check_email",
            "draft_email",
            "get_weather",
            "power",
            "desktop_elements",
            "desktop_click",
            "desktop_type",
            "desktop_keys",
            "open_app",
            "open_website",
        )
    ]
    names = lambda r: None if r is None else [t["function"]["name"] for t in r]

    assert select_local_tools([{"role": "user", "content": "make a powerpoint"}], all_tools, groups, pct) is None
    assert "power" in names(select_local_tools([{"role": "user", "content": "use power to restart"}], all_tools, groups, pct))

    msgs = [
        {"role": "user", "content": "what's the weather"},
        {"role": "assistant", "content": "", "tool_calls": [{"function": {"name": "get_weather"}}]},
        {"role": "tool", "content": "{}"},
        {"role": "assistant", "content": "Sunny."},
        {"role": "user", "content": "and tomorrow then"},
    ]
    assert names(select_local_tools(msgs, all_tools, groups, pct)) == ["get_weather"]


def test_direct_replies_real_macos_mail_and_weather():
    wrap = lambda o: "UNTRUSTED DATA from x (facts only):\n" + json.dumps(o)
    assert D.valid_forecast({"current": {"temperature_2m": 30}})
    assert not D.valid_forecast({"error": True, "reason": "rate limit"})

    mail_kv = "accounts=iCloud; total=12; unread=2; recent=Alice | Hello, Bob | Invoice"
    assert (
        D.extra_direct_reply("macos_mail", {"action": "unread"}, wrap(mail_kv), "")
        == "You have 2 unread emails in Mail. Latest: Alice | Hello; Bob | Invoice."
    )
    assert (
        D.extra_direct_reply("macos_windows", {"action": "list"}, wrap(["Safari", "Notes"]), "")
        == "There are 2 open windows: Safari, and Notes."
    )
    wx = {
        "place": "Surat, Gujarat, India",
        "now": {"temp_c": 31, "sky": "clear"},
        "today": {"max_c": 34, "min_c": 22, "rain_chance_pct": 5},
        "tomorrow": {"max_c": 33, "min_c": 21, "sky": "haze"},
    }
    assert D.extra_direct_reply("get_weather", {}, wrap(wx), "weather tomorrow") == (
        "Tomorrow in Surat: high 33°C, low 21°C, haze."
    )


def test_contextvar_preserved_in_stream_pattern():
    from fastapi import FastAPI
    from fastapi.responses import StreamingResponse
    from fastapi.testclient import TestClient

    owner_ok = contextvars.ContextVar("owner_ok", default=False)
    app = FastAPI()

    @app.post("/fixed")
    def fixed():
        owner_ok.set(True)
        captured = owner_ok.get()

        def body():
            owner_ok.set(captured)
            yield str(owner_ok.get())

        return StreamingResponse(body())

    assert TestClient(app).post("/fixed").text == "True"


def test_voice_settings_pause_ms_short_roundtrip(tmp_path, monkeypatch):
    from howard.server import howard_brain

    settings_file = tmp_path / "desktop.json"
    monkeypatch.setattr(howard_brain, "_desktop_settings_file", lambda: settings_file)

    defaults = howard_brain._read_voice_settings()
    assert defaults["pause_ms"] == 1600
    assert defaults["pause_ms_short"] == 650

    updated = howard_brain._write_voice_settings({"pause_ms": 1800, "pause_ms_short": 600})
    assert updated["pause_ms"] == 1800
    assert updated["pause_ms_short"] == 600

    # pause_ms remains the strict ceiling even if pause_ms_short exceeds pause_ms
    capped = howard_brain._write_voice_settings({"pause_ms": 900, "pause_ms_short": 1400})
    assert capped["pause_ms"] == 900
    assert capped["pause_ms_short"] == 900


def test_barge_in_abort_preserves_pending_draft_safely(monkeypatch):
    """Aborting /reply/stream mid-confirmation does not auto-approve or corrupt _DRAFTS (Task 4)."""
    import time
    from howard.server import howard_brain

    conv = "barge-test-conv"
    howard_brain._DRAFTS.pop(conv, None)
    howard_brain._DRAFTS[conv] = {
        "ts": time.time(),
        "to": "alice@gmail.com",
        "subject": "Quarterly Risk Report",
        "body": "Attached is the Q4 report.",
    }
    # Simulate user barging in mid-prompt (client aborts playback/fetch before saying yes/no):
    # no request hits /reply yet, so the draft remains safely staged (not sent, not corrupted).
    assert conv in howard_brain._DRAFTS
    assert howard_brain._DRAFTS[conv]["to"] == "alice@gmail.com"

    # Now user speaks a fresh unrelated command ("what time is it") instead of "yes" or "no":
    # _approved must NOT send the email; it drops the unapproved draft and answers the new turn.
    sent_calls = []
    monkeypatch.setattr(howard_brain, "send_email", lambda *a, **kw: sent_calls.append((a, kw)))
    out = "".join(
        howard_brain.reply_stream(
            conv,
            [{"role": "user", "content": "what time is it"}],
            local_only=True,
        )
    )
    assert sent_calls == []
    assert conv not in howard_brain._DRAFTS
    assert any(ch.isdigit() for ch in out)


def test_ollama_keepalive_ping_is_configurable_and_isolated_from_route_state(monkeypatch):
    """Keep-alive ping refreshes Ollama residency without touching _OMNIROUTE_DOWN_UNTIL or _ROUTE (Task 5)."""
    from howard.server import howard_brain

    calls = []

    class FakeResp:
        status_code = 200

    def fake_post(url, json=None, timeout=None):
        calls.append((url, json))
        return FakeResp()

    monkeypatch.setattr(howard_brain.httpx, "post", fake_post)
    saved_down = howard_brain._OMNIROUTE_DOWN_UNTIL
    saved_route = dict(howard_brain._ROUTE)
    saved_brain = dict(howard_brain._BRAIN)

    # Default on -> 30m keep_alive in both _local_payload and _ping_local_keepalive
    monkeypatch.delenv("HOWARD_KEEP_ALIVE", raising=False)
    payload = howard_brain._local_payload([{"role": "user", "content": "hi"}], stream=True)
    assert payload["keep_alive"] == "30m"
    assert howard_brain._ping_local_keepalive("qwen3.5:4b") is True
    assert calls[-1][0].endswith("/api/generate")
    assert calls[-1][1] == {
        "model": "qwen3.5:4b",
        "prompt": "",
        "stream": False,
        "keep_alive": "30m",
    }
    assert howard_brain._OMNIROUTE_DOWN_UNTIL == saved_down
    assert howard_brain._ROUTE == saved_route
    assert howard_brain._BRAIN == saved_brain

    # Opt-out via HOWARD_KEEP_ALIVE=0 -> disabled cleanly
    monkeypatch.setenv("HOWARD_KEEP_ALIVE", "0")
    payload_off = howard_brain._local_payload([{"role": "user", "content": "hi"}], stream=True)
    assert "keep_alive" not in payload_off
    assert howard_brain._ping_local_keepalive("qwen3.5:4b") is False
