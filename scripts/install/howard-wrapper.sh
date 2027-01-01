#!/usr/bin/env bash
# howard-wrapper.sh — symlinked to ~/.local/bin/howard.
# Activates the managed venv and execs the real howard CLI.

OPENJARVIS_HOME="${OPENJARVIS_HOME:-$HOME/.openjarvis}"
VENV="$OPENJARVIS_HOME/.venv"

if [[ ! -d "$VENV" ]]; then
    echo "howard: venv not found at $VENV" >&2
    echo "Re-run the installer: curl -fsSL https://NielHitesh001.github.io/Howard/install.sh | bash" >&2
    exit 1
fi

exec "$VENV/bin/howard" "$@"
