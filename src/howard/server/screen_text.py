"""Find words on a screenshot with local OCR (Apple Vision on macOS, Windows OCR on Windows)."""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

from howard.core.paths import get_config_dir

_SCRIPT = Path(__file__).with_name("ocr.ps1")
_MAC_OCR_SWIFT = r"""
import Foundation
import Vision
import ImageIO

guard CommandLine.arguments.count > 1 else { exit(2) }
let url = URL(fileURLWithPath: CommandLine.arguments[1])
guard let src = CGImageSourceCreateWithURL(url as CFURL, nil),
      let cg = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
    exit(1)
}
let width = Double(cg.width)
let height = Double(cg.height)
let req = VNRecognizeTextRequest()
req.recognitionLevel = .accurate
req.usesLanguageCorrection = true
let handler = VNImageRequestHandler(cgImage: cg, options: [:])
try handler.perform([req])
guard let obs = req.results else { exit(0) }
for item in obs {
    guard let top = item.topCandidates(1).first else { continue }
    let text = top.string
    var words: [[Any]] = []
    var idx = text.startIndex
    while idx < text.endIndex {
        while idx < text.endIndex && text[idx].isWhitespace {
            idx = text.index(after: idx)
        }
        if idx >= text.endIndex { break }
        let start = idx
        while idx < text.endIndex && !text[idx].isWhitespace {
            idx = text.index(after: idx)
        }
        let word = String(text[start..<idx])
        if let rect = try? top.boundingBox(for: start..<idx) {
            let b = rect.boundingBox
            words.append([
                word,
                b.origin.x * width,
                (1.0 - b.origin.y - b.size.height) * height,
                b.size.width * width,
                b.size.height * height,
            ])
        }
    }
    if !words.isEmpty,
       let data = try? JSONSerialization.data(withJSONObject: words),
       let line = String(data: data, encoding: .utf8) {
        print(line)
    }
}
"""
_MAX_SIDE = 10000  # OcrEngine.MaxImageDimension
# Words that describe the kind of thing, not what is written on it.
_KIND = re.compile(
    r"^(the|a|an) | (button|link|tab|menu|menu item|text|label|option|word|icon)$", re.I
)
# The words for it in the languages Howard speaks; OCR may drop the cedilla.
_SECRET = re.compile(
    r"\b(password|passcode|pass code|pin|cvv|cvc|parola\w*|[sş]ifre\w*|senha)\b|पासवर्ड",
    re.I,
)


def _run_mac_ocr(path: str) -> subprocess.CompletedProcess[str] | None:
    """Run local Apple Vision OCR via a cached compiled Swift helper."""
    cache_dir = get_config_dir() / "cache"
    binary = cache_dir / "howard_ocr"
    source = cache_dir / "howard_ocr.swift"
    try:
        if not binary.exists() or (
            source.exists() and source.read_text(encoding="utf-8") != _MAC_OCR_SWIFT
        ):
            swiftc = shutil.which("swiftc")
            if swiftc:
                cache_dir.mkdir(parents=True, exist_ok=True)
                source.write_text(_MAC_OCR_SWIFT, encoding="utf-8")
                built = subprocess.run(
                    [swiftc, "-O", str(source), "-o", str(binary)],
                    capture_output=True,
                    text=True,
                    timeout=60,
                    check=False,
                )
                if built.returncode != 0:
                    binary.unlink(missing_ok=True)
        if binary.exists():
            return subprocess.run(
                [str(binary), path],
                capture_output=True,
                text=True,
                encoding="utf-8",
                timeout=30,
                check=False,
            )
        swift = shutil.which("swift")
        if swift:
            return subprocess.run(
                [swift, "-", path],
                input=_MAC_OCR_SWIFT,
                capture_output=True,
                text=True,
                encoding="utf-8",
                timeout=45,
                check=False,
            )
    except (OSError, subprocess.TimeoutExpired):
        return None
    return None


def ocr(img: Any, scale: int = 2) -> list[list[list]] | None:
    """Lines of [word, x, y, width, height] in *img* pixels; None if OCR can't run."""
    # small UI text reads better enlarged
    scale = max(1, min(scale, _MAX_SIDE // max(img.width, img.height)))
    with tempfile.TemporaryDirectory() as tmp:
        path = os.path.join(tmp, "screen.png")
        img.resize((img.width * scale, img.height * scale)).save(path)
        try:
            if sys.platform == "darwin" and not shutil.which("powershell"):
                r = _run_mac_ocr(path)
                if r is None:
                    return None
            else:
                r = subprocess.run(
                    ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File"]
                    + [str(_SCRIPT), path],
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    timeout=30,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                )
        except (OSError, subprocess.TimeoutExpired):
            return None
    if r.returncode:
        return None
    lines = []
    for raw in (r.stdout or "").splitlines():
        if not raw.startswith("["):
            continue
        words = json.loads(raw)
        if words and isinstance(words[0], str):  # a one-word line isn't nested
            words = [words]
        lines.append(
            [
                [t, x / scale, y / scale, bw / scale, bh / scale]
                for t, x, y, bw, bh in words
            ]
        )
    return lines


def _plain(text: str) -> str:
    return re.sub(r"[^\w]+", " ", text).strip().casefold()


def find(lines: list[list[list]], target: str) -> list[tuple[int, int, str]]:
    """Every place the target's words are written: (x, y of the middle, whole line)."""
    want = target.strip().strip("\"'“”")
    while (cut := _KIND.sub("", want)) != want:
        want = cut
    want = _plain(want)
    hits = []
    for words in lines if want else []:
        for i in range(len(words)):
            for j in range(i + 1, len(words) + 1):
                if _plain(" ".join(w[0] for w in words[i:j])) != want:
                    continue
                left, right = words[i][1], words[j - 1][1] + words[j - 1][3]
                top = min(w[2] for w in words[i:j])
                bottom = max(w[2] + w[4] for w in words[i:j])
                line = " ".join(w[0] for w in words)
                hits.append(
                    (round((left + right) / 2), round((top + bottom) / 2), line)
                )
    return hits


def asks_for_secret(lines: list[list[list]]) -> bool:
    """A password, PIN or card-code label is written there."""
    return any(_SECRET.search(" ".join(w[0] for w in words)) for words in lines)
