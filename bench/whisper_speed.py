#!/usr/bin/env python3
"""Time faster-whisper small.en vs distil-large-v3 on the CPU (int8).

For each model it measures:
  * load time (first run also downloads the model to ~/.cache/huggingface)
  * full-clip transcription: median time and real-time factor (RTF, lower is better; <0.3 is comfortable)
  * "final chunk" latency: transcribing the last 2.0 s and 3.0 s of audio, which is what you wait for
    after the speaker stops when you transcribe in chunks while they talk
  * word error rate (WER) against the known text

Audio: by default it synthesises test questions with Kokoro (also timed, so you get a Kokoro number
for free), falling back to espeak-ng. Your own voice is a better test:
  python bench/whisper_speed.py --record 8                 # record 8 s from the mic, you read REFERENCE aloud
  python bench/whisper_speed.py --audio my.wav --reference "what I said"

Settings follow the plan: device=cpu, compute_type=int8, cpu_threads=6, beam_size=1, language=en.
--device cuda runs Whisper on the GPU instead (int8_float16), next to whatever LM Studio has loaded,
and reports the VRAM it takes. It needs: pip install nvidia-cublas-cu12 "nvidia-cudnn-cu12>=9,<10"
Run it pinned to P-cores like the real thing, e.g.:  taskset -c 0-11 python bench/whisper_speed.py
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import statistics
import subprocess
import sys
import tempfile
import time

import numpy as np

SR = 16000
DEFAULT_TEXT = [
    "How much revenue did the company make in the third quarter, and how does that compare to last year?",
    "Can you go back to the slide about customer churn and explain why it went down?",
    "What are the biggest risks you see for the European data region next year?",
]


# ----------------------------------------------------------------------------- audio
def load_16k(path: str) -> np.ndarray:
    """Read any soundfile-supported file as mono float32 at 16 kHz.
    (Avoids faster-whisper's PyAV decoder, which breaks with some newer `av` releases;
    the live loop feeds numpy arrays from the mic anyway.)"""
    import soundfile as sf
    wav, sr = sf.read(path, dtype="float32", always_2d=True)
    wav = wav.mean(axis=1)
    if sr != SR:
        try:
            from math import gcd
            from scipy.signal import resample_poly
            g = gcd(SR, sr)
            wav = resample_poly(wav, SR // g, sr // g).astype(np.float32)
        except ImportError:
            n = int(len(wav) * SR / sr)
            wav = np.interp(np.linspace(0, len(wav) - 1, n), np.arange(len(wav)), wav).astype(np.float32)
    return wav


def synth_kokoro(text: str, out: str, threads: int) -> float:
    import soundfile as sf
    import torch
    torch.set_num_threads(threads)
    from kokoro import KPipeline
    t0 = time.perf_counter()
    pipe = KPipeline(lang_code="a")
    t_load = time.perf_counter() - t0
    t1 = time.perf_counter()
    chunks = [np.asarray(audio) for _, _, audio in pipe(text, voice="af_heart")]
    t_synth = time.perf_counter() - t1
    wav = np.concatenate(chunks)
    sf.write(out, wav, 24000)
    dur = len(wav) / 24000
    print(f"Kokoro: load {t_load:.2f}s, synth {t_synth:.2f}s for {dur:.1f}s audio "
          f"(RTF {t_synth / dur:.2f}, {threads} threads)")
    return dur


def synth_espeak(text: str, out: str) -> None:
    subprocess.run(["espeak-ng", "-v", "en-us", "-s", "160", "-w", out, text], check=True)
    print("Audio synthesised with espeak-ng (robotic voice; WER will be pessimistic)")


def record(seconds: float, out: str, reference: str) -> None:
    import sounddevice as sd
    import soundfile as sf
    print(f"\nRead this aloud after the beep ({seconds:.0f} s):\n  \"{reference}\"\n")
    time.sleep(1.0)
    print("** recording **")
    audio = sd.rec(int(seconds * SR), samplerate=SR, channels=1, dtype="float32")
    sd.wait()
    sf.write(out, audio[:, 0], SR)
    print(f"saved {out}")


# ----------------------------------------------------------------------------- metrics
def norm(s: str) -> list[str]:
    return re.sub(r"[^a-z0-9' ]+", " ", s.lower()).split()


def wer(ref: str, hyp: str) -> float:
    r, h = norm(ref), norm(hyp)
    d = list(range(len(h) + 1))
    for i in range(1, len(r) + 1):
        prev, d[0] = d[0], i
        for j in range(1, len(h) + 1):
            cur = d[j]
            d[j] = min(d[j] + 1, d[j - 1] + 1, prev + (r[i - 1] != h[j - 1]))
            prev = cur
    return d[len(h)] / max(1, len(r))


def transcribe(model, audio: np.ndarray, beam: int) -> tuple[str, float]:
    t0 = time.perf_counter()
    segs, _ = model.transcribe(audio, language="en", beam_size=beam, vad_filter=False,
                               condition_on_previous_text=False, without_timestamps=True)
    text = " ".join(s.text.strip() for s in segs)  # generator: work happens here
    return text, time.perf_counter() - t0


def cpu_temp() -> str:
    try:
        out = subprocess.run(["sensors", "-j"], capture_output=True, text=True, timeout=5).stdout
        data = json.loads(out)
        temps = [v for chip in data.values() if isinstance(chip, dict)
                 for feat in chip.values() if isinstance(feat, dict)
                 for k, v in feat.items() if k.endswith("_input") and "temp" in k]
        return f"{max(temps):.0f}C" if temps else "n/a"
    except Exception:  # noqa: BLE001
        return "n/a (install lm-sensors)"


# ----------------------------------------------------------------------------- GPU
def preload_cuda_libs() -> None:
    """Load cuBLAS/cuDNN from the nvidia-*-cu12 pip packages, so no LD_LIBRARY_PATH is needed."""
    import ctypes
    import glob
    import importlib.util

    for pkg, libs in (("nvidia.cublas", ["libcublasLt.so.12", "libcublas.so.12"]),
                      ("nvidia.cudnn", ["libcudnn*.so.9"])):
        spec = importlib.util.find_spec(pkg)
        if not spec or not spec.submodule_search_locations:
            sys.exit(f"--device cuda needs {pkg.replace('.', '-')}-cu12: "
                     'pip install nvidia-cublas-cu12 "nvidia-cudnn-cu12>=9,<10"')
        libdir = os.path.join(list(spec.submodule_search_locations)[0], "lib")
        for pattern in libs:
            for f in sorted(glob.glob(os.path.join(libdir, pattern))):
                ctypes.CDLL(f, mode=ctypes.RTLD_GLOBAL)


def gpu_mib(pid: int | None = None) -> int | None:
    """Total VRAM used, or (with pid) what this process holds, from nvidia-smi."""
    try:
        if pid is None:
            out = subprocess.run(["nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits"],
                                 capture_output=True, text=True, timeout=10).stdout
            return int(out.split()[0])
        out = subprocess.run(["nvidia-smi", "--query-compute-apps=pid,used_memory", "--format=csv,noheader,nounits"],
                             capture_output=True, text=True, timeout=10).stdout
        return sum(int(m) for p, m in (l.split(",") for l in out.strip().splitlines()) if int(p) == pid) or None
    except (OSError, ValueError, IndexError, subprocess.TimeoutExpired):
        return None


# ----------------------------------------------------------------------------- main
def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--models", nargs="+", default=["small.en", "distil-large-v3"])
    ap.add_argument("--threads", type=int, default=6, help="cpu_threads for Whisper (P-cores)")
    ap.add_argument("--tts-threads", type=int, default=4)
    ap.add_argument("--beam", type=int, default=1)
    ap.add_argument("--repeat", type=int, default=3)
    ap.add_argument("--audio", help="use this audio file instead of synthesising")
    ap.add_argument("--reference", help="what is said in --audio / --record (for WER)")
    ap.add_argument("--record", type=float, metavar="SECONDS", help="record from the mic instead")
    ap.add_argument("--device", choices=["cpu", "cuda"], default="cpu")
    ap.add_argument("--json", help="write results to this file")
    a = ap.parse_args()
    compute = "int8" if a.device == "cpu" else "int8_float16"
    if a.device == "cuda":
        preload_cuda_libs()

    os.environ.setdefault("OMP_NUM_THREADS", str(a.threads))
    print(f"Python {sys.version.split()[0]}, cpu_count={os.cpu_count()}, "
          f"affinity={len(os.sched_getaffinity(0))} CPUs, temp at start {cpu_temp()}")

    tmp = tempfile.mkdtemp(prefix="whisperbench_")
    clips: list[tuple[str, str]] = []  # (path, reference)
    if a.audio:
        clips.append((a.audio, a.reference or ""))
    elif a.record:
        ref = a.reference or DEFAULT_TEXT[0]
        p = os.path.join(tmp, "mic.wav"); record(a.record, p, ref); clips.append((p, ref))
    else:
        use_kokoro = True
        for i, text in enumerate(DEFAULT_TEXT):
            p = os.path.join(tmp, f"q{i}.wav")
            try:
                if not use_kokoro:
                    raise RuntimeError("skipped")
                synth_kokoro(text, p, a.tts_threads)
            except Exception as e:  # noqa: BLE001
                if not shutil.which("espeak-ng"):
                    sys.exit(f"Kokoro failed ({e}) and espeak-ng is missing; pass --audio file.wav")
                if use_kokoro:
                    print(f"[warn] Kokoro failed ({type(e).__name__}: {e}); falling back to espeak-ng")
                use_kokoro = False
                synth_espeak(text, p)
            clips.append((p, text))

    audios = [(load_16k(p), ref) for p, ref in clips]
    total_audio = sum(len(x) for x, _ in audios) / SR
    print(f"{len(audios)} clip(s), {total_audio:.1f}s of audio total\n")

    from faster_whisper import WhisperModel
    summary = []
    for name in a.models:
        print(f"=== {name}  ({a.device}, {compute}, cpu_threads={a.threads}, beam={a.beam})")
        vram_before = gpu_mib() if a.device == "cuda" else None
        t0 = time.perf_counter()
        model = WhisperModel(name, device=a.device, compute_type=compute, cpu_threads=a.threads)
        t_load = time.perf_counter() - t0
        print(f"load: {t_load:.2f}s (includes download on first run)")
        transcribe(model, audios[0][0][: SR * 2], a.beam)  # warm-up

        full_times, rtfs, wers, chunk2, chunk3 = [], [], [], [], []
        for audio, ref in audios:
            dur = len(audio) / SR
            times = []
            for _ in range(a.repeat):
                text, dt = transcribe(model, audio, a.beam); times.append(dt)
            m = statistics.median(times)
            full_times.append(m); rtfs.append(m / dur)
            w = wer(ref, text) if ref else float("nan"); wers.append(w)
            for secs, bucket in ((2.0, chunk2), (3.0, chunk3)):
                tail = audio[-int(secs * SR):]
                bucket.append(statistics.median(transcribe(model, tail, a.beam)[1] for _ in range(a.repeat)))
            print(f"  {dur:4.1f}s clip -> {m:.2f}s (RTF {m / dur:.2f}), WER {w:.1%}")
            print(f"     ref: {ref}")
            print(f"     hyp: {text}")
        row = {
            "model": name, "load_s": round(t_load, 2),
            "full_median_s": round(statistics.median(full_times), 3),
            "rtf_median": round(statistics.median(rtfs), 3),
            "chunk2s_median_s": round(statistics.median(chunk2), 3),
            "chunk3s_median_s": round(statistics.median(chunk3), 3),
            "wer_mean": round(statistics.fmean(wers), 3) if all(w == w for w in wers) else None,
            "cpu_temp_after": cpu_temp(),
            "device": a.device,
        }
        if a.device == "cuda":
            row["vram_whisper_mib"] = gpu_mib(os.getpid())
            row["vram_total_before_mib"], row["vram_total_after_mib"] = vram_before, gpu_mib()
            print(f"VRAM: {row['vram_whisper_mib']} MiB for Whisper; GPU total "
                  f"{vram_before} -> {row['vram_total_after_mib']} MiB")
        summary.append(row)
        del model
        print()

    print("=== SUMMARY (lower is better)")
    print(f"{'model':<18} {'load':>6} {'clip':>6} {'RTF':>5} {'2s chunk':>9} {'3s chunk':>9} {'WER':>6} {'temp':>6}")
    for r in summary:
        w = f"{r['wer_mean']:.1%}" if r["wer_mean"] is not None else "-"
        print(f"{r['model']:<18} {r['load_s']:6.2f} {r['full_median_s']:6.2f} {r['rtf_median']:5.2f} "
              f"{r['chunk2s_median_s']:9.2f} {r['chunk3s_median_s']:9.2f} {w:>6} {r['cpu_temp_after']:>6}")
    print("\nHow to read it: the '2s/3s chunk' column is roughly the Whisper share of the reply delay.\n"
          "The plan budgets 0.3-0.5 s for it. If distil-large-v3 is over ~0.7 s per 3 s chunk, use small.en.")
    if a.json:
        with open(a.json, "w") as f:
            json.dump({"device": a.device, "threads": a.threads, "beam": a.beam, "results": summary}, f, indent=2)
        print(f"results -> {a.json}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
