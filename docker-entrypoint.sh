#!/bin/sh
set -eu

DATA_DIR="$(dirname "${QUANTPILOT_DB_PATH:-/app/data/quantpilot.db}")"
BACKUP_DIR="${QUANTPILOT_BACKUP_DIR:-/app/data/backups}"

mkdir -p "$DATA_DIR" "$BACKUP_DIR"

# Railway, Render, and Docker often mount fresh persistent volumes as root:root.
# Fix ownership once at boot, then drop privileges permanently to the unprivileged node user.
if [ "$(id -u)" = "0" ]; then
  chown -R node:node "$DATA_DIR" "$BACKUP_DIR"
  exec setpriv --reuid=node --regid=node --init-groups "$@"
fi

exec "$@"
