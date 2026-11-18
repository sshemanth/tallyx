#!/bin/sh
set -eu

DB_PATH="${LEDGER_DB:-/data/tallyx.db}"
DB_DIR="$(dirname "$DB_PATH")"
mkdir -p "$DB_DIR"

if [ -n "${LITESTREAM_GCS_BUCKET:-}" ]; then
  REPLICA_URL="gcs://${LITESTREAM_GCS_BUCKET}/tallyx.db"
  echo "Restoring SQLite database from ${REPLICA_URL} if present..."
  litestream restore -if-db-not-exists -if-replica-exists -o "$DB_PATH" "$REPLICA_URL"
  echo "Starting Tallyx with live Litestream replication -> ${REPLICA_URL}"
  exec litestream replicate -exec "npx tsx src/server.ts" "$DB_PATH" "$REPLICA_URL"
else
  echo "Starting Tallyx without Litestream replication (DB: ${DB_PATH})"
  exec npx tsx src/server.ts
fi
