#!/bin/sh
# Ollama for Helix's generic deployment engine. Helix only sets container args
# and env, fixes the port at 8000 and marks the pod Ready once the health path
# answers, so the model is pulled or created here, on a loopback server, before
# the real server starts. Readiness then means the model is ready.
#   AIF_OLLAMA_MODEL  a library name, hf.co/<repo>:<quant> or an OCI registry ref
#   AIF_OLLAMA_GGUF   a GGUF under /model-store (Helix mounts the model entity's
#                     fileset there); "auto" takes the first one found
#   AIF_OLLAMA_NAME   the name clients use; defaults to the pulled ref
set -eu

MODEL="${AIF_OLLAMA_MODEL:-}"
GGUF="${AIF_OLLAMA_GGUF:-}"
NAME="${AIF_OLLAMA_NAME:-$MODEL}"
SERVE_HOST="${OLLAMA_HOST:-0.0.0.0:8000}"

if [ -n "$MODEL" ] || [ -n "$GGUF" ]; then
  export OLLAMA_HOST=127.0.0.1:11434
  ollama serve &
  pid=$!
  until ollama list >/dev/null 2>&1; do sleep 1; done

  if [ -n "$GGUF" ]; then
    if [ "$GGUF" = auto ]; then
      GGUF=$(find /model-store -name '*.gguf' -type f | sort | head -n 1)
    else
      GGUF="/model-store/${GGUF#/model-store/}"
    fi
    [ -f "$GGUF" ] || { echo "no GGUF at '${GGUF}'" >&2; exit 1; }
    printf 'FROM %s\n' "$GGUF" > /tmp/Modelfile
    ollama create "${NAME:?AIF_OLLAMA_NAME is required with AIF_OLLAMA_GGUF}" -f /tmp/Modelfile
  else
    ollama pull "$MODEL"
    # serve only NAME: /v1/models is what Helix turns into model entities
    if [ "$NAME" != "$MODEL" ]; then
      ollama cp "$MODEL" "$NAME"
      ollama rm "$MODEL"
    fi
  fi

  kill "$pid"
  wait "$pid" || true
fi

export OLLAMA_HOST="$SERVE_HOST"
exec ollama serve
