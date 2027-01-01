"""macOS compatibility tests for PC control, assistant tools, browser discovery,
app tracking, desktop control, and Pilot Mode."""

from __future__ import annotations

import plistlib
import sys
import types
from unittest.mock import MagicMock

import pytest

from howard.server import (
    _macos_desktop,
    app_tracker,
    assistant_tools,
    browser_control,
    desktop_control,
    pc_control,
    howard_brain,
)


def _no_windll(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delattr(pc_control.ctypes, "windll", raising=False) if hasattr(
        pc_control, "ctypes"
    ) else None
    import ctypes

    monkeypatch.delattr(ctypes, "windll", raising=False)


def test_mac_system_status_uses_root_disk(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(sys, "platform", "darwin")
    seen_roots: list[str] = []

    def fake_disk(path: str):
        seen_roots.append(path)
        return types.SimpleNamespace(
            free=100 * 2**30, used=50 * 2**30, total=150 * 2**30
        )

    monkeypatch.setattr(pc_control.shutil, "disk_usage", fake_disk)
    monkeypatch.setattr(pc_control.psutil, "cpu_percent", lambda _=0: 12.5)
    monkeypatch.setattr(
        pc_control.psutil,
        "virtual_memory",
        lambda: types.SimpleNamespace(percent=40.0, available=8 * 2**30),
    )
    monkeypatch.setattr(pc_control.psutil, "process_iter", lambda _attrs: [])

    out = pc_control.run("system_status", {}, "")
    assert seen_roots == ["/"]
    assert "disk_free_gb" in out and "disk_c_free_gb" not in out


def test_mac_aliases_open_system_apps(
    monkeypatch: pytest.MonkeyPatch, tmp_path
) -> None:
    for app in (
        "System Settings",
        "Activity Monitor",
        "Finder",
        "Terminal",
        "TextEdit",
    ):
        (tmp_path / f"{app}.app").mkdir()
    monkeypatch.setattr(pc_control, "_MAC", True)
    monkeypatch.setattr(pc_control, "_LINUX", False)
    monkeypatch.setattr(pc_control, "_app_dirs", lambda: [tmp_path])
    monkeypatch.setattr(pc_control, "_running", lambda _app: None)
    opened: list[str] = []
    monkeypatch.setattr(pc_control, "open_path", opened.append)

    assert (
        pc_control.run("open_app", {"name": "settings"}, "open settings")
        == "Opened System Settings."
    )
    assert (
        pc_control.run("open_app", {"name": "task manager"}, "open task manager")
        == "Opened Activity Monitor."
    )
    assert (
        pc_control.run("open_app", {"name": "file explorer"}, "open file explorer")
        == "Opened Finder."
    )
    assert pc_control.run("open_app", {"name": "cmd"}, "open cmd") == "Opened Terminal."
    assert (
        pc_control.run("open_app", {"name": "notepad"}, "open notepad")
        == "Opened TextEdit."
    )
    assert len(opened) == 5


def test_mac_startup_apps_reads_launch_agents_without_winreg(
    monkeypatch: pytest.MonkeyPatch, tmp_path
) -> None:
    _no_windll(monkeypatch)
    monkeypatch.setattr(pc_control, "_MAC", True)
    monkeypatch.setattr(pc_control, "_LINUX", False)
    monkeypatch.setattr(pc_control.Path, "home", lambda: tmp_path)
    agents = tmp_path / "Library" / "LaunchAgents"
    agents.mkdir(parents=True)
    plist = agents / "com.example.demo.plist"
    plist.write_bytes(plistlib.dumps({"Label": "com.example.demo", "Disabled": False}))
    monkeypatch.setattr(
        pc_control.subprocess,
        "run",
        lambda *_a, **_k: types.SimpleNamespace(returncode=0, stdout=""),
    )

    out = pc_control.run("startup_apps", {}, "")
    assert out == {
        "startup_apps": [
            {"name": "com.example.demo", "enabled": True, "scope": "LaunchAgents"}
        ]
    }


def test_mac_monitors_uses_quartz(monkeypatch: pytest.MonkeyPatch) -> None:
    _no_windll(monkeypatch)
    monkeypatch.setattr(sys, "platform", "darwin")

    class _Pt:
        def __init__(self, x, y):
            self.x, self.y = x, y

    class _Sz:
        def __init__(self, w, h):
            self.width, self.height = w, h

    class _Rect:
        def __init__(self, x, y, w, h):
            self.origin, self.size = _Pt(x, y), _Sz(w, h)

    fake_quartz = types.SimpleNamespace(
        CGGetActiveDisplayList=lambda _m, _a, _b: (0, [10, 20], 2),
        CGDisplayBounds=lambda d: (
            _Rect(0, 0, 1512, 982) if d == 10 else _Rect(1512, 0, 1920, 1080)
        ),
    )
    monkeypatch.setitem(sys.modules, "Quartz", fake_quartz)
    assert assistant_tools._monitors() == [(0, 0, 1512, 982), (1512, 0, 3432, 1080)]


def test_mac_media_clipboard_lock_and_power(monkeypatch: pytest.MonkeyPatch) -> None:
    _no_windll(monkeypatch)
    monkeypatch.setattr(sys, "platform", "darwin")
    calls: list[list[str]] = []

    def fake_run(cmd, **_kw):
        calls.append(cmd)
        return types.SimpleNamespace(returncode=0, stdout="copied text\n")

    monkeypatch.setattr(assistant_tools.subprocess, "run", fake_run)
    monkeypatch.setattr(assistant_tools, "_mac_media_key", lambda _k: True)

    assert (
        assistant_tools.run(
            "media_control", {"action": "set_volume", "level": 42}, "volume 42"
        )
        == "Volume set to 42%."
    )
    assert (
        assistant_tools.run("media_control", {"action": "mute"}, "mute")
        == "Done: mute."
    )
    assert (
        assistant_tools.run("media_control", {"action": "play_pause"}, "pause")
        == "Done: play pause."
    )
    assert assistant_tools._clipboard() == "copied text"
    assert any(cmd[0] == "pbpaste" for cmd in calls)

    popen_calls: list[list[str]] = []
    monkeypatch.setattr(
        assistant_tools.subprocess, "Popen", lambda cmd, **_kw: popen_calls.append(cmd)
    )
    assert assistant_tools.execute("power", {"action": "sleep"}) == "Going to sleep."
    assert popen_calls == [["pmset", "sleepnow"]]

    fake_login = types.SimpleNamespace(SACLockScreenImmediate=MagicMock())
    monkeypatch.setattr(assistant_tools.ctypes, "CDLL", lambda _p: fake_login)
    assert assistant_tools.run("lock_pc", {}, "lock my mac") == "Mac locked."
    fake_login.SACLockScreenImmediate.assert_called_once()


def test_mac_browser_discovery(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    monkeypatch.setattr(sys, "platform", "darwin")
    chrome = tmp_path / "Google Chrome.app/Contents/MacOS/Google Chrome"
    chrome.parent.mkdir(parents=True)
    chrome.touch()
    monkeypatch.setattr(browser_control.Path, "home", lambda: tmp_path)
    # Force checking only tmp_path/Applications by creating it there
    apps = tmp_path / "Applications" / "Google Chrome.app/Contents/MacOS/Google Chrome"
    apps.parent.mkdir(parents=True)
    apps.touch()
    orig_exists = browser_control.Path.exists
    monkeypatch.setattr(
        browser_control.Path,
        "exists",
        lambda self: (
            False if str(self).startswith("/Applications/") else orig_exists(self)
        ),
    )
    assert browser_control._browser_binary() == {"executable_path": str(apps)}


def test_mac_app_tracker_foreground(monkeypatch: pytest.MonkeyPatch) -> None:
    _no_windll(monkeypatch)
    monkeypatch.setattr(sys, "platform", "darwin")
    fake_quartz = types.SimpleNamespace(
        kCGEventSourceStateHIDSystemState=1,
        kCGAnyInputEventType=0xFFFFFFFF,
        CGEventSourceSecondsSinceLastEventType=lambda _s, _e: 5.0,
    )
    fake_front = types.SimpleNamespace(localizedName=lambda: "Google Chrome")
    fake_ws = types.SimpleNamespace(frontmostApplication=lambda: fake_front)
    fake_appkit = types.SimpleNamespace(
        NSWorkspace=types.SimpleNamespace(sharedWorkspace=lambda: fake_ws)
    )
    monkeypatch.setitem(sys.modules, "Quartz", fake_quartz)
    monkeypatch.setitem(sys.modules, "AppKit", fake_appkit)
    assert app_tracker._foreground_app() == "Google Chrome"

    fake_quartz.CGEventSourceSecondsSinceLastEventType = lambda _s, _e: 500.0
    assert app_tracker._foreground_app() is None


def test_mac_desktop_control_enabled_and_safety(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _no_windll(monkeypatch)
    monkeypatch.setattr(sys, "platform", "darwin")
    monkeypatch.delenv("HOWARD_DISABLE_DESKTOP_CONTROL", raising=False)

    assert howard_brain.desktop_control_enabled() is True
    assert desktop_control._use_macos() is True
    assert _macos_desktop._risky_combo("cmd+q") is True
    assert _macos_desktop._risky_combo("cmd+w") is True
    assert _macos_desktop._risky_combo("command+shift+w") is True
    assert _macos_desktop._risky_combo("cmd+c") is False

    # AXSecureTextField must always be treated as a password field
    monkeypatch.setattr(
        _macos_desktop,
        "_ax_attr",
        lambda _el, attr: "AXSecureTextField" if attr == "AXSubrole" else None,
    )
    assert _macos_desktop._ax_is_password(object(), "AXTextField") is True
    assert _macos_desktop._ax_is_password(object(), "AXSecureTextField") is True
