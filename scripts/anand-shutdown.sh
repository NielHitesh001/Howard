#!/usr/bin/env bash
set -euo pipefail

STATE_DIR="$HOME/.openjarvis"
OLLAMA_PORT=11434
BACKEND_PORT=8000
OMNIROUTE_PORT=20128
FRONTEND_PORT=5173

for arg in "$@"; do
  case "$arg" in
    -h|--help)
      echo "Usage: Anand"
      echo ""
      echo "  Force-shut down the entire OpenUltron stack:"
      echo "  Ultron API (:8000), Vite HUD (:5173), OmniRoute (:20128), Ollama (:11434), and Ultron desktop."
      exit 0
      ;;
    *)
      echo "Unknown option: $arg (use --help for usage)" >&2
      exit 1
      ;;
  esac
done

kill_pids_force() {
  local pids="$1"
  [[ -z "$pids" ]] && return 0
  # Try graceful SIGTERM briefly, then SIGKILL any survivor
  kill -TERM $pids 2>/dev/null || true
  sleep 0.6
  local survivors=""
  for p in $pids; do
    if kill -0 "$p" 2>/dev/null; then
      survivors="$survivors $p"
    fi
  done
  if [[ -n "${survivors// }" ]]; then
    kill -KILL $survivors 2>/dev/null || true
    sleep 0.2
  fi
}

stop_port() {
  local port="$1"
  local label="$2"
  local pids
  pids="$(lsof -tiTCP:"$port" -sTCP:LISTEN -n -P 2>/dev/null | tr '\n' ' ' || true)"
  if [[ -n "${pids// }" ]]; then
    echo "-> Force-stopping $label (:$port, PIDs: ${pids% })..."
    kill_pids_force "$pids"
  fi
}

echo "Force-shutting down OpenUltron stack..."

# 1. Ultron backend
if [[ -f "$STATE_DIR/server.pid" ]]; then
  spid="$(cat "$STATE_DIR/server.pid" 2>/dev/null || true)"
  if [[ -n "$spid" ]] && kill -0 "$spid" 2>/dev/null; then
    echo "-> Force-stopping Ultron backend (PID $spid)..."
    kill_pids_force "$spid"
  fi
  rm -f "$STATE_DIR/server.pid"
fi
stop_port "$BACKEND_PORT" "Ultron API"

# 2. Vite HUD
if [[ -f "$STATE_DIR/vite.pid" ]]; then
  vpid="$(cat "$STATE_DIR/vite.pid" 2>/dev/null || true)"
  if [[ -n "$vpid" ]] && kill -0 "$vpid" 2>/dev/null; then
    echo "-> Force-stopping Vite HUD (PID $vpid)..."
    kill_pids_force "$vpid"
  fi
  rm -f "$STATE_DIR/vite.pid"
fi
stop_port "$FRONTEND_PORT" "Vite HUD"

# 3. OmniRoute
stop_port "$OMNIROUTE_PORT" "OmniRoute"

# 4. Ultron desktop app / overlay (if running)
pkill -9 -f "openjarvis-desktop|ultron_desktop" 2>/dev/null || true

# 5. Ollama (frees Metal VRAM)
stop_port "$OLLAMA_PORT" "Ollama"

# Final port check
echo ""
for pair in "Ultron:$BACKEND_PORT" "HUD:$FRONTEND_PORT" "OmniRoute:$OMNIROUTE_PORT" "Ollama:$OLLAMA_PORT"; do
  name="${pair%%:*}"
  port="${pair##*:}"
  if lsof -iTCP:"$port" -sTCP:LISTEN -n -P >/dev/null 2>&1; then
    echo "WARNING: $name (:$port) is still listening!"
  else
    echo "$name (:$port) : STOPPED"
  fi
done
