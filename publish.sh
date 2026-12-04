#!/bin/sh
# One-command publish helper for PhD & Postdoc Board
# Supports: ./publish.sh, ./publish.sh --login, ./publish.sh -u USER -p TOKEN
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
exec python3 "$SCRIPT_DIR/scripts/publish.py" "$@"
