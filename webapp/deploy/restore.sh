#!/usr/bin/env bash
# Puts a backup back. Everything saved since then is lost, so it saves the present state first.
#   sudo bash deploy/restore.sh backups/lectern-<date>.sql.gz
set -euo pipefail
PATH="$PATH:/usr/local/bin:/snap/bin" # cron doesn't look in these, and Docker from snap is in the last
file="$(realpath "${1:?Give the backup, like: sudo bash deploy/restore.sh backups/lectern-....sql.gz}")"
cd "$(dirname "$0")/.."
gzip -t "$file"
umask 077
cp "$file" "/tmp/lectern-restore.$$" # making a new backup could delete an old one
trap 'rm -f "/tmp/lectern-restore.$$"; docker compose start web' EXIT
bash deploy/backup.sh
docker compose stop web
{ echo 'DROP SCHEMA public CASCADE; CREATE SCHEMA public;'; gunzip -c "/tmp/lectern-restore.$$"; } \
  | docker compose exec -T db psql -q -v ON_ERROR_STOP=1 --single-transaction -U lectern lectern >/dev/null
echo "Restored $file."
