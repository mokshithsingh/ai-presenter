#!/bin/sh
# Makes the private settings file (.env) once. It never changes one that is already there.
#   sh setup.sh                             on your own computer
#   sh setup.sh talks.example.org [port]    on a server, with the address people open
set -eu
cd "$(dirname "$0")"

if [ "$(id -u)" = 0 ]; then
  echo "Run this as yourself, without sudo."
  exit 1
fi

if [ -e .env ]; then
  echo ".env is already there, so nothing was changed. Edit it by hand to add keys."
  exit 0
fi

printf 'Your email address (you will sign in with it): '
read -r email
case "$email" in
  *[!A-Za-z0-9@._%+-]* | '' | @* | *@ ) echo "That doesn't look like an email address."; exit 1 ;;
  *@*.*) ;;
  *) echo "That doesn't look like an email address."; exit 1 ;;
esac

secret() { od -An -N32 -tx1 /dev/urandom | tr -d ' \n'; }

if [ $# -ge 1 ]; then
  case "$1" in *[!a-z0-9.-]* | *..* | .* | *. ) echo "Give the address without https://, like talks.example.org"; exit 1 ;; *.*) ;; *) echo "That isn't a web address."; exit 1 ;; esac
  url="https://$1" port="${2:-4230}" proxy=1
else
  url=http://localhost:8080 port=8080 proxy=0
fi

umask 077
# Where uploads go. It has to be yours, because Lectern runs as you.
mkdir -p ../data/users
sed -e "s|^OWNER_EMAIL=.*|OWNER_EMAIL=$email|" \
    -e "s|^APP_SECRET=.*|APP_SECRET=$(secret)|" \
    -e "s|^DB_PASSWORD=.*|DB_PASSWORD=$(secret)|" \
    -e "s|^PRESENTER_KEY=.*|PRESENTER_KEY=$(secret)|" \
    -e "s|^PUBLIC_URL=.*|PUBLIC_URL=$url|" \
    -e "s|^PORT=.*|PORT=$port|" \
    -e "s|^TRUST_PROXY=.*|TRUST_PROXY=$proxy|" \
    -e "s|^LECTERN_UID=.*|LECTERN_UID=$(id -u)|" \
    -e "s|^LECTERN_GID=.*|LECTERN_GID=$(id -g)|" .env.example > .env
if [ $# -ge 1 ]; then echo "Made .env. Next, add the Google and Gmail keys to it: nano .env"
else echo "Made .env. Next, start Lectern with: docker compose up -d --build"; fi
