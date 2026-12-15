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
for _ in $(seq 1 25); do
  if [ -S /tmp/pulse/native ]; then
    break
  fi
  sleep 0.2
done
pactl set-default-sink output 2>/dev/null || true

# Preset initial RandR viewport from the 8192x4096 virtual Xvfb canvas;
# Selkies dynamic resize automatically adapts to the browser window on connect.
INIT_RES="${TABBY_DISPLAY_RESOLUTION:-1600x960}"
/usr/bin/selkies resize "${INIT_RES}" || true

STREAM_MODE="${TABBY_STREAM_MODE:-websockets}"
ENCODER="${TABBY_SELKIES_ENCODER:-h264enc}"
FULLCOLOR="${TABBY_SELKIES_FULLCOLOR:-true}"
RATE_CONTROL="${TABBY_SELKIES_RATE_CONTROL:-cbr}"
BITRATE="${TABBY_SELKIES_BITRATE:-12000}"
VIDEO_CRF="${TABBY_SELKIES_CRF:-18}"
MAX_QP="${TABBY_SELKIES_MAX_QP:-32}"
PAINTOVER_CRF="${TABBY_SELKIES_PAINTOVER_CRF:-14}"
FPS="${TABBY_SELKIES_FPS:-60}"
BACKPRESSURE="${TABBY_SELKIES_BACKPRESSURE:-12}"

EXTRA_ARGS=()

# Hardware GPU detection (/dev/dri for Intel QuickSync / AMD VA-API or NVIDIA NVENC)
DRI_NODE="${TABBY_DRI_NODE:-/dev/dri/renderD128}"
if [ -r "${DRI_NODE}" ] && [ -w "${DRI_NODE}" ]; then
  echo "[selkies] Hardware GPU detected (${DRI_NODE}) — enabling VA-API hardware encoding"
  EXTRA_ARGS+=("--encode-dri=${DRI_NODE}" "--auto-gpu=true")
elif [ -e "${DRI_NODE}" ]; then
  echo "[selkies] WARNING: ${DRI_NODE} exists but is not readable/writable by $(id). On Unraid run 'chmod -R 777 /dev/dri' or add '--group-add' for the host render/video GID."
else
  echo "[selkies] No /dev/dri GPU mounted — using multi-threaded CPU x264. Add '--device=/dev/dri' in Unraid Extra Parameters for hardware encoding."
fi

/usr/bin/selkies gpu-probe 2>/dev/null | sed 's/^/[selkies-gpu] /' || true

# Optional single-port WebRTC UDP multiplexing (e.g. TABBY_WEBRTC_UDP_PORT=59000 with -p 59000:59000/udp)
if [ -n "${TABBY_WEBRTC_UDP_PORT:-}" ] && [ "${TABBY_WEBRTC_UDP_PORT}" != "0" ]; then
  EXTRA_ARGS+=("--webrtc-udp-mux-port=${TABBY_WEBRTC_UDP_PORT}")
fi

if [ -n "${TABBY_WEBRTC_PUBLIC_IP:-}" ]; then
  EXTRA_ARGS+=("--webrtc-public-ip=${TABBY_WEBRTC_PUBLIC_IP}")
fi

if [ -n "${TABBY_STUN_HOST:-}" ]; then
  EXTRA_ARGS+=("--stun-host=${TABBY_STUN_HOST}")
fi

export XAUTHORITY="${XAUTHORITY:-/tmp/runtime-tabby/Xauthority}"

if [ -n "${TABBY_TURN_HOST:-}" ]; then
  EXTRA_ARGS+=("--turn-host=${TABBY_TURN_HOST}" "--turn-port=${TABBY_TURN_PORT:-443}")
  # Pass TURN credentials via environment variables so they never appear in /proc/<pid>/cmdline
  if [ -n "${TABBY_TURN_SHARED_SECRET:-}" ]; then
    export SELKIES_TURN_SHARED_SECRET="${TABBY_TURN_SHARED_SECRET}"
  elif [ -n "${TABBY_TURN_USERNAME:-}" ]; then
    export SELKIES_TURN_USERNAME="${TABBY_TURN_USERNAME}"
    export SELKIES_TURN_PASSWORD="${TABBY_TURN_PASSWORD:-}"
  fi
fi

# Require per-boot Basic Auth on internal loopback Selkies so renderer/SSRF cannot connect directly to 127.0.0.1:8081
SELKIES_AUTH_FLAG="--enable-basic-auth=false"
if [ -r /tmp/runtime-tabby/.selkies-token ]; then
  SELKIES_TOKEN="$(cat /tmp/runtime-tabby/.selkies-token)"
  if [ -n "${SELKIES_TOKEN}" ]; then
    export SELKIES_BASIC_AUTH_PASSWORD="${SELKIES_TOKEN}"
    SELKIES_AUTH_FLAG="--enable-basic-auth=true"
    EXTRA_ARGS+=("--basic-auth-user=tabby")
  fi
fi

echo "[selkies] Starting mode=${STREAM_MODE} encoder=${ENCODER} fullcolor=${FULLCOLOR} rc=${RATE_CONTROL} bitrate=${BITRATE}kbps max_qp=${MAX_QP} paintover_crf=${PAINTOVER_CRF} fps=${FPS} queue=${BACKPRESSURE}"

exec /usr/bin/selkies \
  --mode="${STREAM_MODE}" \
  --addr=127.0.0.1 \
  --port="${TABBY_SELKIES_PORT:-8081}" \
  --subfolder=/stream \
  "${SELKIES_AUTH_FLAG}" \
  --enable-https=false \
  --encoder="${ENCODER}" \
  --video-fullcolor="${FULLCOLOR}" \
  --rate-control-mode="${RATE_CONTROL}" \
  --video-bitrate="${BITRATE},1000-50000" \
  --video-crf="${VIDEO_CRF},5-50" \
  --video-max-qp="${MAX_QP}" \
  --use-paint-over-quality=true \
  --video-paintover-crf="${PAINTOVER_CRF},5-50" \
  --framerate="${FPS},15-120" \
  --use-css-scaling=false \
  --congestion-control=true \
  --backpressure-queue-size="${BACKPRESSURE}" \
  --audio-enabled=true \
  --audio-on-start=true \
  --audio-device-name=output.monitor \
  --audio-bitrate=128000 \
  --audio-frame-duration-ms=10 \
  --microphone-enabled=true \
  --microphone-on-start=false \
  --enable-resize=true \
  --enable-cursors=true \
  --enable-clipboard=true \
  --file-transfers=none \
  --ui-title=Tabby \
  --ui-show-logo=false \
  --ui-layout=default \
  --ui-sidebar-show-files=false \
  --ui-sidebar-show-apps=false \
  --ui-sidebar-show-sharing=false \
  --ui-sidebar-show-gamepads=false \
  "${EXTRA_ARGS[@]}"
