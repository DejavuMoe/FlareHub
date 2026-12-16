#!/bin/sh
# Starts FlareHub as the unprivileged "bun" user.
#
# Images before v0.4 ran as root, so an existing ./data volume is owned by root. When the container starts as root
# (the default), ownership of the data directory is handed to "bun" once and privileges are dropped. When it is
# started as another user already (compose "user:", Kubernetes runAsUser), nothing is changed and that user must be
# able to write the data directory.
set -e

DATA_DIR="${FLAREHUB_DATA_DIR:-/app/data}"

if [ "$(id -u)" = "0" ]; then
  mkdir -p "$DATA_DIR"
  if [ "$(stat -c %u "$DATA_DIR")" != "$(id -u bun)" ] || [ -n "$(find "$DATA_DIR" -maxdepth 1 ! -user bun -print -quit)" ]; then
    chown -R bun:bun "$DATA_DIR"
  fi
  exec su-exec bun "$@"
fi

exec "$@"
