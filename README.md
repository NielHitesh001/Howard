<div align="center">

# Howard (Open Ultron)

### Local-first, macOS-only AI voice assistant, native desktop automation bridge, and multi-project engineering companion.

[![License](https://img.shields.io/badge/license-Apache%202.0-green)](LICENSE)
[![Platform](https://img.shields.io/badge/macOS%20Only-Apple%20Silicon%20%7C%20Intel-black)](#macos-only-compatibility)
[![Local LLM](https://img.shields.io/badge/Ollama-Plug--In%20Models-blue)](#plug-in-local-models-hot-swappable)
[![Maintainer](https://img.shields.io/badge/maintained%20by-Niel%20Hitesh-red)](https://github.com/NielHitesh001/Howard)

**[macOS Compatibility](#macos-only-compatibility)** · **[Quick Start](#macos-quick-start)** · **[Architecture](#architecture)** · **[Voice & Latency](#voice-pipeline--latency)** · **[Plug-In Models](#plug-in-local-models-hot-swappable)** · **[macOS Automation](#native-macos-automation--safety)** · **[Project Awareness](#read-only-project-awareness)** · **[API Reference](#key-local-endpoints)**

</div>

---

## macOS-Only Compatibility

> **Important:** **Howard (Open Ultron) is built exclusively for macOS.** Windows, Linux, Android, and mobile companion features have been intentionally removed.

- **Supported OS:** macOS 13 (Ventura) or newer (macOS 14 Sonoma / macOS 15 Sequoia recommended).
- **Architecture:** Apple Silicon (`arm64` — M1/M2/M3/M4/M5 with Metal GPU acceleration recommended); Intel Macs (`x86_64`) are also supported.
- **Native Frameworks Used:** AppKit (`NSWorkspace`), CoreGraphics (`CGEvent`), Accessibility (`AXUIElement`), Apple `Vision.framework` OCR, CoreAudio, and AppleScript/JXA (`Mail`, `Calendar`, `Notes`, `Reminders`).
- **Required macOS Permissions (System Settings → Privacy & Security):**
  1. **Microphone** — for live voice input (browser SpeechRecognition and local `faster-whisper`).
  2. **Accessibility** — for Pilot Mode, window focus/management, and keyboard/mouse automation.
  3. **Screen Recording** — for Vision Mode screen capture and Apple Vision OCR.
  4. **Automation** — for controlling `Mail.app`, `Calendar.app`, `Notes.app`, and `Reminders.app`.

---

## Overview

**Howard (Open Ultron)** is a private, local-first voice and desktop AI assistant built natively for **macOS**. It combines a real-time holographic web/Tauri HUD, preloaded local neural TTS, adaptive speech endpointing, native macOS Accessibility/AppleScript automation, read-only multi-repository awareness, and hot-swappable local Ollama models — all running on `127.0.0.1` with zero subscription fees.

---

## Key Capabilities

- **Real-Time Voice HUD & Adaptive Endpointing:** Supports browser SpeechRecognition and local `faster-whisper`, backed by an asymmetric rolling noise-floor VAD with onset/sustain hysteresis and automatic pause extension for unfinished utterances.
- **Preloaded Local Neural TTS:** Defaults to **Kokoro** preloaded at server startup (sub-second first spoken response, fully local) with selectable **Ultron metallic voice** (Edge-TTS + DSP) and synced speed/voice controls across HUD and desktop.
- **Plug-In Local Model Hot-Swapping:** Runs `qwen3.5:4b` by default and lets you swap live to any installed Ollama model (`7B`, `9B`, `14B`, etc.) from HUD Settings, REST API, or voice (`"Switch to 7B model"` / `"Switch back to default model"`) with **zero server restart**.
- **Sub-20 ms Instant Command Fast-Path:** Local regex fast-path for time, date, volume, brightness, media, app launch, Vision/Pilot toggles, and model switching — including narrow leading-filler & false-start repair stripping (`"Um, uh, open Calculator"`, `"Turn on vision mode, wait no, what day is today"`).
- **Native macOS Automation & Safety Bridge:** Dual Rust/Tauri (`NSWorkspace`, `CGEvent`, `AXUIElement`) and Python bridge with macOS TCC permission diagnostics (with System Settings deep links), Apple Vision OCR, Mail/Calendar/Notes/Reminders integration, system controls, and confirmation gates for destructive actions.
- **Read-Only Multi-Project Awareness:** Reuses `KnowledgeStore` (SQLite FTS5) + `IngestionPipeline` + `SyncEngine` + `SyncScheduler` + `HybridSearch` with a zero-subprocess `.git/HEAD` watcher, code-aware chunk packing, cross-worktree delta deduplication, and read-only GitHub REST issue/CI signals.
- **Offline Holographic UI:** Neural particle orb plus a locally vendored Three.js Sentinel humanoid (`frontend/public/sentinel/`) that stays mounted across view switches with zero external CDN fetches.

---

## Architecture

```text
Voice / Text / Camera
        │
        ▼
  HUD (Vite :5173 / Tauri App)
        │
        ▼
  Ultron Server (127.0.0.1:8000)
   ├── Voice Pipeline ─── Faster-Whisper STT · WeSpeaker Voice ID · Preloaded Kokoro / Ultron TTS
   ├── Brain Router  ─── _INSTANT fast-path → OmniRoute (:20128, optional cloud) → Ollama (:11434, local)
   ├── macOS Bridge  ─── Rust/Tauri AppKit + Accessibility + AppleScript + Sandboxed File/Shell Guard
   └── Project Index ─── Background SyncScheduler + .git/HEAD Watcher → SQLite FTS5 KnowledgeStore
```

---

## macOS Quick Start

### Requirements

| Tool | Purpose |
|---|---|
| **macOS** (Apple Silicon recommended) | Primary native target |
| **[uv](https://docs.astral.sh/uv/getting-started/installation/)** + Python 3.11–3.13 | Backend environment & server |
| **[Node.js](https://nodejs.org) 22+** | Frontend HUD (`Vite`) & optional `OmniRoute` |
| **[Ollama](https://ollama.com/download)** | Local LLM inference (`qwen3.5:4b` default) |
| **[Rust](https://rustup.rs)** (optional) | Building the native Tauri `Ultron.app` bundle |

### 1. Clone & Install

```bash
git clone https://github.com/NielHitesh001/Howard.git
cd Howard
uv sync --extra desktop --extra voice --extra ultron-desktop --extra browser
cd frontend && npm install && cd ..
```

### 2. Pull the Default Local Model

```bash
ollama pull qwen3.5:4b
```

### 3. Quick Startup & Force-Shutdown Commands (`Dev` / `Anand`)

Link the included lifecycle scripts into `~/.local/bin` (ensure `~/.local/bin` is in your `$PATH`):

```bash
chmod +x scripts/dev-start.sh scripts/anand-shutdown.sh
ln -sf "$(pwd)/scripts/dev-start.sh" "$HOME/.local/bin/Dev"
ln -sf "$(pwd)/scripts/anand-shutdown.sh" "$HOME/.local/bin/Anand"
```

| Command | Action |
|---|---|
| `Dev` | Starts Ollama (`:11434`), Ultron API + OmniRoute (`:8000` / `:20128`), and Vite HUD (`:5173`), then opens `http://localhost:5173/ultron`. |
| `Dev --no-open` | Starts the full stack without opening a browser tab. |
| `Dev status` | Prints running/stopped status for all 4 local services. |
| `Anand` | Force-stops Ultron API, Vite HUD, OmniRoute, desktop overlay, and Ollama (`SIGTERM` → `SIGKILL`), freeing Metal VRAM cleanly. |

---

## Plug-In Local Models (Hot-Swappable)

Any chat model pulled into Ollama becomes available immediately with **no server restart**:

```bash
# Add larger models on demand (Ollama unloads idle weights automatically)
ollama pull qwen2.5:7b      # ~4.7 GB — fast 7B code/reasoning
ollama pull qwen3.5:9b      # ~6.6 GB — deeper synthesis
ollama pull qwen2.5:14b     # ~9.0 GB — fits inside 11.8 GiB M5 Metal VRAM
```

Switch models in any of three ways:

1. **HUD Settings:** Open Settings → **Local model** (auto-refreshes installed Ollama models whenever the drawer opens).
2. **Voice Command (`< 20 ms`):**
   - *"What local models are installed?"*
   - *"Switch to 7B model"* / *"Use the 9B model"* / *"Switch local model to qwen2.5:7b"*
   - *"Switch back to default model"* (returns to `qwen3.5:4b`)
3. **REST API:**
   ```bash
   curl http://127.0.0.1:8000/v1/ultron/local-models
   curl -X POST http://127.0.0.1:8000/v1/ultron/local-models \
     -H 'Content-Type: application/json' \
     -d '{"model": "qwen2.5:7b"}'
   ```

The active selection persists in `~/.openjarvis/desktop.json` and falls back cleanly to `qwen3.5:4b` if a previously selected tag is removed.

---

## Voice Pipeline & Latency

- **End-to-End Telemetry:** `GET /v1/ultron/voice-telemetry` records per-stage timings (`stt_ms`, `ttft_ms`, `tool_rtt_ms`, `tts_ms`, `client_total`).
- **Adaptive VAD (`frontend/src/lib/utterance.ts`):** Tracks a rolling background noise floor with onset/sustain hysteresis so quiet trailing syllables aren't clipped while steady ambient hum stays ignored.
- **Direct Local Tool Formatting:** Single-call structured tools (reminders, notes, calendar, weather, system status) bypass unnecessary Round-2 LLM re-wrapping, cutting local tool-call turnaround from ~7.3 s down to ~2.1 s on Apple Silicon.
- **Unified Settings Sync:** `sensitivity`, `pause_ms`, `barge_in`, `rate`, `voice`, `engine`, and `local_model` sync between the browser HUD, backend (`~/.openjarvis/desktop.json`), and desktop listener via `/v1/ultron/voice-settings`.

---

## Native macOS Automation & Safety

- **Core Implementation:** [macos_automation.rs](frontend/src-tauri/src/macos_automation.rs) (Rust/Tauri) and [macos_bridge.py](src/ultron/server/macos_bridge.py) (Python).
- **Capabilities:** Window listing/focus/quit, volume & brightness, Dark Mode, Wi-Fi, Focus shortcuts, Apple Vision OCR, Mail/Calendar/Notes/Reminders, and sandboxed file/shell tools.
- **Permissions (TCC):** Grant **Accessibility**, **Screen Recording**, and **Automation** (for Mail/Calendar/Notes/Reminders) in macOS System Settings. Query live permission state and deep links via `macos_permissions`.
- **Safety Guardrails:**
  - Read-write file & shell actions are strictly sandboxed to `Desktop`, `Documents`, `Downloads`, `~/.openjarvis/workspace` (plus `ULTRON_ALLOWED_DIRS`), blocking path traversal and secret files (`.ssh`, `.env`, `.aws`, `*.pem`, `*.key`, `credentials.json`).
  - Indexed project directories are **read-only** (`list`/`read` allowed; `write`/`mkdir`/`delete`/`macos_shell` rejected with `PermissionError`).
  - Destructive actions (`delete`, `sudo`/`rm -rf`, `force_quit`, `send_email`) require explicit confirmation and mirror into `/v1/approvals/pending`.

---

## Read-Only Project Awareness

`LocalProjectsConnector` ([local_projects.py](src/ultron/connectors/local_projects.py)) extends the built-in Data Sources pipeline (`KnowledgeStore`, `IngestionPipeline`, `SemanticChunker`, `SyncEngine`, `SyncScheduler`, `HybridSearch`):

- **Strictly Asynchronous:** Runs on a background daemon at startup, a 15 s zero-subprocess `.git/HEAD` & refs `stat()` watcher, and a 120 s periodic refresh — never inline during chat requests.
- **Code-Aware Chunking & Worktree Deduplication:** Packs multi-function source files cleanly with `# Project: <id> | File: <path>` provenance headers, prunes build/cache directories (`build*`, `node_modules`, `.venv`, `target`), and indexes only unique branch deltas across secondary git worktrees.
- **Grounded Signals:** Generates a single-chunk `project_digest` per repository surfacing dependencies/modules, branch/HEAD/recent commits, working-tree summary, active worktree deltas, `TODO`/`FIXME` comments, log/audit signals, and read-only GitHub open issues & Actions CI runs (refusing any write-capable classic GitHub OAuth token scopes).

---

## Key Local Endpoints

| Endpoint | Method | Purpose |
|---|---|---|
| `/health` | `GET` | FastAPI server liveness |
| `/v1/ultron/health` | `GET` | Dependency status (`mode`, `local_model`, `local_models`, OmniRoute, Ollama, mic) |
| `/v1/ultron/local-models` | `GET` / `POST` | List installed Ollama chat models or hot-swap active local model |
| `/v1/ultron/reply/stream` | `POST` | Streaming assistant turn with optional `local_only` and orb status frames |
| `/v1/ultron/voice-settings` | `GET` / `POST` | Sync HUD & desktop voice/VAD/TTS settings |
| `/v1/ultron/voice-telemetry` | `GET` | Per-stage STT / TTFT / tool / TTS latency breakdown |
| `/v1/ultron/projects/status` | `GET` | Background project index status, chunk counts, HEAD fingerprints, and read-only roots |
| `/v1/speech/tts/health` | `GET` | Kokoro TTS preload readiness & warmup latency |
| `/v1/connectors` | `GET` | Registered Data Sources connectors (including `local_projects`) |

---

## Development & Testing

```bash
# Backend unit & integration tests
uv run --no-sync --with pytest --with pytest-asyncio --with respx pytest \
  tests/test_local_projects.py tests/test_macos_bridge.py tests/server/test_brain_mode.py -q

# Frontend typecheck & Vitest
cd frontend && npx tsc -b --noEmit && npx vitest run

# Native macOS Rust unit tests
cd frontend/src-tauri && cargo test --lib
```

---

## Privacy & Security

- All local services bind to `127.0.0.1` only; upstream telemetry is disabled.
- Wake-word detection, Faster-Whisper STT, WeSpeaker Voice ID, Kokoro TTS, and local Ollama inference stay completely on-device.
- API keys, OTPs, and card numbers are redacted from tool outputs before leaving the machine.
- Full security assessment: [SECURITY-ASSESSMENT.md](SECURITY-ASSESSMENT.md).

---

## Maintained by Niel Hitesh

Maintained by **Niel Hitesh** ([@NielHitesh001](https://github.com/NielHitesh001/Howard)).

---

## Credits & License

Howard (Open Ultron) is a derivative work built on **[OpenJarvis](https://github.com/open-jarvis/OpenJarvis)** (developed at Stanford's Hazy Research and Scaling Intelligence Lab) under the **[Apache License 2.0](LICENSE)**; original copyright notices and attributions are preserved in [NOTICE](NOTICE).

```bibtex
@misc{saadfalcon2026openjarvispersonalaipersonal,
      title={OpenJarvis: Personal AI, On Personal Devices},
      author={Jon Saad-Falcon and Avanika Narayan and Robby Manihani and Tanvir Bhathal and Herumb Shandilya and Hakki Orhun Akengin and Gabriel Bo and Andrew Park and Matthew Hart and Caia Costello and Chuan Li and Christopher Ré and Azalia Mirhoseini},
      year={2026},
      eprint={2605.17172},
      archivePrefix={arXiv},
      primaryClass={cs.LG},
      url={https://arxiv.org/abs/2605.17172},
}
```

Additional open-source attributions:
- **Voice ID:** [WeSpeaker](https://github.com/wenet-e2e/wespeaker) ResNet34 (`onnxruntime`, CC BY 4.0).
- **Pilot Command Format:** Inspired by [Freefall](https://github.com/walidboulanouar/freefall) (MIT).

Licensed under **[Apache 2.0](LICENSE)**.
