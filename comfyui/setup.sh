#!/bin/bash
# Installs ComfyUI on this Mac (it draws on the Apple GPU through Metal), the ComfyUI-GGUF nodes and
# the FLUX.2 klein 4B model files that the n8n workflow "Novel to Story Video (Gemini)" uses.
#
#   comfyui/setup.sh            # install, or update and fill in anything missing
#   comfyui/start.sh            # then start ComfyUI whenever you make videos
#
# Everything goes into ~/ComfyUI (set COMFY_DIR to use another folder). It is safe to run again:
# ComfyUI and the GGUF nodes are updated, and model files that are already there are kept.
#
# Downloads, about 9.5 GB in all:
#   ComfyUI and its Python packages (PyTorch for Apple Silicon)       ~1.5 GB
#   flux-2-klein-4b-Q8_0.gguf  (image model, Apache-2.0, unsloth)     4.3 GB
#   Qwen3-4B-Q6_K.gguf         (its text encoder, unsloth)             3.3 GB
#   flux2-vae.safetensors      (FLUX.2 VAE, Comfy-Org)                 0.3 GB
set -euo pipefail

COMFY_DIR="${COMFY_DIR:-$HOME/ComfyUI}"
HERE="$(cd "$(dirname "$0")" && pwd)" # this folder, before any cd below
PY_VERSION="3.12" # the version ComfyUI is tested with; uv fetches it if this Mac doesn't have it
HF="https://huggingface.co"

say() { printf '\n==> %s\n' "$*"; }

if [[ "$(uname -m)" != "arm64" ]]; then
  echo "This script is for Apple Silicon Macs." >&2
  exit 1
fi
command -v git >/dev/null || { echo "git is missing: run xcode-select --install" >&2; exit 1; }
if ! command -v uv >/dev/null; then
  say "Installing uv (Python package manager)"
  if command -v brew >/dev/null; then brew install uv; else
    echo "Install uv first: https://docs.astral.sh/uv/getting-started/installation/" >&2
    exit 1
  fi
fi

say "ComfyUI in $COMFY_DIR"
if [[ -d "$COMFY_DIR/.git" ]]; then
  git -C "$COMFY_DIR" pull --ff-only
else
  git clone https://github.com/comfyanonymous/ComfyUI.git "$COMFY_DIR"
fi

say "Python $PY_VERSION environment and packages"
cd "$COMFY_DIR"
[[ -x .venv/bin/python ]] || uv venv --python "$PY_VERSION" .venv
uv pip install --python .venv/bin/python --upgrade torch torchvision torchaudio
uv pip install --python .venv/bin/python -r requirements.txt

say "ComfyUI-GGUF nodes (load the small quantized model files)"
GGUF_DIR="$COMFY_DIR/custom_nodes/ComfyUI-GGUF"
if [[ -d "$GGUF_DIR/.git" ]]; then
  git -C "$GGUF_DIR" pull --ff-only
else
  git clone https://github.com/city96/ComfyUI-GGUF.git "$GGUF_DIR"
fi
uv pip install --python .venv/bin/python -r "$GGUF_DIR/requirements.txt"

# Resumable download: a half-finished file is continued, a finished one is skipped.
fetch() {
  local url="$1" dest="$2"
  if [[ -s "$dest" ]]; then
    echo "  have $(basename "$dest")"
    return
  fi
  mkdir -p "$(dirname "$dest")"
  echo "  downloading $(basename "$dest")"
  curl -L --fail --retry 5 --retry-delay 5 -C - -o "$dest.part" "$url"
  mv "$dest.part" "$dest"
}

say "Model files"
fetch "$HF/unsloth/FLUX.2-klein-4B-GGUF/resolve/main/flux-2-klein-4b-Q8_0.gguf" \
  "$COMFY_DIR/models/diffusion_models/flux-2-klein-4b-Q8_0.gguf"
fetch "$HF/unsloth/Qwen3-4B-GGUF/resolve/main/Qwen3-4B-Q6_K.gguf" \
  "$COMFY_DIR/models/text_encoders/Qwen3-4B-Q6_K.gguf"
fetch "$HF/Comfy-Org/Flux-2-Klein-4B/resolve/main/split_files/vae/flux2-vae.safetensors" \
  "$COMFY_DIR/models/vae/flux2-vae.safetensors"

say "Done. Start ComfyUI with: $HERE/start.sh"
