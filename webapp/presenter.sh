#!/usr/bin/env bash
# Connects the presenter on this computer to the web app, so that talks can be started from the page
# and uploads get prepared. The models are loaded only during a talk or a preparation.
#
#   bash presenter.sh on        connect to the one on your server in the background, now and at every login
#   bash presenter.sh off       stop that
#   bash presenter.sh status    whether it is on, and what it is doing
#   bash presenter.sh log       follow what it prints. Ctrl+C stops looking, not the presenter
#
#   bash presenter.sh           connect to the web app on this computer. Leave it running; Ctrl+C stops it
#   bash presenter.sh online    the same, to the one on your server
#
# The first time, `on` and `online` ask for the server's address and key. They are kept in .env.online.
# Delete that file to change them.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
UNIT=lectern-presenter.service
UNIT_FILE="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/$UNIT"

ask_settings() {
  [[ ! -e .env.online ]] || return 0
  local url key
  read -rp "Address of Lectern on the server (https://...): " url
  read -rsp "Its PRESENTER_KEY (nothing shows while you paste): " key; echo
  [[ "$url" == https://* && "$key" =~ ^[A-Za-z0-9_-]{32,}$ ]] || { echo "That isn't an https address, or not a whole key. Try again."; exit 1; }
  (umask 077; printf 'LECTERN_URL=%s\nLECTERN_KEY=%s\n' "${url%/}" "$key" > .env.online)
}

doing() { systemctl --user show "$UNIT" -p StatusText --value; }

turn_on() {
  # In a unit file, % and \ and " have a meaning of their own.
  local here path
  here="$(sed 's/[\\"]/\\&/g; s/%/%%/g' <<< "$PWD")"
  path="$(sed 's/[\\"]/\\&/g; s/%/%%/g' <<< "$PATH")"
  mkdir -p "$(dirname "$UNIT_FILE")"
  cat > "$UNIT_FILE" <<EOF
# Made by presenter.sh, which also removes it: bash presenter.sh off
[Unit]
Description=Lectern presenter
# LM Studio may need the desktop.
After=graphical-session.target
StartLimitIntervalSec=0

[Service]
Type=notify
Environment="PATH=$path"
ExecStart=/usr/bin/env bash "${here//\$/\$\$}/presenter.sh" online --wait
Restart=on-failure
RestartSec=10
# Only link.py is asked to stop. It gives present.sh the time to unload the models.
KillMode=mixed
TimeoutStopSec=75
OOMPolicy=continue

[Install]
WantedBy=graphical-session.target
EOF
  systemctl --user daemon-reload
  systemctl --user --quiet enable "$UNIT"
  systemctl --user restart "$UNIT"
  local text=""
  for _ in {1..20}; do
    text="$(doing)"
    [[ "$text" == "Connecting"* || -z "$text" ]] || break
    sleep 0.5
  done
  echo "The background presenter is on, now and after every login. $text"
}

turn_off() {
  if [[ ! -e "$UNIT_FILE" ]]; then echo "The background presenter is off already."; return; fi
  echo "Turning it off. An open talk loses its presenter ..."
  systemctl --user --quiet disable --now "$UNIT"
  rm -f "$UNIT_FILE"
  systemctl --user daemon-reload
  echo "The background presenter is off, also after the next login."
}

case "${1:-}" in
  on) ask_settings; turn_on; exit ;;
  off) turn_off; exit ;;
  status)
    if systemctl --user --quiet is-active "$UNIT"; then echo "On. $(doing)"
    elif [[ -e "$UNIT_FILE" ]]; then echo "On, but not running now. See: bash presenter.sh log"
    else echo "Off."; fi
    exit ;;
  log) exec journalctl --user -u "$UNIT" -n 40 -f -o cat ;;
  online)
    shift
    ask_settings
    set -a; source ./.env.online; set +a ;;
  ""|--wait) ;;
  *) sed -n '2,14p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
exec ../.venv/bin/python presenter/link.py "$@"
