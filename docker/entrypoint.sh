#!/usr/bin/env bash
set -euo pipefail

export TABBY_DISPLAY_RESOLUTION="${TABBY_DISPLAY_RESOLUTION:-1600x960}"
export TABBY_DATA_DIR="${TABBY_DATA_DIR:-/data}"

mkdir -p "${TABBY_DATA_DIR}/profiles" "${TABBY_DATA_DIR}/config" "${TABBY_DATA_DIR}/shared-files/Uploads" "${TABBY_DATA_DIR}/shared-files/Downloads"

if [ ! -w "${TABBY_DATA_DIR}/config" ]; then
  echo "[tabby] ERROR: ${TABBY_DATA_DIR}/config is not writable by $(id). Current perms: $(ls -ld "${TABBY_DATA_DIR}/config")" >&2
  echo "[tabby] Check that your container mount path has NO trailing spaces (must be '/data/config') and run: chown -R 1001:1001 /mnt/user/appdata/tabby" >&2
fi

# Add GTK file chooser bookmarks so Uploads & Downloads are 1 click away in WhatsApp/Telegram/Discord/Gmail
mkdir -p /home/tabby/.config/gtk-3.0
cat <<EOF > /home/tabby/.config/gtk-3.0/bookmarks
file://${TABBY_DATA_DIR}/shared-files/Uploads Tabby Uploads
file://${TABBY_DATA_DIR}/shared-files/Downloads Tabby Downloads
file://${TABBY_DATA_DIR}/shared-files Shared Files
EOF

# Symlink standard ~/Downloads to shared-files/Downloads and persist ~/.pki across container updates
ln -sfn "${TABBY_DATA_DIR}/shared-files/Downloads" /home/tabby/Downloads
mkdir -p "${TABBY_DATA_DIR}/profiles/.pki"
ln -sfn "${TABBY_DATA_DIR}/profiles/.pki" /home/tabby/.pki

# Clean any stale X11, PulseAudio, or Chromium Singleton lock files from ungraceful container stops / hostname changes
rm -f /tmp/.X1-lock /tmp/.X11-unix/X1 /tmp/pulse/native \
  "${TABBY_DATA_DIR}/profiles/SingletonLock" \
  "${TABBY_DATA_DIR}/profiles/SingletonSocket" \
  "${TABBY_DATA_DIR}/profiles/SingletonCookie" || true
mkdir -p /tmp/pulse /tmp/runtime-tabby
chmod 700 /tmp/pulse /tmp/runtime-tabby

# Generate per-boot X11 MIT-MAGIC-COOKIE-1 authority (avoids running Xvfb with -ac)
rm -f /tmp/runtime-tabby/Xauthority /tmp/runtime-tabby/.selkies-token
umask 077
XCOOKIE="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
touch /tmp/runtime-tabby/Xauthority
chmod 600 /tmp/runtime-tabby/Xauthority
if command -v xauth >/dev/null 2>&1; then
  xauth -f /tmp/runtime-tabby/Xauthority add :1 . "${XCOOKIE}"
fi
export XAUTHORITY="/tmp/runtime-tabby/Xauthority"

# Generate per-boot Selkies loopback Basic Auth password (read only by start-selkies.sh & tabby-gateway)
SELKIES_TOKEN="$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')"
printf '%s' "${SELKIES_TOKEN}" > /tmp/runtime-tabby/.selkies-token
chmod 600 /tmp/runtime-tabby/.selkies-token
umask 022

exec /usr/bin/supervisord -c /app/docker/supervisord.conf
