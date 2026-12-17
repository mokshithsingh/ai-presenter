#!/usr/bin/env bash
# Sets up the single Python environment for the local AI presenter (Linux).
# - CPU-only PyTorch (so nothing in Python reserves VRAM; only LM Studio uses the GPU)
# - All Python deps from requirements.txt, with torch pinned so pip can't swap in a CUDA build
# - Runs check_env.py at the end
#
# Usage:  bash setup/setup_env.sh            (creates ./.venv)
#         PYTHON=python3.11 bash setup/setup_env.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
VENV="${VENV:-$ROOT/.venv}"
PYTHON="${PYTHON:-python3}"

say() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m[warn] %s\033[0m\n' "$*"; }

# ---- 1. Python version (Kokoro / misaki need 3.10-3.12) -------------------
say "Checking Python version ($PYTHON)"
PYVER="$("$PYTHON" -c 'import sys; print(f"{sys.version_info.major}.{sys.version_info.minor}")')"
case "$PYVER" in
  3.10|3.11|3.12) echo "Python $PYVER OK" ;;
  *) echo "Python $PYVER is not supported. Install 3.10-3.12 (e.g. 'sudo apt install python3.12 python3.12-venv'"
     echo "or use uv/pyenv) and rerun with PYTHON=python3.12 bash setup/setup_env.sh"; exit 1 ;;
esac

# ---- 2. System packages --------------------------------------------------
say "Checking system packages (espeak-ng, portaudio)"
MISSING=()
command -v espeak-ng >/dev/null 2>&1 || MISSING+=(espeak-ng)
if ! ldconfig -p 2>/dev/null | grep -q libportaudio; then MISSING+=(portaudio19-dev); fi
"$PYTHON" -c 'import venv, ensurepip' >/dev/null 2>&1 || MISSING+=("python${PYVER}-venv")
if [ ${#MISSING[@]} -gt 0 ]; then
  echo "Missing: ${MISSING[*]}"
  echo "Installing with sudo apt (Ctrl+C to skip and install yourself)..."
  sudo apt-get update && sudo apt-get install -y "${MISSING[@]}"
else
  echo "espeak-ng and portaudio present"
fi

# ---- 3. venv --------------------------------------------------------------
say "Creating venv at $VENV"
[ -d "$VENV" ] || "$PYTHON" -m venv "$VENV"
# shellcheck disable=SC1091
source "$VENV/bin/activate"
python -m pip install --upgrade pip wheel setuptools

# ---- 4. CPU-only torch first, then pin it ---------------------------------
say "Installing CPU-only PyTorch"
pip install torch --index-url https://download.pytorch.org/whl/cpu
TORCH_VER="$(python -c 'import torch; print(torch.__version__)')"
echo "torch==$TORCH_VER" > "$ROOT/.torch-constraint.txt"
echo "Pinned torch==$TORCH_VER (constraint file .torch-constraint.txt)"

# ---- 5. Everything else ---------------------------------------------------
say "Installing requirements.txt"
# The extra index lets pip resolve '+cpu' torch versions; the constraint stops it
# from replacing CPU torch with a CUDA wheel when another package asks for torch.
pip install -r "$ROOT/requirements.txt" \
  -c "$ROOT/.torch-constraint.txt" \
  --extra-index-url https://download.pytorch.org/whl/cpu

# ---- 6. Verify ------------------------------------------------------------
say "Running check_env.py"
python "$HERE/check_env.py" || warn "check_env.py reported problems (see above)"

say "Done. Activate with:  source $VENV/bin/activate"
