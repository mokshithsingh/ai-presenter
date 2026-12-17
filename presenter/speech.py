"""Speech in and out: Kokoro text-to-speech (CPU) and faster-whisper speech-to-text (GPU).

Whisper runs on the GPU next to LM Studio's model: small.en in int8_float16 takes about 0.4 GB
and transcribes a few seconds of speech in under 0.1 s. It needs the CUDA libraries from the
nvidia-cublas-cu12 and nvidia-cudnn-cu12 pip packages (in requirements.txt); torch stays CPU-only.
Set device="cpu" to keep it off the GPU.
"""
from __future__ import annotations

import io
import os
import re
import time

import numpy as np

TTS_RATE = 24000   # Kokoro output
STT_RATE = 16000   # Whisper input


class TTS:
    """Kokoro-82M on the CPU."""

    # The voice for narration and answers. The first letter sets the accent: a = American, b = British.
    # Male voices: am_michael, am_fenrir, am_puck, bm_george, bm_fable, bm_lewis (more in Kokoro's repo).
    # After changing these, re-record: python prepare.py narrate --out prepared/<deck> --force
    VOICE = "bm_fable"
    SPEED = 0.9  # 1.0 is Kokoro's normal pace; a little slower is easier to follow

    def __init__(self, voice: str = VOICE, threads: int = 4, speed: float = SPEED):
        import torch

        torch.set_num_threads(threads)
        from kokoro import KPipeline

        self.pipe = KPipeline(lang_code=voice[0], repo_id="hexgrad/Kokoro-82M")
        self.voice, self.speed = voice, speed

    def synth(self, text: str) -> np.ndarray:
        chunks = [np.asarray(a, dtype=np.float32) for _, _, a in self.pipe(_speakable(text), voice=self.voice,
                                                                              speed=self.speed)]
        return np.concatenate(chunks) if chunks else np.zeros(0, dtype=np.float32)

    def wav_bytes(self, text: str) -> tuple[bytes, float]:
        """WAV file bytes and duration in seconds."""
        import soundfile as sf

        audio = self.synth(text)
        buf = io.BytesIO()
        sf.write(buf, audio, TTS_RATE, format="WAV", subtype="PCM_16")
        return buf.getvalue(), len(audio) / TTS_RATE


def _speakable(text: str) -> str:
    return re.sub(r"[*_#`]+", "", text).strip()


def preload_cuda_libs() -> bool:
    """Load cuBLAS/cuDNN from the nvidia-*-cu12 pip packages, so no LD_LIBRARY_PATH is needed."""
    import ctypes
    import glob
    import importlib.util

    for pkg, patterns in (("nvidia.cublas", ["libcublasLt.so.12", "libcublas.so.12"]),
                          ("nvidia.cudnn", ["libcudnn*.so.9"])):
        spec = importlib.util.find_spec(pkg)
        if not spec or not spec.submodule_search_locations:
            return False
        libdir = os.path.join(list(spec.submodule_search_locations)[0], "lib")
        for pattern in patterns:
            for f in sorted(glob.glob(os.path.join(libdir, pattern))):
                ctypes.CDLL(f, mode=ctypes.RTLD_GLOBAL)
    return True


def gpu_free_mib() -> int | None:
    """Free VRAM in MiB from nvidia-smi, or None if it can't be read."""
    import subprocess

    try:
        out = subprocess.run(["nvidia-smi", "--query-gpu=memory.free", "--format=csv,noheader,nounits"],
                             capture_output=True, text=True, timeout=10).stdout
        return int(out.split()[0])
    except (OSError, ValueError, IndexError, subprocess.TimeoutExpired):
        return None


def ram_available_mib() -> int | None:
    try:
        for line in open("/proc/meminfo"):
            if line.startswith("MemAvailable:"):
                return int(line.split()[1]) // 1024
    except OSError:
        pass
    return None


class STT:
    """faster-whisper; GPU by default, CPU as a fallback."""

    def __init__(self, model: str = "small.en", device: str = "cuda", cpu_threads: int = 6):
        from faster_whisper import WhisperModel

        self.name, self.cpu_threads = model, cpu_threads
        if device == "cuda" and not preload_cuda_libs():
            print("  [warn] CUDA libraries for Whisper not installed "
                  "(pip install nvidia-cublas-cu12 'nvidia-cudnn-cu12>=9,<10'): using the CPU")
            device = "cpu"
        compute = "int8_float16" if device == "cuda" else "int8"
        try:
            self.model = WhisperModel(model, device=device, compute_type=compute, cpu_threads=cpu_threads)
        except Exception as e:  # noqa: BLE001  (no GPU, driver problem...)
            if device == "cpu":
                raise
            print(f"  [warn] Whisper on the GPU failed ({e}); using the CPU")
            device, compute = "cpu", "int8"
            self.model = WhisperModel(model, device=device, compute_type=compute, cpu_threads=cpu_threads)
        self.device = device
        self.transcribe(np.zeros(STT_RATE, dtype=np.float32))  # warm up

    def transcribe(self, audio: np.ndarray) -> tuple[str, float]:
        t0 = time.perf_counter()
        try:
            text = self._run(audio)
        except RuntimeError as e:  # e.g. CUDA out of memory: carry on with Whisper on the CPU
            if self.device == "cpu":
                raise
            print(f"  [warn] Whisper on the GPU failed ({e}); switching to the CPU")
            from faster_whisper import WhisperModel

            self.model = WhisperModel(self.name, device="cpu", compute_type="int8", cpu_threads=self.cpu_threads)
            self.device = "cpu"
            text = self._run(audio)
        return text, time.perf_counter() - t0

    def _run(self, audio: np.ndarray) -> str:
        segs, _ = self.model.transcribe(audio, language="en", beam_size=1, vad_filter=False,
                                        condition_on_previous_text=False, without_timestamps=True)
        return " ".join(s.text.strip() for s in segs).strip()
