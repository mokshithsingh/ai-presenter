#!/usr/bin/env bash
# Looks at this server before Lectern is installed. It only reads, and changes nothing.
#   sudo bash deploy/check.sh <web address> [port]
set -u
DOMAIN="${1:?Give the web address, like: sudo bash deploy/check.sh talks.example.org}"
PORT="${2:-4230}"
[ "$(id -u)" = 0 ] || { echo "Run it with sudo: it has to read nginx's settings."; exit 1; }

bad=0
ok()   { echo "  ok    $*"; }
look() { echo "  LOOK  $*"; bad=1; }

echo "Lectern"
if ss -tlnH "sport = :$PORT" | grep -q .; then
  if docker ps --format '{{.Names}} {{.Ports}}' | grep -q "^lectern-web-1 .*:$PORT->"; then ok "Lectern itself is on port $PORT."
  else look "Port $PORT is taken. Use another number wherever the guide says $PORT."; fi
else ok "Port $PORT is free."; fi
docker compose version >/dev/null 2>&1 && ok "$(docker compose version)" || look "Docker Compose is missing."
free_gb=$(df -BG --output=avail / | tail -1 | tr -dc 0-9)
[ "$free_gb" -ge 5 ] && ok "$free_gb GB of disk is free." || look "Only $free_gb GB of disk is free. Lectern needs about 5."
free_mb=$(awk '/MemAvailable/ {print int($2/1024)}' /proc/meminfo)
[ "$free_mb" -ge 2000 ] && ok "$free_mb MB of memory is available." || look "Only $free_mb MB of memory is available. Lectern may use 1000."

echo "Web address"
here=$(getent ahostsv4 "$DOMAIN" | awk '{print $1; exit}')
if [ -z "$here" ]; then look "$DOMAIN leads nowhere yet. Set its IP address at DuckDNS."
elif ip -4 -o addr | awk '{print $4}' | cut -d/ -f1 | grep -qx "$here"; then ok "$DOMAIN leads to this server."
else look "$DOMAIN leads to $here, which is not an address of this server."; fi
six=$(getent ahostsv6 "$DOMAIN" | awk '$1 !~ /^::ffff:/ {print $1; exit}')
if [ -n "$six" ] && ! ip -6 -o addr | awk '{print $4}' | cut -d/ -f1 | grep -qx "$six"; then
  look "$DOMAIN also has the IPv6 address $six, which is not this server's. Clear it at DuckDNS."
fi

echo "nginx"
if ! command -v nginx >/dev/null; then look "There is no nginx command here, so nginx may run in a container. Stop and ask."
else
  ok "$(nginx -v 2>&1)"
  nginx -t >/dev/null 2>&1 && ok "Its settings are valid now." || look "Its settings have a problem already. Stop: 'sudo nginx -t' says what it is."
  settings=$(nginx -T 2>/dev/null)
  echo "$settings" | grep -Eq "^\s*include\s+/etc/nginx/sites-enabled/" && ok "Sites are in /etc/nginx/sites-enabled." \
    || look "It doesn't read /etc/nginx/sites-enabled. The guide says what to do then."
  echo "$settings" | grep -Eq "^\s*listen\s+[0-9]+(\.[0-9]+){3}:(80|443)\b" \
    && look "A site listens on one IP address only, which would take visitors away from Lectern. Stop and ask."
  echo "$settings" | grep -E "^\s*server_name\s" | grep -qw "$DOMAIN" && look "nginx already has a site for $DOMAIN."
  systemctl is-active --quiet nginx && ok "It runs as a system service." || look "It isn't run by systemd, so 'systemctl reload nginx' won't work. Stop and ask."
fi
command -v certbot >/dev/null && ok "$(certbot --version 2>&1)" || look "certbot is missing. The guide says how to add it."

echo
[ "$bad" = 0 ] && echo "All good." || echo "Read the lines that say LOOK before you go on."
