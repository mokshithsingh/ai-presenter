#!/usr/bin/env bash
# Present a prepared talk: start LM Studio, run the live presenter (it loads Qwen3.5-9B, Whisper and
# the voice, and opens http://localhost:8765). Press Ctrl+C to finish: the models are unloaded and
# LM Studio is stopped, so the GPU is free again.
#
#   ./present.sh --out prepared/<talk_name>
#
# Extra options go straight to present.py (e.g. --port 8800, --stt-device cpu). Run with -h to see them.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
LMS="$(command -v lms || echo "$HOME/.lmstudio/bin/lms")"
cd "$HERE"
# shellcheck disable=SC1091
source .venv/bin/activate

if [[ $# -eq 0 || "$1" == "-h" || "$1" == "--help" ]]; then
  sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'
  echo; python present.py -h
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
"${PIN[@]}" python present.py "$@"
