#!/usr/bin/env bash
# Saves Lectern's database (accounts, talks and questions) in backups/, and keeps the newest 14.
#   sudo bash deploy/backup.sh
set -euo pipefail
PATH="$PATH:/usr/local/bin:/snap/bin" # cron doesn't look in these, and Docker from snap is in the last
cd "$(dirname "$0")/.."
umask 077
mkdir -p backups
file="backups/lectern-$(date +%Y-%m-%d-%H%M%S).sql.gz"
trap 'rm -f "$file.part"' EXIT
docker compose exec -T db pg_dump -U lectern lectern | gzip > "$file.part"
gzip -t "$file.part"
mv "$file.part" "$file"
owner="$(stat -c %u:%g .)"
chown "$owner" backups "$file" 2>/dev/null || true
ls -1t backups/lectern-*.sql.gz | tail -n +15 | xargs -r rm --
echo "Saved $file ($(du -h "$file" | cut -f1))."
