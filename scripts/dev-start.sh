#!/usr/bin/env bash
set -euo pipefail

SCRIPT_PATH="$(python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "${BASH_SOURCE[0]}")"
PROJECT_DIR="${HOWARD_DIR:-$(cd "$(dirname "$SCRIPT_PATH")/.." && pwd)}"
STATE_DIR="$HOME/.openjarvis"
OLLAMA_PORT=11434
BACKEND_PORT=8000
OMNIROUTE_PORT=20128
FRONTEND_PORT=5173
HUD_URL="http://localhost:${FRONTEND_PORT}/howard"

OPEN_BROWSER=1
ACTION="start"

for arg in "$@"; do
  case "$arg" in
    status) ACTION="status" ;;
    --no-open) OPEN_BROWSER=0 ;;
    -h|--help)
      echo "Usage: Dev [status] [--no-open]"
      echo ""
      echo "  (default)  Start Ollama (:11434), Howard API (:8000), OmniRoute (:20128), and HUD (:5173)"
      echo "  status     Show running status of all Howard services"
      echo "  --no-open  Start services without opening $HUD_URL in the browser"
      exit 0
      ;;
    *)
      echo "Unknown option: $arg (use --help for usage)" >&2
      exit 1
      ;;
  esac
done

port_in_use() {
  lsof -iTCP:"$1" -sTCP:LISTEN -n -P >/dev/null 2>&1
}

wait_for_url() {
  local url="$1"
  local label="$2"
  local max_attempts="${3:-40}"
  local attempts=0
  while (( attempts < max_attempts )); do
    if curl -fsS "$url" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.5
    attempts=$((attempts + 1))
  done
  echo "Warning: $label did not respond at $url in time." >&2
  return 1
}

show_status() {
  if port_in_use "$OLLAMA_PORT"; then
    echo "Ollama    (:$OLLAMA_PORT) : RUNNING  http://127.0.0.1:$OLLAMA_PORT"
  else
    echo "Ollama    (:$OLLAMA_PORT) : STOPPED"
  fi
  if port_in_use "$BACKEND_PORT"; then
    echo "Howard    (:$BACKEND_PORT)  : RUNNING  http://127.0.0.1:$BACKEND_PORT"
  else
    echo "Howard    (:$BACKEND_PORT)  : STOPPED"
  fi
  if port_in_use "$OMNIROUTE_PORT"; then
    echo "OmniRoute (:$OMNIROUTE_PORT) : RUNNING  http://127.0.0.1:$OMNIROUTE_PORT"
  else
    echo "OmniRoute (:$OMNIROUTE_PORT) : STOPPED"
  fi
  if port_in_use "$FRONTEND_PORT"; then
    echo "HUD       (:$FRONTEND_PORT)  : RUNNING  $HUD_URL"
  else
    echo "HUD       (:$FRONTEND_PORT)  : STOPPED"
  fi
}

if [[ "$ACTION" == "status" ]]; then
  show_status
  exit 0
fi

mkdir -p "$STATE_DIR"
unset OPENAI_BASE_URL

echo "Starting Howard stack..."

# 1. Ollama
if ! port_in_use "$OLLAMA_PORT"; then
  echo "-> Starting Ollama on :$OLLAMA_PORT..."
  nohup ollama serve >> "$STATE_DIR/ollama.log" 2>&1 </dev/null &
  disown 2>/dev/null || true
  wait_for_url "http://127.0.0.1:${OLLAMA_PORT}/api/tags" "Ollama" 30
fi

# 2. Howard Backend (also auto-starts OmniRoute, preloads Kokoro, starts project indexer)
if ! port_in_use "$BACKEND_PORT"; then
  rm -f "$STATE_DIR/server.pid"
  echo "-> Starting Howard backend on :$BACKEND_PORT..."
  (
    cd "$PROJECT_DIR"
    env -u OPENAI_BASE_URL uv run --no-sync howard start --port "$BACKEND_PORT"
  )
  wait_for_url "http://127.0.0.1:${BACKEND_PORT}/v1/howard/health" "Howard API" 40
fi

# 3. Vite Frontend HUD
if ! port_in_use "$FRONTEND_PORT"; then
  rm -f "$STATE_DIR/vite.pid"
  echo "-> Starting Vite HUD on :$FRONTEND_PORT..."
  (
    cd "$PROJECT_DIR/frontend"
    nohup npm run dev -- --port "$FRONTEND_PORT" >> "$STATE_DIR/vite.log" 2>&1 </dev/null &
    echo $! > "$STATE_DIR/vite.pid"
    disown 2>/dev/null || true
  )
  wait_for_url "http://127.0.0.1:${FRONTEND_PORT}/howard" "Vite HUD" 30
fi

echo ""
show_status

if (( OPEN_BROWSER == 1 )); then
  open "$HUD_URL" >/dev/null 2>&1 || true
fi
