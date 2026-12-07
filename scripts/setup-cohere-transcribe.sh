#!/bin/sh
# Idempotent install of the local Cohere Transcribe 2 engine for Council's
# /transcribe ("engine":"cohere"). Everything lives outside the repo:
#   ~/.botference/cohere/.venv   python 3.12 venv (torch, transformers from git main)
#   ~/.botference/cohere/hf      Hugging Face cache (~4.7 GB of weights)
# Re-running only fills in what is missing. Needs uv and network once; after
# that the worker runs fully offline (HF_HUB_OFFLINE=1).
set -eu
ROOT="${BOTFERENCE_COHERE_HOME:-$HOME/.botference/cohere}"
UV="${UV:-$(command -v uv || echo /opt/homebrew/bin/uv)}"
RID="CohereLabs/cohere-transcribe-2.0"
mkdir -p "$ROOT/hf"
if [ ! -x "$ROOT/.venv/bin/python" ]; then
  "$UV" venv --python 3.12 "$ROOT/.venv"
fi
PY="$ROOT/.venv/bin/python"
if ! "$PY" -c "import torch, transformers, accelerate, librosa, soundfile" >/dev/null 2>&1; then
  "$UV" pip install --python "$PY" torch accelerate librosa soundfile \
    "transformers[torch,audio] @ git+https://github.com/huggingface/transformers"
fi
if ! HF_HOME="$ROOT/hf" HF_HUB_OFFLINE=1 "$PY" -c "
from huggingface_hub import snapshot_download
snapshot_download('$RID')" >/dev/null 2>&1; then
  HF_HOME="$ROOT/hf" "$PY" -c "
from huggingface_hub import snapshot_download
snapshot_download('$RID')"
fi
echo "cohere transcribe installed at $ROOT"
