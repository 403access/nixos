#!/bin/sh
# Serve the immutable snapshot and restart when the explorer replaces it.
#
# Datasette caches an immutable database for the life of the process.  The
# explorer writes a new snapshot atomically after each atlas build, so this
# wrapper exits when the file changes and Compose restarts the container.
set -eu

snapshot="${SNAPSHOT_DB:-/data/snapshot/index.db}"

while [ ! -s "$snapshot" ]; do
  echo "waiting for the first index snapshot at $snapshot" >&2
  sleep 10
done

mtime=$(stat -c %Y "$snapshot" 2>/dev/null || echo 0)
datasette --immutable "$snapshot" \
  --host 0.0.0.0 --port 3011 \
  --metadata /etc/datasette/metadata.json \
  --plugins-dir /app/plugins \
  --setting sql_time_limit_ms 10000 \
  --setting max_returned_rows 2000 &
pid=$!

while kill -0 "$pid" 2>/dev/null; do
  sleep 20
  [ -s "$snapshot" ] || continue
  now=$(stat -c %Y "$snapshot" 2>/dev/null || echo "$mtime")
  if [ "$now" != "$mtime" ]; then
    echo "snapshot changed; restarting Datasette" >&2
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
    exit 0
  fi
done

wait "$pid"
