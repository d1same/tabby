#!/usr/bin/env bash
set -euo pipefail

export DISPLAY="${DISPLAY:-:1}"
export TABBY_DATA_DIR="${TABBY_DATA_DIR:-/data}"
export TABBY_DOCKER=1
export HOME="${HOME:-/home/tabby}"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/tmp/runtime-tabby}"
export PULSE_SERVER="${PULSE_SERVER:-unix:/tmp/pulse/native}"

# Wait until Xvfb socket is ready
for _ in $(seq 1 40); do
  if [ -S /tmp/.X11-unix/X1 ]; then
    break
  fi
  sleep 0.25
done

# Give Openbox a brief moment to register
sleep 0.6

cd /app/apps/tabby-core
ELECTRON_BIN="/app/node_modules/.bin/electron"
if [ ! -x "$ELECTRON_BIN" ]; then
  ELECTRON_BIN="/app/apps/tabby-core/node_modules/.bin/electron"
fi

# Auto-detect Intel/AMD GPU passthrough (/dev/dri) on Unraid; otherwise use fast CPU Skia 2D rendering (avoids SwiftShader ReadPixels stalls)
GPU_FLAGS=(--disable-gpu --disable-software-rasterizer --disable-accelerated-2d-canvas --disable-gpu-rasterization)
if [ -r /dev/dri/renderD128 ] && [ -w /dev/dri/renderD128 ]; then
  echo "[tabby-core] Hardware GPU detected (/dev/dri/renderD128) — enabling accelerated rendering"
  GPU_FLAGS=(--enable-gpu-rasterization --enable-zero-copy --ignore-gpu-blocklist)
fi

exec "$ELECTRON_BIN" . \
  --no-sandbox \
  --disable-dev-shm-usage \
  --disable-smooth-scrolling \
  --wm-window-animations-disabled \
  --disable-blink-features=AutomationControlled \
  "${GPU_FLAGS[@]}"
