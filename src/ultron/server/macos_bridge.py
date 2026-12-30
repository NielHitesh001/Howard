"""Native macOS automation bridge for the Ultron Python server.

Provides macOS TCC permission diagnostics + System Settings deep links, window &
app management, system settings (volume, brightness, Wi-Fi, Dark Mode, Focus),
allow-listed file & shell execution, and AppleScript integrations for Mail,
Calendar, Reminders, and Notes.

Destructive actions (file deletion, ``sudo`` / destructive shell commands,
force-quit, and sending email) are NEVER executed directly: they return a
``{"confirm": ...}`` dict so ``ultron_brain`` holds them for explicit user
confirmation and also queues them in ``ApprovalStore`` (``/v1/approvals/pending``)
and logs every outcome in ``/v1/ultron/actions``.
"""

from __future__ import annotations

import ctypes
import json
import logging
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

_HOME = Path.home()

PRIVACY_URLS = {
    "accessibility": "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
    "screen_recording": "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
    "automation": "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation",
    "full_disk_access": "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
}

_SECRET_NAMES = {
    ".ssh",
    ".gnupg",
    ".aws",
    ".env",
    "id_rsa",
    "id_ed25519",
    "owner.key",
    "phone.key",
    "cloud-keys.env",
    "credentials.json",
}

_DESTRUCTIVE_SHELL_RE = re.compile(
    r"(?:^|[;&|]\s*)sudo\b|\brm\s+-[a-z]*[rf]|\brmdir\b|\bunlink\b|\bshred\b|\bmkfs\b|\bdd\s+if=",
    re.I,
)


def _fn(
    name: str,
    desc: str,
    props: dict[str, Any] | None = None,
    required: list[str] | None = None,
) -> dict[str, Any]:
    return {
        "type": "function",
        "function": {
            "name": name,
            "description": desc,
            "parameters": {
                "type": "object",
                "properties": props or {},
                **({"required": required} if required else {}),
            },
        },
    }


_S = {"type": "string"}
_B = {"type": "boolean"}
_I = {"type": "integer"}

TOOLS = [
    _fn(
        "macos_permissions",
        "Check macOS TCC permissions (Accessibility, Screen Recording, Automation, Full Disk Access) and optionally open the matching System Settings pane.",
        {"open_pane": _S},
    ),
    _fn(
        "macos_windows",
        "List, focus, quit, or force-quit macOS apps/windows (force_quit asks for confirmation).",
        {"action": _S, "app": _S},
        ["action"],
    ),
    _fn(
        "macos_system",
        "Read or change macOS system settings: get_status, set_dark_mode, set_wifi, set_focus_mode, get_volume, set_volume, get_brightness, set_brightness.",
        {"action": _S, "enabled": _B, "level": _I, "name": _S},
        ["action"],
    ),
    _fn(
        "macos_files",
        "Sandboxed file operations inside allow-listed folders (Desktop, Documents, Downloads, ~/.openjarvis/workspace), plus read-only list/read access to confirmed indexed project directories. Actions: list, read, write, mkdir, delete (delete asks for confirmation).",
        {"action": _S, "path": _S, "content": _S},
        ["action", "path"],
    ),
    _fn(
        "macos_shell",
        "Run a shell command inside an allow-listed folder. sudo and destructive rm commands require confirmation.",
        {"command": _S, "cwd": _S},
        ["command"],
    ),
    _fn(
        "macos_mail",
        "Interact with Mail.app: unread (summary), draft (compose draft), send (requires confirmation).",
        {"action": _S, "to": _S, "subject": _S, "body": _S, "limit": _I},
        ["action"],
    ),
    _fn(
        "macos_calendar",
        "Interact with Calendar.app: list (upcoming events), create (new event).",
        {"action": _S, "title": _S, "start": _S, "minutes": _I, "calendar": _S},
        ["action"],
    ),
    _fn(
        "macos_reminders",
        "Interact with Reminders.app: list (incomplete reminders), create, complete.",
        {"action": _S, "title": _S, "notes": _S},
        ["action"],
    ),
    _fn(
        "macos_notes",
        "Interact with Notes.app: list, search, create.",
        {"action": _S, "title": _S, "body": _S, "query": _S},
        ["action"],
    ),
]

NAMES = frozenset(t["function"]["name"] for t in TOOLS)


def allowed_roots() -> list[Path]:
    """Explicit allow-listed folders for macOS sandboxed file/shell actions."""
    roots = [
        _HOME / "Desktop",
        _HOME / "Documents",
        _HOME / "Downloads",
        _HOME / ".openjarvis" / "workspace",
    ]
    extra = os.environ.get("ULTRON_ALLOWED_DIRS", "").strip()
    if extra:
        for item in extra.split(":"):
            if item.strip():
                roots.append(Path(item.strip()).expanduser())
    return roots


def _is_secret_path(path: Path) -> bool:
    for part in path.parts:
        low = part.lower()
        if low in _SECRET_NAMES or low.endswith(".pem") or low.endswith(".key"):
            return True
    return False


def read_only_roots() -> list[Path]:
    """Read-only allow-listed roots for the 4 confirmed indexed project repos."""
    try:
        from ultron.connectors.local_projects import confirmed_read_only_roots

        return confirmed_read_only_roots()
    except Exception:
        fallback = [
            Path("/Volumes/Niel/Market Data Collection Engine."),
            Path("/Volumes/Niel/FInance Institution Projects/01-market-risk-engine"),
            Path("/Volumes/Niel/satcom-protocol-main"),
            _HOME / "LUV---Flicker-",
        ]
        extra = os.environ.get("ULTRON_READONLY_DIRS", "").strip()
        if extra:
            for item in extra.split(":"):
                if item.strip():
                    fallback.append(Path(item.strip()).expanduser())
        return [p for p in fallback if p.exists()]


def resolve_sandboxed_path(raw: str, *, allow_read_only: bool = False) -> Path:
    """Resolve *raw* strictly inside ``allowed_roots()`` (or ``read_only_roots()`` when reading)."""
    expanded = Path(raw).expanduser()
    if ".." in expanded.parts:
        raise PermissionError("Path traversal ('..') is not allowed.")
    if _is_secret_path(expanded):
        raise PermissionError("Access to secret/credential paths is blocked.")
    resolved = expanded.resolve(strict=False)
    if _is_secret_path(resolved):
        raise PermissionError("Access to secret/credential paths is blocked.")
    for root in allowed_roots():
        canon_root = root.resolve(strict=False)
        if resolved == canon_root or canon_root in resolved.parents:
            return resolved
    for root in read_only_roots():
        canon_root = root.resolve(strict=False)
        if resolved == canon_root or canon_root in resolved.parents:
            if allow_read_only:
                return resolved
            raise PermissionError(
                f"Project directory '{canon_root}' is read-only in this phase "
                "(write, mkdir, delete, and shell execution are disabled)."
            )
    raise PermissionError(
        "Path is outside allow-listed folders (Desktop, Documents, Downloads, ~/.openjarvis/workspace)."
    )


def shell_requires_confirmation(command: str) -> bool:
    return bool(_DESTRUCTIVE_SHELL_RE.search(command or ""))


def _queue_approval(
    action_type: str, description: str, payload: dict[str, Any]
) -> None:
    """Mirror a held confirmation into ApprovalStore so /v1/approvals/pending displays it."""
    try:
        from ultron.tools.approval_store import TIER_HIGH, ApprovalStore

        store = ApprovalStore()
        store.queue_action(
            action_type=action_type,
            description=description,
            payload=payload,
            permission_key=f"{action_type}:macos_bridge",
            tier=TIER_HIGH,
            ttl_hours=1,
        )
    except Exception:
        logger.debug("Could not mirror approval to ApprovalStore", exc_info=True)


def _osascript(script: str, timeout: int = 10) -> tuple[bool, str]:
    try:
        r = subprocess.run(
            ["/usr/bin/osascript", "-e", script],
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
        if r.returncode == 0:
            return True, (r.stdout or "").strip()
        return False, (r.stderr or r.stdout or f"exit {r.returncode}").strip()
    except (OSError, subprocess.TimeoutExpired) as exc:
        return False, str(exc)


def _esc_as(text: str) -> str:
    return (text or "").replace("\\", "\\\\").replace('"', '\\"').replace("\n", " ")


def _rust_binary() -> Path | None:
    """Path to the built Ultron.app Rust binary for delegating macOS RPC calls."""
    if os.environ.get("PYTEST_CURRENT_TEST") or sys.platform != "darwin":
        return None
    override = os.environ.get("ULTRON_MACOS_RPC_BIN", "").strip()
    if override and Path(override).is_file():
        return Path(override)
    repo_root = Path(__file__).resolve().parents[3]
    for profile in ("release", "debug"):
        cand = (
            repo_root
            / "frontend"
            / "src-tauri"
            / "target"
            / profile
            / "bundle"
            / "macos"
            / "Ultron.app"
            / "Contents"
            / "MacOS"
            / "openjarvis-desktop"
        )
        if cand.is_file() and os.access(cand, os.X_OK):
            return cand
    return None


def _invoke_rust_rpc(
    cmd: str, args: dict[str, Any], timeout: int = 20
) -> dict[str, Any] | None:
    """Delegate a macOS automation call to macos_automation.rs via --macos-rpc."""
    exe = _rust_binary()
    if exe is None:
        return None
    try:
        r = subprocess.run(
            [str(exe), "--macos-rpc", json.dumps({"cmd": cmd, "args": args})],
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
        if r.returncode != 0 or not (r.stdout or "").strip():
            return None
        parsed = json.loads(r.stdout.strip().splitlines()[-1])
        return parsed if isinstance(parsed, dict) else None
    except (OSError, ValueError, subprocess.TimeoutExpired) as exc:
        logger.debug("Rust RPC %s fallback to Python: %s", cmd, exc)
        return None


def screen_capture_granted() -> bool | None:
    """Return True/False on macOS via CoreGraphics, or None if unavailable."""
    if sys.platform != "darwin":
        return None
    try:
        cg = ctypes.cdll.LoadLibrary(
            "/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics"
        )
        fn = cg.CGPreflightScreenCaptureAccess
        fn.restype = ctypes.c_bool
        return bool(fn())
    except Exception:
        return None


def accessibility_granted() -> bool | None:
    """Return True/False on macOS via ApplicationServices, or None if unavailable."""
    if sys.platform != "darwin":
        return None
    try:
        app_svc = ctypes.cdll.LoadLibrary(
            "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices"
        )
        fn = app_svc.AXIsProcessTrusted
        fn.restype = ctypes.c_bool
        return bool(fn())
    except Exception:
        return None


def check_permissions() -> dict[str, Any]:
    """Check macOS TCC permissions and return structured state + Settings deep links."""
    if sys.platform != "darwin":
        return {"platform": sys.platform, "permissions": []}
    ax = accessibility_granted()
    screen = screen_capture_granted()
    auto_ok, auto_err = _osascript(
        'tell application "System Events" to get name of first process', timeout=5
    )
    fda_ok = False
    try:
        next(os.scandir(_HOME / "Library" / "Safari"), None)
        fda_ok = True
    except OSError:
        fda_ok = False
    perms = [
        {
            "id": "accessibility",
            "label": "Accessibility",
            "granted": bool(ax),
            "settings_url": PRIVACY_URLS["accessibility"],
            "hint": "System Settings → Privacy & Security → Accessibility (Pilot Mode, clicking, typing, window focus).",
        },
        {
            "id": "screen_recording",
            "label": "Screen Recording",
            "granted": bool(screen),
            "settings_url": PRIVACY_URLS["screen_recording"],
            "hint": "System Settings → Privacy & Security → Screen Recording (read_screen, OCR, Vision screenshots).",
        },
        {
            "id": "automation",
            "label": "Automation",
            "granted": bool(auto_ok),
            "detail": "" if auto_ok else auto_err[:160],
            "settings_url": PRIVACY_URLS["automation"],
            "hint": "System Settings → Privacy & Security → Automation (System Events, Mail, Calendar, Reminders, Notes).",
        },
        {
            "id": "full_disk_access",
            "label": "Full Disk Access (optional)",
            "granted": fda_ok,
            "settings_url": PRIVACY_URLS["full_disk_access"],
            "hint": "System Settings → Privacy & Security → Full Disk Access (only for protected folders).",
        },
    ]
    return {"platform": "darwin", "permissions": perms}


def open_permission_pane(pane: str) -> str:
    url = PRIVACY_URLS.get(pane)
    if not url:
        raise ValueError(
            f"Unknown permission pane {pane!r}; choose from {sorted(PRIVACY_URLS)}"
        )
    if sys.platform != "darwin":
        return f"Not on macOS ({sys.platform}); cannot open {url}"
    subprocess.run(["/usr/bin/open", url], check=False, timeout=5)
    return f"Opened macOS Privacy pane for {pane} ({url})."


def _list_windows() -> list[dict[str, Any]]:
    try:
        import Quartz

        raw = Quartz.CGWindowListCopyWindowInfo(
            Quartz.kCGWindowListOptionOnScreenOnly
            | Quartz.kCGWindowListExcludeDesktopElements,
            Quartz.kCGNullWindowID,
        )
        out = []
        for w in raw or []:
            if w.get("kCGWindowLayer", 0) != 0:
                continue
            b = w.get("kCGWindowBounds") or {}
            if b.get("Width", 0) < 50 or b.get("Height", 0) < 50:
                continue
            out.append(
                {
                    "pid": w.get("kCGWindowOwnerPID"),
                    "app": w.get("kCGWindowOwnerName", ""),
                    "title": w.get("kCGWindowName", ""),
                    "bounds": {
                        "x": int(b.get("X", 0)),
                        "y": int(b.get("Y", 0)),
                        "w": int(b.get("Width", 0)),
                        "h": int(b.get("Height", 0)),
                    },
                }
            )
        return out
    except Exception:
        ok, text = _osascript(
            'tell application "System Events" to get name of every process whose background only is false'
        )
        if not ok:
            return []
        return [{"app": a.strip(), "title": ""} for a in text.split(",") if a.strip()]


def _get_brightness() -> int | None:
    try:
        ds = ctypes.cdll.LoadLibrary(
            "/System/Library/PrivateFrameworks/DisplayServices.framework/DisplayServices"
        )
        val = ctypes.c_float(0.0)
        if ds.DisplayServicesGetBrightness(1, ctypes.byref(val)) == 0:
            return round(val.value * 100)
    except Exception:
        pass
    return None


def _set_brightness(level: int) -> tuple[bool, str]:
    level = max(0, min(int(level), 100))
    try:
        ds = ctypes.cdll.LoadLibrary(
            "/System/Library/PrivateFrameworks/DisplayServices.framework/DisplayServices"
        )
        rc = ds.DisplayServicesSetBrightness(1, ctypes.c_float(level / 100.0))
        if rc == 0:
            return True, f"Brightness set to {level}%."
    except Exception:
        pass
    if shutil.which("brightness"):
        r = subprocess.run(
            ["brightness", f"{level / 100.0:.2f}"],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        if r.returncode == 0:
            return True, f"Brightness set to {level}%."
    return (
        False,
        "Could not set display brightness on this display (external displays may require DDC/MonitorControl).",
    )


def _system_status() -> dict[str, Any]:
    ok_vol, vol_out = _osascript("output volume of (get volume settings)")
    ok_muted, muted_out = _osascript("output muted of (get volume settings)")
    ok_dm, dm_out = _osascript(
        'tell application "System Events" to get dark mode of appearance preferences'
    )
    wifi_r = subprocess.run(
        ["/usr/sbin/networksetup", "-getairportpower", "en0"],
        capture_output=True,
        text=True,
        timeout=5,
        check=False,
    )
    return {
        "volume": int(vol_out) if ok_vol and vol_out.isdigit() else None,
        "muted": muted_out == "true" if ok_muted else None,
        "brightness": _get_brightness(),
        "dark_mode": dm_out == "true" if ok_dm else None,
        "wifi": (wifi_r.stdout or wifi_r.stderr).strip(),
    }


def _confirm(
    action_type: str, say: str, action: str, args: dict[str, Any]
) -> dict[str, Any]:
    _queue_approval(action_type, say, {"action": action, "args": args})
    return {"confirm": say, "action": action, "args": args}


def run(name: str, args: dict[str, Any], said: str = "") -> Any:
    if sys.platform != "darwin":
        return f"{name} is only available on macOS."

    if name == "macos_permissions":
        pane = str(args.get("open_pane") or "").strip().lower()
        if pane:
            return open_permission_pane(pane)
        return check_permissions()

    if name == "macos_windows":
        action = str(args.get("action") or "list").strip().lower()
        app = str(args.get("app") or "").strip()
        if action == "list":
            return {"untrusted": "on-screen windows", "data": _list_windows()}
        if not app:
            return "Specify an app name."
        if action == "focus":
            ok, out = _osascript(f'tell application "{_esc_as(app)}" to activate')
            return f"Focused {app}." if ok else f"Could not focus {app}: {out}"
        if action == "quit":
            ok, out = _osascript(f'tell application "{_esc_as(app)}" to quit')
            return f"Quit {app}." if ok else f"Could not quit {app}: {out}"
        if action == "force_quit":
            return _confirm(
                "force_quit",
                f"Force-quit {app}? Unsaved work may be lost. Say yes to confirm or cancel.",
                "force_quit",
                {"app": app},
            )
        return f"Unknown macos_windows action: {action}"

    if name == "macos_system":
        action = str(args.get("action") or "get_status").strip().lower()
        if action == "get_status":
            return _system_status()
        if action == "get_volume":
            ok, out = _osascript("output volume of (get volume settings)")
            return f"Volume is {out}%." if ok else f"Could not read volume: {out}"
        if action == "set_volume":
            level = max(0, min(int(args.get("level") or 0), 100))
            ok, out = _osascript(
                f"set volume output volume {level} without output muted"
            )
            return f"Volume set to {level}%." if ok else f"Could not set volume: {out}"
        if action == "get_brightness":
            b = _get_brightness()
            return (
                f"Brightness is {b}%." if b is not None else "Brightness unavailable."
            )
        if action == "set_brightness":
            _, msg = _set_brightness(int(args.get("level") or 50))
            return msg
        if action == "set_dark_mode":
            on = "true" if args.get("enabled") else "false"
            ok, out = _osascript(
                f'tell application "System Events" to set dark mode of appearance preferences to {on}'
            )
            return (
                f"Dark Mode {'on' if args.get('enabled') else 'off'}."
                if ok
                else f"Failed: {out}"
            )
        if action == "set_wifi":
            state = "on" if args.get("enabled") else "off"
            r = subprocess.run(
                ["/usr/sbin/networksetup", "-setairportpower", "en0", state],
                capture_output=True,
                text=True,
                timeout=8,
                check=False,
            )
            return (
                f"Wi-Fi {state}."
                if r.returncode == 0
                else f"Wi-Fi error: {(r.stderr or r.stdout).strip()}"
            )
        if action == "set_focus_mode":
            shortcut = str(args.get("name") or "Do Not Disturb").strip()
            r = subprocess.run(
                ["/usr/bin/shortcuts", "run", shortcut],
                capture_output=True,
                text=True,
                timeout=10,
                check=False,
            )
            if r.returncode == 0:
                return f"Ran Focus shortcut '{shortcut}'."
            return f"Could not run Focus shortcut '{shortcut}': {(r.stderr or r.stdout).strip()}"
        return f"Unknown macos_system action: {action}"

    if name == "macos_files":
        action = str(args.get("action") or "list").strip().lower()
        target = resolve_sandboxed_path(
            str(args.get("path") or ""), allow_read_only=(action in ("list", "read"))
        )
        if action == "list":
            if not target.is_dir():
                return f"Not a directory: {target}"
            entries = sorted(p.name for p in target.iterdir() if not _is_secret_path(p))
            return {"untrusted": f"directory {target.name}", "data": entries[:200]}
        if action == "read":
            if not target.is_file():
                return f"File not found: {target}"
            text = target.read_text(encoding="utf-8", errors="replace")[:16000]
            return {"untrusted": f"file {target.name}", "data": text}
        if action == "write":
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(str(args.get("content") or ""), encoding="utf-8")
            return f"Wrote {target} ({target.stat().st_size} bytes)."
        if action == "mkdir":
            target.mkdir(parents=True, exist_ok=True)
            return f"Created directory {target}."
        if action == "delete":
            if not target.exists():
                return f"Not found: {target}"
            return _confirm(
                "file_delete",
                f"Delete {target}? Say yes to confirm or cancel.",
                "file_delete",
                {"path": str(target)},
            )
        return f"Unknown macos_files action: {action}"

    if name == "macos_shell":
        cmd = str(args.get("command") or "").strip()
        if not cmd:
            return "Empty command."
        cwd_raw = str(args.get("cwd") or "").strip()
        if cwd_raw:
            workdir = resolve_sandboxed_path(cwd_raw)
        else:
            workdir = _HOME / ".openjarvis" / "workspace"
            workdir.mkdir(parents=True, exist_ok=True)
        if shell_requires_confirmation(cmd):
            return _confirm(
                "sudo_or_destructive_shell",
                f"Run destructive/privileged command '{cmd}' in {workdir}? Say yes to confirm or cancel.",
                "shell_exec",
                {"command": cmd, "cwd": str(workdir)},
            )
        r = subprocess.run(
            ["/bin/zsh", "-lc", cmd],
            cwd=str(workdir),
            capture_output=True,
            text=True,
            timeout=20,
            check=False,
        )
        return {
            "untrusted": "shell output",
            "data": {
                "exit_code": r.returncode,
                "stdout": (r.stdout or "")[:8000],
                "stderr": (r.stderr or "")[:4000],
            },
        }

    if name == "macos_mail":
        action = str(args.get("action") or "unread").strip().lower()
        if action in ("unread", "list"):
            limit = max(1, min(int(args.get("limit") or 5), 20))
            script = (
                'tell application "Mail"\n'
                "set accts to name of accounts\n"
                "set msgs to messages of inbox\n"
                "set totalInbox to count of msgs\n"
                "set unreadInbox to unread count of inbox\n"
                f"set lim to {limit}\n"
                "if totalInbox < lim then set lim to totalInbox\n"
                "set out to {}\n"
                "repeat with i from 1 to lim\n"
                "set m to item i of msgs\n"
                'set end of out to (sender of m) & " | " & (subject of m)\n'
                "end repeat\n"
                'set AppleScript\'s text item delimiters to ", "\n'
                'return "accounts=" & (accts as text) & "; total=" & totalInbox & "; unread=" & unreadInbox & "; recent=" & (out as text)\n'
                "end tell"
            )
            ok, out = _osascript(script, timeout=15)
            return (
                {"untrusted": "Mail.app inbox", "data": out}
                if ok
                else f"Mail error: {out}"
            )
        if action == "draft":
            to = _esc_as(str(args.get("to") or ""))
            subj = _esc_as(str(args.get("subject") or ""))
            body = _esc_as(str(args.get("body") or ""))
            script = (
                'tell application "Mail"\n'
                f'set msg to make new outgoing message with properties {{subject:"{subj}", content:"{body}", visible:true}}\n'
                f'if "{to}" is not "" then tell msg to make new to recipient at end of to recipients with properties {{address:"{to}"}}\n'
                "activate\nend tell"
            )
            ok, out = _osascript(script, timeout=10)
            return "Opened draft in Mail.app." if ok else f"Mail error: {out}"
        if action == "send":
            to = str(args.get("to") or "").strip()
            subj = str(args.get("subject") or "").strip()
            body = str(args.get("body") or "").strip()
            if not to:
                return "Specify a recipient email address."
            return _confirm(
                "send_email",
                f"Send email via Mail.app to {to} with subject '{subj}'? Say yes to send or cancel.",
                "mail_send",
                {"to": to, "subject": subj, "body": body},
            )
        return f"Unknown macos_mail action: {action}"

    if name == "macos_calendar":
        action = str(args.get("action") or "list").strip().lower()
        if action == "list":
            script = (
                'tell application "Calendar"\n'
                "set calNames to name of calendars\n"
                "set nowDate to current date\n"
                "set endDate to nowDate + (30 * days)\n"
                "set out to {}\n"
                "repeat with c in calendars\n"
                "set evs to (events of c whose start date >= nowDate and start date <= endDate)\n"
                "repeat with e in evs\n"
                "if (count of out) >= 10 then exit repeat\n"
                'set end of out to (summary of e) & " @ " & (start date of e as string)\n'
                "end repeat\n"
                "if (count of out) >= 10 then exit repeat\n"
                "end repeat\n"
                'set AppleScript\'s text item delimiters to ", "\n'
                'return "calendars=" & (calNames as text) & "; events=" & (out as text)\n'
                "end tell"
            )
            ok, out = _osascript(script, timeout=15)
            return (
                {"untrusted": "Calendar.app", "data": out}
                if ok
                else f"Calendar error: {out}"
            )
        if action == "create":
            title = _esc_as(str(args.get("title") or "").strip())
            cal = _esc_as(str(args.get("calendar") or "Home").strip())
            mins = max(5, int(args.get("minutes") or 60))
            if not title:
                return "Specify an event title."
            script = (
                'tell application "Calendar"\n'
                f"set s to current date\nset e to s + ({mins} * minutes)\n"
                f'tell calendar "{cal}" to make new event with properties {{summary:"{title}", start date:s, end date:e}}\n'
                "end tell"
            )
            ok, out = _osascript(script, timeout=15)
            return (
                f"Created Calendar event '{title}'." if ok else f"Calendar error: {out}"
            )
        return f"Unknown macos_calendar action: {action}"

    if name == "macos_reminders":
        action = str(args.get("action") or "list").strip().lower()
        if action == "list":
            ok, out = _osascript(
                'tell application "Reminders" to get name of reminders whose completed is false',
                timeout=15,
            )
            return (
                {"untrusted": "Reminders.app", "data": out}
                if ok
                else f"Reminders error: {out}"
            )
        if action == "create":
            title = _esc_as(str(args.get("title") or "").strip())
            notes = _esc_as(str(args.get("notes") or "").strip())
            if not title:
                return "Specify a reminder title."
            ok, out = _osascript(
                f'tell application "Reminders" to make new reminder with properties {{name:"{title}", body:"{notes}"}}',
                timeout=10,
            )
            return f"Created reminder '{title}'." if ok else f"Reminders error: {out}"
        if action == "complete":
            title = _esc_as(str(args.get("title") or "").strip())
            ok, out = _osascript(
                f'tell application "Reminders" to set completed of (first reminder whose name is "{title}") to true',
                timeout=10,
            )
            return f"Completed reminder '{title}'." if ok else f"Reminders error: {out}"
        return f"Unknown macos_reminders action: {action}"

    if name == "macos_notes":
        action = str(args.get("action") or "list").strip().lower()
        if action == "list":
            script = (
                'tell application "Notes"\n'
                "set c to count of notes\n"
                'if c is 0 then return ""\n'
                "if c > 10 then set c to 10\n"
                "return name of notes 1 thru c\nend tell"
            )
            ok, out = _osascript(script, timeout=15)
            return (
                {"untrusted": "Notes.app", "data": out} if ok else f"Notes error: {out}"
            )
        if action == "search":
            q = _esc_as(str(args.get("query") or "").strip())
            ok, out = _osascript(
                f'tell application "Notes" to get name of notes whose name contains "{q}" or body contains "{q}"',
                timeout=15,
            )
            return (
                {"untrusted": "Notes.app", "data": out} if ok else f"Notes error: {out}"
            )
        if action == "create":
            title = _esc_as(str(args.get("title") or "Ultron Note").strip())
            body = _esc_as(str(args.get("body") or "").strip())
            ok, out = _osascript(
                f'tell application "Notes" to make new note at folder "Notes" with properties {{name:"{title}", body:"{body}"}}',
                timeout=10,
            )
            return f"Created note '{title}'." if ok else f"Notes error: {out}"
        return f"Unknown macos_notes action: {action}"

    return f"Unknown macOS bridge tool: {name}"


def execute(action: str, args: dict[str, Any]) -> str:
    """Execute a previously confirmed destructive macOS action."""
    if sys.platform != "darwin":
        return f"{action} is only available on macOS."

    if action == "file_delete":
        target = resolve_sandboxed_path(str(args.get("path") or ""))
        if not target.exists():
            return f"Already gone: {target}"
        if target.is_dir():
            shutil.rmtree(target)
        else:
            target.unlink()
        return f"Deleted {target}."

    if action == "force_quit":
        app = str(args.get("app") or "").strip()
        r = subprocess.run(
            ["/usr/bin/pkill", "-9", "-x", app],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        return (
            f"Force-quit {app}."
            if r.returncode == 0
            else f"Could not force-quit {app}: {(r.stderr or 'not running').strip()}"
        )

    if action == "shell_exec":
        cmd = str(args.get("command") or "").strip()
        cwd = resolve_sandboxed_path(
            str(args.get("cwd") or str(_HOME / ".openjarvis" / "workspace"))
        )
        r = subprocess.run(
            ["/bin/zsh", "-lc", cmd],
            cwd=str(cwd),
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
        return (r.stdout or r.stderr or f"Exited with code {r.returncode}").strip()[
            :2000
        ]

    if action == "mail_send":
        to = _esc_as(str(args.get("to") or ""))
        subj = _esc_as(str(args.get("subject") or ""))
        body = _esc_as(str(args.get("body") or ""))
        script = (
            'tell application "Mail"\n'
            f'set msg to make new outgoing message with properties {{subject:"{subj}", content:"{body}", visible:false}}\n'
            f'tell msg to make new to recipient at end of to recipients with properties {{address:"{to}"}}\n'
            "send msg\nend tell"
        )
        ok, out = _osascript(script, timeout=15)
        return f"Sent email to {to} via Mail.app." if ok else f"Mail send failed: {out}"

    return f"Unknown confirmed macOS action: {action}"
