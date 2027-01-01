"""Native macOS desktop control via Accessibility (AXUIElement) and Quartz CGEvents.

Mirrors the tool contract and safety gates of ``desktop_control.py`` on Windows:
- Finds clickable elements, text fields, headings, and window text using macOS
  Accessibility APIs (zero screenshots unless ``desktop_point`` / OCR is needed).
- Sends real mouse clicks, drags, scroll events, keyboard shortcuts, and Unicode
  text via Quartz ``CGEvent``.
- Never types into ``AXSecureTextField`` password fields, never sends a window
  screenshot when a password field is on screen, and asks confirmation before
  risky clicks, drags, or destructive key shortcuts (e.g. ``cmd+q``, ``cmd+w``).
"""

from __future__ import annotations

import base64
import ctypes
import io
import math
import os
import re
import subprocess
import tempfile
import time
from typing import Any, NamedTuple

from howard.server import screen_text

# macOS virtual keycodes (Carbon HIToolbox / Events.h)
_MAC_VK: dict[str, int] = {
    "a": 0,
    "s": 1,
    "d": 2,
    "f": 3,
    "h": 4,
    "g": 5,
    "z": 6,
    "x": 7,
    "c": 8,
    "v": 9,
    "b": 11,
    "q": 12,
    "w": 13,
    "e": 14,
    "r": 15,
    "y": 16,
    "t": 17,
    "1": 18,
    "2": 19,
    "3": 20,
    "4": 21,
    "6": 22,
    "5": 23,
    "=": 24,
    "9": 25,
    "7": 26,
    "-": 27,
    "8": 28,
    "0": 29,
    "]": 30,
    "o": 31,
    "u": 32,
    "[": 33,
    "i": 34,
    "p": 35,
    "enter": 36,
    "return": 36,
    "l": 37,
    "j": 38,
    "'": 39,
    "k": 40,
    ";": 41,
    "\\": 42,
    ",": 43,
    "/": 44,
    "n": 45,
    "m": 46,
    ".": 47,
    "tab": 48,
    "space": 49,
    "`": 50,
    "backspace": 51,
    "esc": 53,
    "escape": 53,
    "f1": 122,
    "f2": 120,
    "f3": 99,
    "f4": 118,
    "f5": 96,
    "f6": 97,
    "f7": 98,
    "f8": 100,
    "f9": 101,
    "f10": 109,
    "f11": 103,
    "f12": 111,
    "home": 115,
    "pageup": 116,
    "delete": 117,
    "del": 117,
    "end": 119,
    "pagedown": 121,
    "left": 123,
    "right": 124,
    "down": 125,
    "up": 126,
}

_MAC_MOD_NAMES = {
    "cmd": "cmd",
    "command": "cmd",
    "meta": "cmd",
    "super": "cmd",
    "win": "cmd",
    "ctrl": "ctrl",
    "control": "ctrl",
    "alt": "alt",
    "option": "alt",
    "opt": "alt",
    "shift": "shift",
}

_MOD_ORDER = ("ctrl", "shift", "alt", "cmd")

_MAC_RISKY_KEYS = {
    "cmd+q",
    "cmd+w",
    "shift+cmd+w",
    "cmd+backspace",
    "cmd+delete",
    "alt+f4",
    "ctrl+w",
    "ctrl+shift+w",
    "shift+delete",
    "delete",
    "ctrl+shift+delete",
    "ctrl+alt+delete",
    "ctrl+cmd+q",
}

_SUBMIT_KEYS = {
    "enter",
    "return",
    "cmd+enter",
    "cmd+return",
    "ctrl+enter",
    "ctrl+return",
}

_RISKY = re.compile(
    r"\b(delete|remove|erase|format|uninstall|install|send|post|publish|submit|buy|pay|purchase|order|"
    r"transfer|empty trash|empty recycle|reset|sign out|log ?out|shut ?down|restart|turn off|allow|grant|accept|agree)\b"
    r"|^close( tab| window)?$",
    re.I,
)
_OUTBOUND = re.compile(
    r"\b(send|post|publish|submit|reply|tweet|comment|share|buy|pay|purchase|"
    r"place order|checkout|check out|transfer)\b",
    re.I,
)
_SEARCH_BOX = re.compile(r"search|address|find|filter|url|go to", re.I)
_DROP_RISKY = re.compile(r"\b(recycle bin|trash|bin)\b", re.I)
_TEXT_BOXES = {"Edit", "Document", "ComboBox"}

_CLICKABLE_ROLES = {
    "AXButton": "Button",
    "AXLink": "Hyperlink",
    "AXMenuItem": "MenuItem",
    "AXMenuButton": "MenuItem",
    "AXMenuBarItem": "MenuItem",
    "AXTab": "TabItem",
    "AXRadioButton": "RadioButton",
    "AXCheckBox": "CheckBox",
    "AXTextField": "Edit",
    "AXTextArea": "Document",
    "AXComboBox": "ComboBox",
    "AXPopUpButton": "ComboBox",
    "AXRow": "ListItem",
    "AXOutlineRow": "TreeItem",
    "AXDisclosureTriangle": "Button",
    "AXIncrementor": "Button",
    "AXSlider": "Slider",
}

_MAC_BROWSERS = (
    "microsoft edge",
    "google chrome",
    "brave browser",
    "arc",
    "chromium",
    "firefox",
    "safari",
)

_MAC_ALIASES = {
    "edge": "microsoft edge",
    "microsoft edge": "microsoft edge",
    "chrome": "google chrome",
    "google chrome": "google chrome",
    "brave": "brave browser",
    "safari": "safari",
    "files": "finder",
    "file explorer": "finder",
    "explorer": "finder",
    "finder": "finder",
    "settings": "system settings",
    "system settings": "system settings",
    "vs code": "visual studio code",
    "vscode": "visual studio code",
    "code": "visual studio code",
    "calculator": "calculator",
    "calc": "calculator",
    "notepad": "textedit",
    "notes": "notes",
    "terminal": "terminal",
    "activity monitor": "activity monitor",
    "task manager": "activity monitor",
}

_POINT = (
    "Small numbered red tags mark the clickable things in this screenshot of a window. "
    'Which tag number is on: "{t}"? Reply with only the number, or NONE if it isn\'t there.'
)
_CHANGED = "The window changed since I asked, so I did nothing. Ask me again."

_ax_state: dict[str, Any] = {}
_CACHE: dict[int, tuple[float, list[_El]]] = {}
_SHOWN: dict[int, list[_El]] = {}
_TTL_S = 15.0


class _El(NamedTuple):
    name: str
    type: str
    x: int
    y: int
    password: bool
    w: int = 0
    h: int = 0


class _Point(ctypes.Structure):
    _fields_ = [("x", ctypes.c_double), ("y", ctypes.c_double)]


class _Size(ctypes.Structure):
    _fields_ = [("w", ctypes.c_double), ("h", ctypes.c_double)]


class _MacWin:
    """Lightweight handle for a macOS application window."""

    def __init__(
        self,
        pid: int,
        app_name: str,
        title: str,
        ax_win: Any,
        box: tuple[int, int, int, int],
        is_browser: bool = False,
    ) -> None:
        self.pid = pid
        self.app_name = app_name
        self.Name = title or app_name
        self.ax_win = ax_win
        self.box = box
        self.is_browser = is_browser
        self.NativeWindowHandle = pid


def _ax() -> dict[str, Any]:
    """Lazily load ApplicationServices AXUIElement bindings via PyObjC + ctypes."""
    if _ax_state:
        return _ax_state
    import objc

    bundle = objc.loadBundle(
        "ApplicationServices",
        _ax_state,
        bundle_path="/System/Library/Frameworks/ApplicationServices.framework",
        scan_classes=False,
    )
    objc.loadBundleFunctions(
        bundle,
        _ax_state,
        [
            ("AXIsProcessTrusted", b"Z"),
            ("AXUIElementCreateApplication", b"@i"),
            ("AXUIElementCopyAttributeValue", b"i@@o^@"),
            ("AXUIElementSetAttributeValue", b"i@@@"),
        ],
    )
    lib = ctypes.CDLL(
        "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices"
    )
    lib.AXValueGetValue.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_void_p]
    lib.AXValueGetValue.restype = ctypes.c_bool
    _ax_state["_objc"] = objc
    _ax_state["_AXValueGetValue"] = lib.AXValueGetValue
    return _ax_state


def _ax_attr(el: Any, name: str) -> Any:
    try:
        err, val = _ax()["AXUIElementCopyAttributeValue"](el, name, None)
        return val if err == 0 else None
    except Exception:
        return None


def _ax_frame(el: Any) -> tuple[int, int, int, int] | None:
    ax = _ax()
    pos_val = _ax_attr(el, "AXPosition")
    sz_val = _ax_attr(el, "AXSize")
    if pos_val is None or sz_val is None:
        return None
    pt, sz = _Point(), _Size()
    objc = ax["_objc"]
    fn = ax["_AXValueGetValue"]
    ok_p = fn(objc.pyobjc_id(pos_val), 1, ctypes.byref(pt))
    ok_s = fn(objc.pyobjc_id(sz_val), 2, ctypes.byref(sz))
    if not (ok_p and ok_s) or sz.w <= 0 or sz.h <= 0:
        return None
    return (
        int(round(pt.x)),
        int(round(pt.y)),
        int(round(pt.x + sz.w)),
        int(round(pt.y + sz.h)),
    )


def _ax_str(el: Any, *attrs: str) -> str:
    for a in attrs:
        v = _ax_attr(el, a)
        if v is not None:
            s = str(v).strip()
            if s:
                return s
    return ""


def _ax_is_password(el: Any, role: str) -> bool:
    if role == "AXSecureTextField":
        return True
    subrole = _ax_attr(el, "AXSubrole")
    return bool(subrole and str(subrole) == "AXSecureTextField")


def is_trusted() -> bool:
    """True if this process has macOS Accessibility permission."""
    try:
        return bool(_ax()["AXIsProcessTrusted"]())
    except Exception:
        return False


def cursor_pos() -> tuple[int, int]:
    import Quartz

    ev = Quartz.CGEventCreate(None)
    if ev is None:
        return 0, 0
    pt = Quartz.CGEventGetLocation(ev)
    return int(round(pt.x)), int(round(pt.y))


def esc_down() -> bool:
    import Quartz

    return bool(
        Quartz.CGEventSourceKeyState(Quartz.kCGEventSourceStateHIDSystemState, 53)
    )


def _risky_combo(combo: str) -> bool:
    keys = [
        _MAC_MOD_NAMES.get(k.strip().lower(), k.strip().lower())
        for k in combo.split("+")
        if k.strip()
    ]
    mods = sorted((k for k in keys if k in _MOD_ORDER), key=_MOD_ORDER.index)
    rest = [k for k in keys if k not in _MOD_ORDER]
    norm = "+".join(mods + rest)
    return norm in _MAC_RISKY_KEYS


def _halt() -> bool:
    from howard.server import desktop_control as dc

    return dc.HALT()


def _glide(x: int, y: int) -> None:
    import Quartz

    from howard.cursor_render import flight
    from howard.server import desktop_control as dc

    p0 = cursor_pos()
    ms = 250 + min(200, math.dist(p0, (x, y)) / 5)
    dc.CURSOR["state"] = "flying"
    steps = 30
    for i in range(1, steps + 1):
        if _halt():
            return
        px, py = flight(p0, (x, y), i / steps)
        dc.CURSOR.update(x=px, y=py)
        ev = Quartz.CGEventCreateMouseEvent(
            None, Quartz.kCGEventMouseMoved, (px, py), Quartz.kCGMouseButtonLeft
        )
        Quartz.CGEventPost(Quartz.kCGHIDEventTap, ev)
        time.sleep(ms / 1000 / steps)


def click_at(x: int, y: int, *, double: bool = False, right: bool = False) -> None:
    import Quartz

    from howard.server import desktop_control as dc

    if dc.GLIDE:
        _glide(int(x), int(y))
        if _halt():
            return
        dc.CURSOR.update(x=x, y=y, state="click", click_t=time.time())
    move = Quartz.CGEventCreateMouseEvent(
        None, Quartz.kCGEventMouseMoved, (float(x), float(y)), Quartz.kCGMouseButtonLeft
    )
    Quartz.CGEventPost(Quartz.kCGHIDEventTap, move)
    time.sleep(0.05)
    down_t, up_t, btn = (
        (
            Quartz.kCGEventRightMouseDown,
            Quartz.kCGEventRightMouseUp,
            Quartz.kCGMouseButtonRight,
        )
        if right
        else (
            Quartz.kCGEventLeftMouseDown,
            Quartz.kCGEventLeftMouseUp,
            Quartz.kCGMouseButtonLeft,
        )
    )
    for click_n in range(1, 3 if double else 2):
        ev_down = Quartz.CGEventCreateMouseEvent(None, down_t, (float(x), float(y)), btn)
        ev_up = Quartz.CGEventCreateMouseEvent(None, up_t, (float(x), float(y)), btn)
        if double:
            Quartz.CGEventSetIntegerValueField(
                ev_down, Quartz.kCGMouseEventClickState, click_n
            )
            Quartz.CGEventSetIntegerValueField(
                ev_up, Quartz.kCGMouseEventClickState, click_n
            )
        Quartz.CGEventPost(Quartz.kCGHIDEventTap, ev_down)
        Quartz.CGEventPost(Quartz.kCGHIDEventTap, ev_up)
        time.sleep(0.05)


def scroll(x: int, y: int, direction: str, steps: int) -> None:
    import Quartz

    move = Quartz.CGEventCreateMouseEvent(
        None, Quartz.kCGEventMouseMoved, (float(x), float(y)), Quartz.kCGMouseButtonLeft
    )
    Quartz.CGEventPost(Quartz.kCGHIDEventTap, move)
    time.sleep(0.05)
    dy = 3 if direction == "up" else -3 if direction == "down" else 0
    dx = 3 if direction == "left" else -3 if direction == "right" else 0
    for _ in range(steps):
        if _halt():
            return
        if dx:
            ev = Quartz.CGEventCreateScrollWheelEvent(
                None, Quartz.kCGScrollEventUnitLine, 2, dy, dx
            )
        else:
            ev = Quartz.CGEventCreateScrollWheelEvent(
                None, Quartz.kCGScrollEventUnitLine, 1, dy
            )
        Quartz.CGEventPost(Quartz.kCGHIDEventTap, ev)
        time.sleep(0.05)


def drag(start: tuple[int, int], end: tuple[int, int]) -> None:
    import Quartz

    sx, sy = float(start[0]), float(start[1])
    ex, ey = float(end[0]), float(end[1])
    move = Quartz.CGEventCreateMouseEvent(
        None, Quartz.kCGEventMouseMoved, (sx, sy), Quartz.kCGMouseButtonLeft
    )
    Quartz.CGEventPost(Quartz.kCGHIDEventTap, move)
    time.sleep(0.08)
    down = Quartz.CGEventCreateMouseEvent(
        None, Quartz.kCGEventLeftMouseDown, (sx, sy), Quartz.kCGMouseButtonLeft
    )
    Quartz.CGEventPost(Quartz.kCGHIDEventTap, down)
    try:
        for i in range(1, 21):
            if _halt():
                return
            px = sx + (ex - sx) * i / 20
            py = sy + (ey - sy) * i / 20
            ev = Quartz.CGEventCreateMouseEvent(
                None,
                Quartz.kCGEventLeftMouseDragged,
                (px, py),
                Quartz.kCGMouseButtonLeft,
            )
            Quartz.CGEventPost(Quartz.kCGHIDEventTap, ev)
            time.sleep(0.02)
        time.sleep(0.08)
    finally:
        up = Quartz.CGEventCreateMouseEvent(
            None, Quartz.kCGEventLeftMouseUp, (ex, ey), Quartz.kCGMouseButtonLeft
        )
        Quartz.CGEventPost(Quartz.kCGHIDEventTap, up)


def press(combo: str) -> None:
    import Quartz

    flag_map = {
        "cmd": Quartz.kCGEventFlagMaskCommand,
        "ctrl": Quartz.kCGEventFlagMaskControl,
        "alt": Quartz.kCGEventFlagMaskAlternate,
        "shift": Quartz.kCGEventFlagMaskShift,
    }
    raw_keys = [k.strip().lower() for k in combo.split("+") if k.strip()]
    flags = 0
    key_code: int | None = None
    for k in raw_keys:
        mod = _MAC_MOD_NAMES.get(k)
        if mod in flag_map:
            flags |= flag_map[mod]
        elif k in _MAC_VK:
            key_code = _MAC_VK[k]
        else:
            raise ValueError(f"Unknown key: {k}")
    if _halt() or key_code is None:
        return
    down = Quartz.CGEventCreateKeyboardEvent(None, key_code, True)
    up = Quartz.CGEventCreateKeyboardEvent(None, key_code, False)
    if flags:
        Quartz.CGEventSetFlags(down, flags)
        Quartz.CGEventSetFlags(up, flags)
    Quartz.CGEventPost(Quartz.kCGHIDEventTap, down)
    time.sleep(0.02)
    Quartz.CGEventPost(Quartz.kCGHIDEventTap, up)


def type_text(text: str, newline: str = "enter") -> None:
    import Quartz

    from howard.server import desktop_control as dc

    for ch in text:
        if _halt():
            return
        if dc.GLIDE:
            dc.CURSOR.update(state="typing", typed=dc.CURSOR["typed"] + ch)
        if ch == "\n":
            press(newline)
            continue
        down = Quartz.CGEventCreateKeyboardEvent(None, 0, True)
        up = Quartz.CGEventCreateKeyboardEvent(None, 0, False)
        Quartz.CGEventKeyboardSetUnicodeString(down, len(ch), ch)
        Quartz.CGEventKeyboardSetUnicodeString(up, len(ch), ch)
        Quartz.CGEventPost(Quartz.kCGHIDEventTap, down)
        Quartz.CGEventPost(Quartz.kCGHIDEventTap, up)
        time.sleep(0.02)


def _running_apps() -> list[Any]:
    import AppKit

    return [
        app
        for app in AppKit.NSWorkspace.sharedWorkspace().runningApplications()
        if app.activationPolicy() == AppKit.NSApplicationActivationPolicyRegular
    ]


def _ours(app: Any) -> bool:
    name = (app.localizedName() or "").strip()
    return name == "Howard" or app.processIdentifier() == os.getpid()


def focus(pid: int) -> bool:
    import AppKit

    target = AppKit.NSRunningApplication.runningApplicationWithProcessIdentifier_(pid)
    if target is None:
        return False
    ok = bool(
        target.activateWithOptions_(AppKit.NSApplicationActivateIgnoringOtherApps)
    )
    time.sleep(0.15)
    return ok


def _enable_ax(app_ref: Any) -> None:
    try:
        _ax()["AXUIElementSetAttributeValue"](app_ref, "AXEnhancedUserInterface", True)
    except Exception:
        pass


def _find_running(want: str, min_rank: int = 1) -> Any | None:
    apps = [a for a in _running_apps() if not _ours(a)]
    if not want or want in {"active", "current", "this"}:
        import AppKit

        front = AppKit.NSWorkspace.sharedWorkspace().frontmostApplication()
        if front and not _ours(front):
            return front
        return apps[0] if apps else None

    if want in {"edge", "microsoft edge"}:
        for b in _MAC_BROWSERS:
            for a in apps:
                if (a.localizedName() or "").lower() == b:
                    return a

    alias = _MAC_ALIASES.get(want, want)
    best: tuple[int, Any] | None = None
    for a in apps:
        name = (a.localizedName() or "").lower()
        rank = (
            4
            if name == alias
            else 3
            if name == want
            else 2
            if alias and alias in name
            else 1
            if want in name
            else 0
        )
        if rank >= min_rank and (best is None or rank > best[0]):
            best = (rank, a)
    return best[1] if best else None


def find_window(want: str, alias: str = "", min_rank: int = 1) -> int | None:
    app = _find_running((want or alias).lower().strip(), min_rank=min_rank)
    return int(app.processIdentifier()) if app is not None else None


def app_window(app: str) -> int | None:
    want = app.lower().strip()
    return find_window(want, min_rank=2) if want else None


def _make_win(app: Any) -> _MacWin | None:
    pid = int(app.processIdentifier())
    name = (app.localizedName() or "").strip()
    app_ref = _ax()["AXUIElementCreateApplication"](pid)
    _enable_ax(app_ref)
    ax_win = (
        _ax_attr(app_ref, "AXFocusedWindow")
        or _ax_attr(app_ref, "AXMainWindow")
        or ((_ax_attr(app_ref, "AXWindows") or [None])[0])
    )
    if ax_win is None:
        return None
    title = _ax_str(ax_win, "AXTitle", "AXDescription") or name
    box = _ax_frame(ax_win) or (0, 0, 1280, 800)
    is_browser = name.lower() in _MAC_BROWSERS
    return _MacWin(pid, name, title, ax_win, box, is_browser=is_browser)


def window(app: str) -> _MacWin | None:
    found = _find_running((app or "").lower().strip())
    return _make_win(found) if found is not None else None


def snapshot(
    win: _MacWin, fresh: bool = False, unnamed: bool = False
) -> list[_El]:
    now = time.monotonic()
    hit = _CACHE.get(win.pid)
    if hit and not fresh and not unnamed and now - hit[0] < _TTL_S:
        return hit[1]
    bx0, by0, bx1, by1 = win.box
    els: list[_El] = []
    stack: list[Any] = [win.ax_win]
    seen_count = 0
    while stack and len(els) < 400 and seen_count < 1200:
        node = stack.pop()
        seen_count += 1
        role = _ax_str(node, "AXRole")
        subrole = _ax_str(node, "AXSubrole")
        password = role == "AXSecureTextField" or subrole == "AXSecureTextField"
        label = _ax_str(node, "AXTitle", "AXDescription", "AXValue")
        kind = _CLICKABLE_ROLES.get(role, "")
        heading = role == "AXHeading"
        frame = _ax_frame(node)
        on_screen = False
        if frame is not None:
            cx, cy = (frame[0] + frame[2]) // 2, (frame[1] + frame[3]) // 2
            on_screen = bx0 <= cx <= bx1 and by0 <= cy <= by1
        if (
            on_screen
            and frame is not None
            and (password or kind or heading)
            and (label or password or (unnamed and kind))
        ):
            el = _El(
                label[:100] if not password else "",
                "Heading" if heading else ("Edit" if password else kind),
                (frame[0] + frame[2]) // 2,
                (frame[1] + frame[3]) // 2,
                password,
                frame[2] - frame[0],
                frame[3] - frame[1],
            )
            if not label or not (els and els[-1].name == el.name):
                els.append(el)
        kids = _ax_attr(node, "AXVisibleChildren") or _ax_attr(node, "AXChildren")
        if kids:
            for k in reversed(list(kids)):
                stack.append(k)
    if not unnamed:
        _CACHE[win.pid] = (now, els)
    return els


def texts(win: _MacWin, limit: int = 15) -> list[str]:
    if win.is_browser:
        return []
    out: list[str] = []
    stack: list[tuple[Any, int]] = [(win.ax_win, 0)]
    seen = 0
    while stack and seen < 400 and len(out) < limit:
        node, depth = stack.pop()
        seen += 1
        role = _ax_str(node, "AXRole")
        if role == "AXStaticText":
            val = _ax_str(node, "AXValue", "AXTitle")
            if val and len(val) <= 120 and any(ch.isalnum() for ch in val) and val not in out:
                out.append(val)
        if depth < 12:
            kids = _ax_attr(node, "AXChildren")
            if kids:
                for k in reversed(list(kids)):
                    stack.append((k, depth + 1))
    return out


def switch_to_tab(site: str) -> bool:
    name = site.lower().removeprefix("www.").split(".")[0]
    if len(name) < 3:
        return False
    for a in _running_apps():
        if _ours(a) or (a.localizedName() or "").lower() not in _MAC_BROWSERS:
            continue
        win = _make_win(a)
        if win is None:
            continue
        for el in snapshot(win, fresh=True):
            if el.type == "TabItem" and name in el.name.lower():
                focus(win.pid)
                click_at(el.x, el.y)
                return True
    return False


def shown_name(app: str, n: Any) -> str:
    win = window(app)
    shown = _SHOWN.get(win.pid, []) if win else []
    return shown[n - 1].name if isinstance(n, int) and 1 <= n <= len(shown) else ""


def _picture(win: _MacWin) -> tuple[Any, tuple[int, int, int, int]] | None:
    from PIL import Image, ImageGrab

    x0, y0, x1, y1 = win.box
    if not focus(win.pid) or x1 <= x0 or y1 <= y0:
        return None
    time.sleep(0.25)
    try:
        return ImageGrab.grab(bbox=win.box).convert("RGB"), win.box
    except OSError:
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "win.png")
            r = subprocess.run(
                ["screencapture", "-x", "-R", f"{x0},{y0},{x1 - x0},{y1 - y0}", path],
                capture_output=True,
                timeout=15,
                check=False,
            )
            if r.returncode != 0 or not os.path.exists(path):
                return None
            with Image.open(path) as im:
                return im.convert("RGB"), win.box


def _read(win: _MacWin) -> tuple[list[list[list]] | None, int, int]:
    shot = _picture(win)
    if shot is None:
        return None, 0, 0
    img, box = shot
    return screen_text.ocr(img), box[0], box[1]


def _locate(win: _MacWin, target: str) -> tuple[int, int] | None:
    from PIL import ImageDraw, ImageFont

    from howard.server import vision_mode

    marks = [e for e in snapshot(win, fresh=True, unnamed=True) if e.type != "Heading"][:150]
    if not marks:
        return None
    shot = _picture(win)
    if shot is None:
        return None
    img, box = shot
    draw, font = ImageDraw.Draw(img), ImageFont.load_default(size=15)
    for n, e in enumerate(marks, 1):
        x, y = e.x - e.w // 2 - box[0], e.y - e.h // 2 - box[1]
        tw = draw.textlength(str(n), font=font)
        draw.rectangle((x, y, x + tw + 4, y + 16), fill=(220, 0, 0))
        draw.text((x + 2, y), str(n), fill="white", font=font)
    k = min(1.0, 1600 / img.width)
    if k < 1:
        img = img.resize((round(img.width * k), round(img.height * k)))
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=85)
    said = vision_mode.look(
        base64.b64encode(buf.getvalue()).decode(),
        target,
        prompt=_POINT.format(t=target),
        local=False,
        prefer="nano-omni",
    )
    m = re.search(r"\d+", said or "")
    if not m or not 1 <= int(m[0]) <= len(marks):
        return None
    hit = marks[int(m[0]) - 1]
    return hit.x, hit.y


def _spot(
    win: _MacWin, target: str, nth: Any = None, arg: str = "nth", read: Any = None
) -> Any:
    lines, left, top = read or _read(win)
    lines = lines or []
    hits = screen_text.find(lines, target)
    if hits:
        if isinstance(nth, int) and 1 <= nth <= len(hits):
            hits = [hits[nth - 1]]
        if len(hits) > 1:
            return {
                "untrusted": "the window",
                "data": {
                    "problem": f"“{target}” is written {len(hits)} times. Call again with {arg}.",
                    "lines, top to bottom": [h[2][:60] for h in hits],
                },
            }
        x, y, line = hits[0]
        return left + x, top + y, line
    if any(e.password for e in snapshot(win, fresh=True)) or screen_text.asks_for_secret(
        lines
    ):
        return "A password field is on screen, so I won't send a picture of it. Click it yourself."
    at = _locate(win, target)
    if at is None:
        return f"I looked but couldn't see “{target}” in {win.Name}."
    return at[0], at[1], next((e.name for e in snapshot(win) if (e.x, e.y) == at), "")


def _find(win: _MacWin, name: str) -> _El | None:
    want = name.lower().strip()
    for fresh in (False, True):
        exact = partial = None
        for el in snapshot(win, fresh=fresh):
            label = el.name.lower().strip()
            if label == want:
                exact = el
                break
            if want in label and (partial is None or len(label) < len(partial.name)):
                partial = el
        if exact or (partial and fresh):
            return exact or partial
    return None


def _numbered(win: _MacWin, n: Any) -> tuple[_El | None, str]:
    shown = _SHOWN.get(win.pid) or []
    if not isinstance(n, int) or not 1 <= n <= len(shown):
        return (
            None,
            f"There is no item #{n}. Call desktop_elements to see the numbered list.",
        )
    was = shown[n - 1]
    now = next(
        (
            e
            for e in snapshot(win, fresh=True)
            if (e.name, e.type) == (was.name, was.type)
            and abs(e.x - was.x) <= 12
            and abs(e.y - was.y) <= 12
        ),
        None,
    )
    if now is None:
        return None, (
            f"#{n} “{was.name}” is no longer there: the page changed. "
            "Call desktop_elements again and use the new numbers."
        )
    return now, ""


def _focused_element(win: _MacWin) -> Any | None:
    app_ref = _ax()["AXUIElementCreateApplication"](win.pid)
    return _ax_attr(app_ref, "AXFocusedUIElement")


def _enter_sends(win: _MacWin) -> str:
    f = _focused_element(win)
    if f is None:
        return ""
    role = _ax_str(f, "AXRole")
    if role not in ("AXTextField", "AXTextArea", "AXWebArea"):
        return ""
    name = _ax_str(f, "AXTitle", "AXDescription")
    if _SEARCH_BOX.search(name):
        return ""
    if win.is_browser:
        if role == "AXWebArea":
            return ""
        return f"the text box “{name[:40]}”" if name else "this text box"
    send = next(
        (
            e.name
            for e in snapshot(win)
            if e.type not in _TEXT_BOXES and _OUTBOUND.search(e.name)
        ),
        "",
    )
    return f"the “{send[:40]}” button" if send else ""


def _reads(written: str) -> str:
    return f" (it reads “{written[:60]}”)" if written else ""


def _need_permission() -> str:
    return (
        "Howard needs macOS Accessibility permission to control apps. "
        "Enable your terminal/Python in System Settings → Privacy & Security → Accessibility."
    )


def run(name: str, args: dict[str, Any], said: str) -> Any:
    if not is_trusted():
        return _need_permission()

    app = str(args.get("app", "") or "")
    if name == "desktop_keys":
        combo = str(args.get("keys", "")).strip().lower().replace(" ", "")
        if _risky_combo(combo):
            return {
                "confirm": f"I'm about to press {combo} in {app or 'the active window'}. That can close or delete "
                "things. Say yes to press it, or cancel.",
                "action": "keys",
                "args": {"keys": combo, "app": app},
            }
        if combo in _SUBMIT_KEYS:
            win = window(app)
            why = _enter_sends(win) if win is not None else ""
            if why:
                return {
                    "confirm": f"I'm about to press {combo} in {win.Name}. With {why} "
                    "there, that may send, post or submit what's typed. Say yes to "
                    "press it, or cancel.",
                    "action": "keys",
                    "args": {"keys": combo, "app": app},
                }
        return execute("keys", {"keys": combo, "app": app})

    win = window(app)
    if win is None:
        return f"I can't see a window for {app or 'the active app'}. Is it open?"

    if name == "desktop_elements":
        shown = _SHOWN[win.pid] = snapshot(win, fresh=True)[:120]
        items = [f"#{i} {e.type} {e.name[:60]}" for i, e in enumerate(shown, 1)]
        page: dict[str, Any] = {"window": win.Name, "elements": items}
        if txts := texts(win):
            page["text"] = txts
        return {"page": page}

    if name == "desktop_click":
        if args.get("id") is not None:
            ctrl, why = _numbered(win, args["id"])
            if ctrl is None:
                return why
            target = ctrl.name
        else:
            target = str(args.get("name", "")).strip()[:100]
            ctrl = _find(win, target) if target else None
        if ctrl is None:
            return (
                f"I couldn't find “{target}” in {win.Name}. Try desktop_elements to see "
                "what's there, or desktop_point to find it by sight."
            )
        payload = {
            "name": ctrl.name,
            "app": app,
            "double": bool(args.get("double")),
            "right": bool(args.get("right")),
        }
        if ctrl.type not in _TEXT_BOXES and _RISKY.search(ctrl.name or target):
            return {
                "confirm": f"I'm about to click “{ctrl.name}” in {win.Name}. That may delete, send, buy, install "
                "or change something. Say yes to click it, or cancel.",
                "action": "click",
                "args": payload,
            }
        return execute("click", {**payload, "at": [ctrl.x, ctrl.y]})

    if name == "desktop_point":
        target = str(args.get("target", "")).strip()[:200]
        if not target:
            return "Say what to click."
        spot = _spot(win, target, args.get("nth"))
        if not isinstance(spot, tuple):
            return spot
        x, y, written = spot
        payload = {
            "name": target,
            "app": app,
            "at": [x, y],
            "double": bool(args.get("double")),
            "right": bool(args.get("right")),
        }
        if _RISKY.search(target) or _RISKY.search(written):
            del payload["at"]
            payload.update(find=target, nth=args.get("nth"), seen=written)
            return {
                "confirm": f"I'm about to click “{target}” in {win.Name}{_reads(written)}. That may "
                "delete, send, buy, install or change something. Say yes to click it, or cancel.",
                "action": "click",
                "args": payload,
            }
        return execute("click", payload)

    if name == "desktop_scroll":
        direction = str(args.get("direction", "")).lower()
        if direction not in ("up", "down", "left", "right"):
            return "Say which way: up, down, left or right."
        try:
            steps = max(1, min(int(args.get("steps") or 3), 20))
        except (TypeError, ValueError):
            steps = 3
        over = str(args.get("over", "") or "").strip()[:200]
        if over:
            spot = _spot(win, over, args.get("nth"))
            if not isinstance(spot, tuple):
                return spot
            x, y = spot[:2]
        else:
            focus(win.pid)
            x0, y0, x1, y1 = win.box
            x, y = (x0 + x1) // 2, (y0 + y1) // 2
        scroll(x, y, direction, steps)
        return f"Scrolled {direction} in {win.Name}."

    if name == "desktop_drag":
        source = str(args.get("source", "")).strip()[:200]
        target = str(args.get("target", "")).strip()[:200]
        if not source or not target:
            return "Say what to drag and where to drop it."
        read = _read(win)
        ends = []
        for side, label in (("source", source), ("target", target)):
            spot = _spot(win, label, args.get(f"{side}_nth"), f"{side}_nth", read)
            if not isinstance(spot, tuple):
                return spot
            ends.append(spot)
        seen = [ends[0][2], ends[1][2]]
        payload = {
            "source": source,
            "target": target,
            "app": app,
            "source_nth": args.get("source_nth"),
            "target_nth": args.get("target_nth"),
            "seen": seen,
        }
        if any(
            _RISKY.search(t) or _DROP_RISKY.search(t)
            for t in (source, target, seen[0], seen[1])
        ):
            return {
                "confirm": f"I'm about to drag “{source}”{_reads(seen[0])} onto “{target}”"
                f"{_reads(seen[1])} in {win.Name}. That may delete, send or move something. "
                "Say yes to drag it, or cancel.",
                "action": "drag",
                "args": payload,
            }
        drag(ends[0][:2], ends[1][:2])
        return f"Dragged “{source}” onto “{target}” in {win.Name}."

    if name == "desktop_type":
        text = str(args.get("text", ""))[:2000]
        field = str(args.get("field", "") or "").strip()
        if re.search(r"pass(word|code)|\bpin\b|otp|cvv|card number", field, re.I):
            return "I don't type passwords, PINs, codes or card numbers. Please type that yourself."
        ctrl = None
        if args.get("id") is not None:
            ctrl, why = _numbered(win, args["id"])
            if ctrl is None:
                return why
            field = ctrl.name
        elif field:
            ctrl = _find(win, field)
        if field:
            if ctrl is None:
                return f"I couldn't find a field called {field} in {win.Name}."
            if ctrl.password:
                return "That's a password field, so I won't type into it. Please type it yourself."
            focus(win.pid)
            click_at(ctrl.x, ctrl.y)
        else:
            focus(win.pid)
        focused = _focused_element(win)
        if focused is not None and _ax_is_password(focused, _ax_str(focused, "AXRole")):
            return "The focused field is a password field, so I won't type into it."
        items = snapshot(win, fresh=True)
        if any(e.password for e in items):
            return "A password field is on screen, so I won't type. Please type it yourself."
        newline = "shift+enter" if "\n" in text and _enter_sends(win) else "enter"
        type_text(text, newline=newline)
        return f"Typed into {field or win.Name}."

    return f"Unknown desktop tool {name}"


def execute(action: str, args: dict[str, Any]) -> str:
    if not is_trusted():
        return _need_permission()

    from howard.server import desktop_control as dc

    win = window(args.get("app", ""))
    if action == "keys":
        if win is not None:
            focus(win.pid)
        press(args["keys"])
        return f"Pressed {args['keys']}" + (
            f" in {win.Name}." if win is not None else "."
        )
    if action == "drag":
        if win is None:
            return "That window is gone."
        read = _read(win)
        ends = []
        for side in ("source", "target"):
            spot = _spot(win, args[side], args.get(f"{side}_nth"), f"{side}_nth", read)
            if not isinstance(spot, tuple):
                return _CHANGED
            ends.append(spot)
        if [e[2] for e in ends] != args["seen"]:
            return _CHANGED
        drag(ends[0][:2], ends[1][:2])
        return f"Dragged “{args['source']}” onto “{args['target']}” in {win.Name}."
    if action == "click":
        if win is None:
            return "That window is gone."
        if args.get("find"):
            spot = _spot(win, args["find"], args.get("nth"))
            if not isinstance(spot, tuple) or spot[2] != args["seen"]:
                return _CHANGED
            args = {**args, "at": list(spot[:2])}
        if args.get("at"):
            ctrl = _El(args["name"], "", *args["at"], False)
        else:
            ctrl = _find(win, args["name"])
        if ctrl is None:
            return f"“{args['name']}” is no longer there."
        before = [] if dc.GLIDE else [e.name for e in snapshot(win)]
        focus(win.pid)
        click_at(
            ctrl.x,
            ctrl.y,
            double=bool(args.get("double", False)),
            right=bool(args.get("right", False)),
        )
        changed = False
        for _ in range(0 if dc.GLIDE else 5):
            time.sleep(0.4)
            changed = [e.name for e in snapshot(win, fresh=True)] != before
            if changed:
                break
        if dc.GLIDE:
            return f"Clicked “{ctrl.name}” in {win.Name}."
        return f"Clicked “{ctrl.name}” in {win.Name}" + (
            "; the page changed. If that was all the user asked, stop and say so."
            if changed
            else ", but nothing on the page changed."
        )
    return f"Unknown desktop action {action}"
