#!/bin/bash
# Starts ComfyUI for the n8n workflow "Novel to Story Video (Gemini)". Leave it running while
# videos are made; stop it with Ctrl+C. Install it first with comfyui/setup.sh.
#
# It listens on this Mac only (127.0.0.1:8188). n8n, in Docker, still reaches it at
# http://host.docker.internal:8188, because Docker Desktop passes that address to the Mac's localhost.
# Open http://127.0.0.1:8188 to watch the queue or try prompts yourself.
set -euo pipefail

COMFY_DIR="${COMFY_DIR:-$HOME/ComfyUI}"
if [[ ! -x "$COMFY_DIR/.venv/bin/python" ]]; then
  echo "ComfyUI isn't installed in $COMFY_DIR yet: run $(dirname "$0")/setup.sh first." >&2
  exit 1
fi
cd "$COMFY_DIR"
# Operations Metal can't run yet fall back to the CPU instead of failing.
export PYTORCH_ENABLE_MPS_FALLBACK=1
exec .venv/bin/python main.py --listen 127.0.0.1 --port 8188 --preview-method none "$@"
