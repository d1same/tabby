#!/usr/bin/env bash
set -euo pipefail

export TABBY_DISPLAY_RESOLUTION="${TABBY_DISPLAY_RESOLUTION:-1600x960}"
export TABBY_DATA_DIR="${TABBY_DATA_DIR:-/data}"

mkdir -p "${TABBY_DATA_DIR}/profiles" "${TABBY_DATA_DIR}/config" "${TABBY_DATA_DIR}/shared-files/Uploads" "${TABBY_DATA_DIR}/shared-files/Downloads"

# Add GTK file chooser bookmarks so Uploads & Downloads are 1 click away in WhatsApp/Telegram/Discord/Gmail
mkdir -p /home/tabby/.config/gtk-3.0
cat <<EOF > /home/tabby/.config/gtk-3.0/bookmarks
file://${TABBY_DATA_DIR}/shared-files/Uploads Tabby Uploads
file://${TABBY_DATA_DIR}/shared-files/Downloads Tabby Downloads
file://${TABBY_DATA_DIR}/shared-files Shared Files
EOF

# Symlink standard ~/Downloads to shared-files/Downloads
ln -sfn "${TABBY_DATA_DIR}/shared-files/Downloads" /home/tabby/Downloads

# Clean any stale X11 lock files from ungraceful container stops
rm -f /tmp/.X1-lock /tmp/.X11-unix/X1 || true

exec /usr/bin/supervisord -c /app/docker/supervisord.conf
