#!/usr/bin/env sh
# Build the Linux x86_64 / CPython 3.13 offline engine bundle.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
exec "${PYTHON:-python3}" "$root/scripts/chatgpt_setup.py" bundle "$@"
