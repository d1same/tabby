#!/usr/bin/env bash
set -euo pipefail

XAUTH_FILE="${XAUTHORITY:-/tmp/runtime-tabby/Xauthority}"
AUTH_ARGS=()
if [ -r "${XAUTH_FILE}" ] && [ -s "${XAUTH_FILE}" ]; then
  AUTH_ARGS=(-auth "${XAUTH_FILE}")
fi

/usr/bin/Xvfb :1 -screen 0 8192x4096x24 -s 0 -dpms \
  +extension COMPOSITE +extension DAMAGE +extension GLX +extension RANDR \
  +extension RENDER +extension MIT-SHM +extension XFIXES +extension XTEST \
  +iglx +render -nolisten tcp "${AUTH_ARGS[@]}" -noreset &
XVFB_PID=$!

has_electron() {
  for f in /proc/[0-9]*/cmdline; do
    if [ -r "$f" ] && tr '\0' ' ' < "$f" 2>/dev/null | grep -q "electron"; then
      return 0
    fi
  done
  return 1
}

# Keep Xvfb alive briefly on SIGTERM so Electron can flush SQLite cookies & workspace.json cleanly without Xlib fatal IO exit
cleanup() {
  for _ in $(seq 1 70); do
    if ! has_electron; then
      break
    fi
    sleep 0.1
  done
  kill -TERM "$XVFB_PID" 2>/dev/null || true
  wait "$XVFB_PID" 2>/dev/null || true
  exit 0
}

trap cleanup TERM INT
wait "$XVFB_PID"
