#!/usr/bin/env bash
# Prepare a talk in one go: start LM Studio, run every preparation step that isn't done yet,
# then unload the models and stop LM Studio so the GPU is free again.
#
#   ./prepare.sh --deck <slides.pptx|.pdf|folder> [--docs <file or folder> ...] --out prepared/<talk_name>
#
# Extra options go straight to `prepare.py all` (e.g. --force, --title "..."). Run with -h to see them.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
LMS="$(command -v lms || echo "$HOME/.lmstudio/bin/lms")"
cd "$HERE"
# shellcheck disable=SC1091
source .venv/bin/activate

if [[ $# -eq 0 || "$1" == "-h" || "$1" == "--help" ]]; then
  sed -n '2,7p' "$0" | sed 's/^# \{0,1\}//'
  echo; python prepare.py all -h
  exit 0
fi

cleanup() {
  echo; echo "Unloading models and stopping LM Studio ..."
  "$LMS" unload --all >/dev/null 2>&1 || true
  "$LMS" server stop >/dev/null 2>&1 || true
}
trap cleanup EXIT

# Pin to the performance cores (0-11 on the test laptop; set CPU_CORES to change, or "" to not pin).
CORES="${CPU_CORES-0-11}"
PIN=()
[[ -n "$CORES" ]] && command -v taskset >/dev/null && PIN=(taskset -c "$CORES")

"$LMS" server start
"${PIN[@]}" python prepare.py all "$@"
