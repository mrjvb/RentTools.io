#!/bin/bash
# Online SQLite backup for the self-hosted Docker setup.
# Keeps 14 daily copies plus a tarball of uploads. Run from cron, e.g.:
#   15 3 * * * /opt/renttools/deploy/selfhost/backup.sh >> /var/log/renttools-backup.log 2>&1
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
DEST="${BACKUP_DIR:-$HERE/backups}"
KEEP_DAYS="${KEEP_DAYS:-14}"
STAMP="$(date +%Y%m%d-%H%M)"
mkdir -p "$DEST"

# Write the backup inside the mounted data dir, then move it out.
docker compose -f "$HERE/compose.yml" --env-file "$HERE/.env" exec -T app \
  sqlite3 /app/data/prod.db ".backup '/app/data/.backup-$STAMP.db'"
mv "$HERE/data/.backup-$STAMP.db" "$DEST/prod-$STAMP.db"

if ! sqlite3 "$DEST/prod-$STAMP.db" "PRAGMA integrity_check;" 2>/dev/null | grep -q '^ok$'; then
  # Host may lack sqlite3; fall back to a size check.
  [ -s "$DEST/prod-$STAMP.db" ] || { echo "[$(date -Is)] FATAL empty backup"; exit 2; }
fi

tar -czf "$DEST/uploads-$STAMP.tar.gz" -C "$HERE" uploads
find "$DEST" -name 'prod-*.db' -mtime +"$KEEP_DAYS" -delete
find "$DEST" -name 'uploads-*.tar.gz' -mtime +"$KEEP_DAYS" -delete
echo "[$(date -Is)] OK $DEST/prod-$STAMP.db"
