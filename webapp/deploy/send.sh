#!/usr/bin/env bash
# Run this on your laptop. It copies Lectern, or prepared decks, to the server over ssh.
#   bash deploy/send.sh <you@server> app                    the web application, first time or an update
#   bash deploy/send.sh <you@server> deck <deck> [...]      decks from prepared/, such as: faultline
# Settings (.env files) are never copied, and nothing outside ~/lectern on the server is touched.
set -euo pipefail
usage() { sed -n '3,4p' "$0" | sed 's/^# *//'; exit 1; }
[ $# -ge 2 ] || usage
TO="$1"; WHAT="$2"; shift 2
cd "$(dirname "$0")/../.."
command -v rsync >/dev/null || { echo "rsync is missing. Install it with: sudo apt install rsync"; exit 1; }

# One connection for everything, so that a password is asked for once.
SOCKET_DIR="$(mktemp -d)"
SSH="ssh -o ControlMaster=auto -o ControlPath=$SOCKET_DIR/%C -o ControlPersist=60"
trap '$SSH -O exit "$TO" 2>/dev/null || true; rm -rf "$SOCKET_DIR"' EXIT
send() { rsync -rlptz --chmod=D700,F600 -e "$SSH" "$@"; }

case "$WHAT" in
  app)
    $SSH "$TO" 'umask 077; mkdir -p lectern/webapp lectern/prepared lectern/sources lectern/data/users'
    # --delete removes files that an update no longer has. What is excluded here is left alone there.
    send --delete --include='/.env.example' --exclude='.env*' --exclude=node_modules --exclude=dist \
      --exclude=backups --exclude=__pycache__ webapp/ "$TO:lectern/webapp/"
    echo "Sent the application."
    ;;
  deck)
    [ $# -ge 1 ] || usage
    for deck in "$@"; do
      deck="$(basename "$deck")"
      [ -f "prepared/$deck/manifest.json" ] || { echo "There is no prepared deck in prepared/$deck."; exit 1; }
      # The pages need these. The search index and the models stay on the laptop.
      send "prepared/$deck/slides" "prepared/$deck/audio" "prepared/$deck/slides.json" "prepared/$deck/chunks.jsonl" \
        "$TO:lectern/prepared/$deck/"
      python3 - "prepared/$deck/manifest.json" <<'PY' | while IFS= read -r document; do
import json, sys
for full in json.load(open(sys.argv[1])).get("docs", []):
    if "/sources/" in full:
        print("sources/" + full.split("/sources/", 1)[1])
PY
        if [ -e "$document" ]; then send --relative "$document" "$TO:lectern/" < /dev/null
        else echo "  Not found, so not sent: $document"; fi
      done
      send "prepared/$deck/manifest.json" "$TO:lectern/prepared/$deck/" # last: this makes it show up
      echo "Sent $deck."
    done
    ;;
  *) usage ;;
esac
