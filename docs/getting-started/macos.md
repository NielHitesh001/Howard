# macOS Setup

Open Ultron runs natively on **macOS** (Apple Silicon and Intel), including the API server, HUD, Pilot Mode (Accessibility + Quartz CGEvents), Apple Vision offline OCR, app usage tracking, PC/media/brightness/lock/clipboard tools, and the menu-bar voice assistant.

```bash
git clone https://github.com/NielHitesh001/OpenUltron.git
cd OpenUltron
uv sync --locked --extra desktop --extra voice --extra ultron-desktop --extra browser
cd frontend && npx -y npm@11.19.0 ci && cd ..
```

Or use the installer script:

```bash
curl -fsSL https://NielHitesh001.github.io/OpenUltron/install.sh | bash
```

## Launching on macOS

- **Web HUD + API server:** Double-click **`Start Ultron.command`** (or run `uv run --no-sync ultron gui`) and open `http://localhost:5173/ultron`.
- **Menu-bar voice assistant:** Run `./Start\ Ultron.command --desktop` (or `.venv/bin/python -m ultron.ultron_desktop --open`).
- **Setup wizard:** Run `./Start\ Ultron.command --setup`.

## Prerequisites

- **Xcode Command Line Tools:** `xcode-select --install` (also provides `swiftc` for local Apple Vision OCR).
- **Accessibility permission (for Pilot Mode & desktop control):** Enable your terminal/Python app in **System Settings → Privacy & Security → Accessibility**.
- **Screen Recording permission (for `read_screen` / `desktop_point`):** Enable your terminal/Python app in **System Settings → Privacy & Security → Screen Recording**.
- **Ollama (optional local model):** `brew install ollama` or download from [ollama.com/download](https://ollama.com/download), then `ollama pull qwen3.5:4b`.

## Apple Silicon notes

- `ultron init` recommends `qwen3.5:4b` on 16 GB Apple Silicon Macs and auto-detects installed Ollama chat models at server startup.
- Unified memory is reported as VRAM — on Apple Silicon, system RAM is what GPU-accelerated models can use.

## See also

- [Full installer reference](install.md)
