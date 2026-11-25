#!/usr/bin/env bash
set -euo pipefail

export DISPLAY="${DISPLAY:-:1}"
export HOME="${HOME:-/home/tabby}"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/tmp/runtime-tabby}"
export PULSE_SERVER="${PULSE_SERVER:-unix:/tmp/pulse/native}"
export SELKIES_WAYLAND="false"

# Wait for Xvfb socket to come online
for _ in $(seq 1 40); do
  if [ -S /tmp/.X11-unix/X1 ]; then
    break
  fi
  sleep 0.25
done

# Disable X11 screen blanking / DPMS so the stream never goes black when idle
xset s off 2>/dev/null || true
xset s noblank 2>/dev/null || true
xset -dpms 2>/dev/null || true

# Briefly wait for PulseAudio socket so Selkies initializes audio/mic cleanly
for _ in $(seq 1 20); do
  if [ -S /tmp/pulse/native ]; then
    break
  fi
  sleep 0.2
done

# Preset initial RandR viewport from the 8192x4096 virtual Xvfb canvas;
# Selkies dynamic resize automatically adapts to the browser window on connect.
INIT_RES="${TABBY_DISPLAY_RESOLUTION:-1600x960}"
/usr/bin/selkies resize "${INIT_RES}" || true

exec /usr/bin/selkies \
  --mode=websockets \
  --addr=127.0.0.1 \
  --port="${TABBY_SELKIES_PORT:-8081}" \
  --subfolder=/stream \
  --enable-basic-auth=false \
  --enable-https=false \
  --encoder="${TABBY_SELKIES_ENCODER:-h264enc}" \
  --enable-resize=true \
  --enable-clipboard=true \
  --file-transfers=none \
  --ui-title=Tabby \
  --ui-show-logo=false \
  --ui-layout=default \
  --ui-sidebar-show-files=false \
  --ui-sidebar-show-apps=false \
  --ui-sidebar-show-sharing=false \
  --ui-sidebar-show-gamepads=false
