#!/usr/bin/env python3
"""Self-check for the local AI presenter environment.

Checks:
  * Python version, every package imports (with versions)
  * torch is the CPU-only build (no VRAM reserved by Python)
  * espeak-ng + audio devices (portaudio) available
  * CPU topology: which logical CPUs are P-cores (for taskset / thread pinning)
  * GPU VRAM now (nvidia-smi) and which processes hold it
  * LM Studio server reachable, which models are loaded

Usage:  python setup/check_env.py [--base-url http://localhost:1234/v1]
Exit code 0 = all required checks passed.
"""
from __future__ import annotations

import argparse
import importlib
import json
import shutil
import subprocess
import sys
import urllib.request
from collections import defaultdict

OK, WARN, FAIL = "\033[32mOK  \033[0m", "\033[33mWARN\033[0m", "\033[31mFAIL\033[0m"
failures = 0


def report(status: str, msg: str) -> None:
    global failures
    if status == FAIL:
        failures += 1
    print(f"[{status}] {msg}")


def run(cmd: list[str]) -> str | None:
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=15, check=True).stdout
    except Exception:
        return None


def check_python() -> None:
    v = sys.version_info
    if (3, 10) <= (v.major, v.minor) <= (3, 12):
        report(OK, f"Python {v.major}.{v.minor}.{v.micro}")
    else:
        report(FAIL, f"Python {v.major}.{v.minor} (need 3.10-3.12 for kokoro)")


def check_packages() -> None:
    pkgs = {
        "openai": "openai", "faster_whisper": "faster-whisper", "ctranslate2": "ctranslate2",
        "silero_vad": "silero-vad", "kokoro": "kokoro", "pocket_tts": "pocket-tts", "soundfile": "soundfile",
        "sounddevice": "sounddevice", "sentence_transformers": "sentence-transformers",
        "lancedb": "lancedb", "websockets": "websockets", "numpy": "numpy",
    }
    for mod, name in pkgs.items():
        try:
            m = importlib.import_module(mod)
            report(OK, f"{name} {getattr(m, '__version__', '')}".rstrip())
        except Exception as e:  # noqa: BLE001
            report(FAIL, f"{name} import failed: {type(e).__name__}: {e}")


def check_torch() -> None:
    try:
        import torch
    except Exception as e:  # noqa: BLE001
        report(FAIL, f"torch import failed: {e}")
        return
    cuda_build = torch.version.cuda
    if cuda_build is None and not torch.cuda.is_available():
        report(OK, f"torch {torch.__version__} is CPU-only (reserves no VRAM)")
    else:
        report(FAIL, f"torch {torch.__version__} is a CUDA build (cuda={cuda_build}). "
                     "Reinstall: pip install --force-reinstall torch --index-url https://download.pytorch.org/whl/cpu")
    report(OK, f"torch CPU threads default = {torch.get_num_threads()}")


def check_system_audio() -> None:
    if shutil.which("espeak-ng"):
        report(OK, "espeak-ng found")
    else:
        report(FAIL, "espeak-ng missing: sudo apt install espeak-ng")
    try:
        import sounddevice as sd
        devs = sd.query_devices()
        n_in = sum(1 for d in devs if d["max_input_channels"] > 0)
        n_out = sum(1 for d in devs if d["max_output_channels"] > 0)
        di, do = sd.default.device
        report(OK if n_in and n_out else WARN,
               f"audio devices: {n_in} input, {n_out} output (default in={di}, out={do})")
    except Exception as e:  # noqa: BLE001
        report(WARN, f"sounddevice could not list devices: {e}")


def check_cpu() -> None:
    # Parseable output works on old and new util-linux (the --json form prints bare '-' on some).
    out = run(["lscpu", "--parse=CPU,CORE"])
    if not out:
        report(WARN, "lscpu not available; can't detect P-cores")
        return
    rows = [ln.split(",") for ln in out.splitlines() if ln and not ln.startswith("#")]
    by_core: dict[str, list[int]] = defaultdict(list)
    for cpu, core in rows:
        by_core[core].append(int(cpu))
    # Hybrid Intel: P-cores have 2 hyperthreads, E-cores have 1.
    p_cpus = sorted(c for core, cpus in by_core.items() if len(cpus) == 2 for c in cpus)
    e_cpus = sorted(c for core, cpus in by_core.items() if len(cpus) == 1 for c in cpus)
    print(f"       logical CPUs={len(rows)}, physical cores={len(by_core)}")
    if p_cpus and e_cpus:
        report(OK, f"P-core logical CPUs: {compact(p_cpus)}  |  E-core CPUs: {compact(e_cpus)}")
        print(f"       pin the presenter to P-cores with:  taskset -c {compact(p_cpus)} python presenter.py")
    else:
        report(WARN, "could not split P/E cores from lscpu; check `lscpu --all --extended` by hand")
    gov = run(["cat", "/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor"])
    prof = run(["powerprofilesctl", "get"])
    if gov:
        print(f"       cpufreq governor: {gov.strip()}")
    if prof:
        status = OK if "performance" in prof else WARN
        report(status, f"power profile: {prof.strip()} (want 'performance' for talks/benchmarks)")


def compact(nums: list[int]) -> str:
    """[0,1,2,3,8] -> '0-3,8'"""
    if not nums:
        return ""
    out, start, prev = [], nums[0], nums[0]
    for n in nums[1:] + [None]:  # type: ignore[list-item]
        if n is not None and n == prev + 1:
            prev = n
            continue
        out.append(f"{start}-{prev}" if start != prev else f"{start}")
        if n is not None:
            start = prev = n
    return ",".join(out)


def check_gpu() -> None:
    out = run(["nvidia-smi", "--query-gpu=name,memory.total,memory.used,memory.free,driver_version",
               "--format=csv,noheader,nounits"])
    if not out:
        report(WARN, "nvidia-smi not found or failed (is the NVIDIA driver installed?)")
        return
    for line in out.strip().splitlines():
        name, total, used, free, drv = [x.strip() for x in line.split(",")]
        report(OK, f"GPU {name}: {used}/{total} MiB used, {free} MiB free (driver {drv})")
        if int(total) < 7500:
            report(WARN, f"GPU has {total} MiB; the plan assumes 8 GB")
    procs = run(["nvidia-smi", "--query-compute-apps=pid,process_name,used_memory",
                 "--format=csv,noheader,nounits"])
    if procs and procs.strip():
        print("       processes holding VRAM (compute):")
        for line in procs.strip().splitlines():
            print(f"         {line}")
        if "python" in procs.lower():
            report(WARN, "a python process holds VRAM; only LM Studio and Whisper (~0.4 GB) should use the GPU")


def check_lmstudio(base_url: str) -> None:
    try:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))  # never proxy localhost
        with opener.open(base_url.rstrip("/") + "/models", timeout=5) as r:
            data = json.load(r)
        ids = [m["id"] for m in data.get("data", [])]
        report(OK, f"LM Studio server reachable at {base_url} ({len(ids)} models listed)")
        q = [i for i in ids if "qwen3.5-9b" in i.lower() and "vl" not in i.lower()]
        report(OK if q else WARN, f"Qwen3.5-9B model id: {q[0] if q else 'not found in /v1/models'}")
    except Exception as e:  # noqa: BLE001
        report(WARN, f"LM Studio server not reachable at {base_url}: {e}  (start it: `lms server start`)")
        return
    ps = run(["lms", "ps"])
    if ps:
        print("       `lms ps` (models currently loaded):")
        for line in ps.strip().splitlines():
            print(f"         {line}")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--base-url", default="http://localhost:1234/v1")
    args = ap.parse_args()
    print("== Python & packages"); check_python(); check_packages(); check_torch()
    print("\n== System audio"); check_system_audio()
    print("\n== CPU"); check_cpu()
    print("\n== GPU"); check_gpu()
    print("\n== LM Studio"); check_lmstudio(args.base_url)
    print(f"\n{'ALL REQUIRED CHECKS PASSED' if failures == 0 else f'{failures} REQUIRED CHECK(S) FAILED'}")
    return 0 if failures == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
