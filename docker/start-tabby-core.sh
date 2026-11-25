#!/usr/bin/env bash
set -euo pipefail

export DISPLAY="${DISPLAY:-:1}"
export TABBY_DATA_DIR="${TABBY_DATA_DIR:-/data}"
export TABBY_DOCKER=1
export HOME="${HOME:-/home/tabby}"

# Wait until Xtigervnc socket is ready
for _ in $(seq 1 40); do
  if [ -S /tmp/.X11-unix/X1 ]; then
    break
  fi
  sleep 0.25
done

# Give Openbox a brief moment to register
sleep 0.8

cd /app/apps/tabby-core
ELECTRON_BIN="/app/node_modules/.bin/electron"
if [ ! -x "$ELECTRON_BIN" ]; then
  ELECTRON_BIN="/app/apps/tabby-core/node_modules/.bin/electron"
fi
exec "$ELECTRON_BIN" . --no-sandbox --disable-dev-shm-usage --disable-gpu
