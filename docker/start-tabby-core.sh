#!/usr/bin/env bash
set -euo pipefail

export DISPLAY="${DISPLAY:-:1}"
export TABBY_DATA_DIR="${TABBY_DATA_DIR:-/data}"
export TABBY_DOCKER=1
export TABBY_GATEWAY_INTERNAL_URL="${TABBY_GATEWAY_INTERNAL_URL:-http://127.0.0.1:${TABBY_GATEWAY_PORT:-8080}}"
export HOME="${HOME:-/home/tabby}"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/tmp/runtime-tabby}"
export XAUTHORITY="${XAUTHORITY:-/tmp/runtime-tabby/Xauthority}"
export PULSE_SERVER="${PULSE_SERVER:-unix:/tmp/pulse/native}"

# Wait until Xvfb socket is ready
for _ in $(seq 1 40); do
  if [ -S /tmp/.X11-unix/X1 ]; then
    break
  fi
  sleep 0.25
done

# Wait until PulseAudio socket is ready so Chromium attaches directly to the `output` sink
for _ in $(seq 1 25); do
  if [ -S /tmp/pulse/native ]; then
    break
  fi
  sleep 0.2
done
pactl set-default-sink output 2>/dev/null || true

# Give Openbox a brief moment to register
sleep 0.6

cd /app/apps/tabby-core
ELECTRON_BIN="/app/node_modules/.bin/electron"
if [ ! -x "$ELECTRON_BIN" ]; then
  ELECTRON_BIN="/app/apps/tabby-core/node_modules/.bin/electron"
fi

# On headless Xvfb, fast CPU Skia avoids GLX/EGL black-screen issues while Selkies uses /dev/dri directly for VA-API encoding.
# Set TABBY_ELECTRON_GPU=true to also opt Electron into experimental /dev/dri EGL acceleration.
GPU_FLAGS=(--disable-gpu --disable-software-rasterizer --disable-accelerated-2d-canvas --disable-gpu-rasterization)
if [ "${TABBY_ELECTRON_GPU:-false}" = "true" ] && [ -r /dev/dri/renderD128 ] && [ -w /dev/dri/renderD128 ]; then
  echo "[tabby-core] Hardware GPU opted in (/dev/dri/renderD128) — enabling Electron EGL acceleration"
  GPU_FLAGS=(--use-gl=angle --use-angle=gl-egl --enable-gpu-rasterization --ignore-gpu-blocklist)
fi

exec "$ELECTRON_BIN" . \
  --no-sandbox \
  --password-store=basic \
  --disable-dev-shm-usage \
  --disable-smooth-scrolling \
  --wm-window-animations-disabled \
  --disable-background-timer-throttling \
  --disable-backgrounding-occluded-windows \
  --disable-renderer-backgrounding \
  "${GPU_FLAGS[@]}"
