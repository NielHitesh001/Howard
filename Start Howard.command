#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

# Ensure Homebrew, Conda, Cargo, and user-installed Node (nvm) are on PATH when launched from Finder.
export PATH="/opt/homebrew/bin:/opt/anaconda3/bin:/usr/local/bin:$HOME/.cargo/bin:$PATH"
if [ -s "$HOME/.nvm/nvm.sh" ]; then
  # shellcheck disable=SC1090
  source "$HOME/.nvm/nvm.sh" >/dev/null 2>&1 || true
fi

if [ ! -x ".venv/bin/python" ]; then
  echo "[X] Howard isn't installed in this folder yet (.venv is missing)."
  echo ""
  echo "    Install it with uv (https://docs.astral.sh/uv/) in this folder:"
  echo "      uv sync --extra desktop --extra voice --extra howard-desktop --extra browser"
  echo "      cd frontend && npx -y npm@11.19.0 ci && cd .."
  echo ""
  read -r -p "Press Enter to close..." _
  exit 1
fi

case "${1:-}" in
  --desktop)
    shift
    exec .venv/bin/python -m howard.howard_desktop --open "$@"
    ;;
  --setup)
    shift
    exec .venv/bin/python -m howard.launcher --setup --no-start "$@"
    ;;
  *)
    exec uv run --no-sync howard gui "$@"
    ;;
esac
