"""Speech in and out: Pocket TTS or Kokoro text-to-speech (CPU) and faster-whisper speech-to-text (GPU).

Pocket TTS (Kyutai, 100M parameters, CC-BY-4.0 weights) clones a voice from a short recording and
streams: the first sound of a sentence comes out in under 0.1 s. Its voice-cloning weights are in a
gated Hugging Face repo: accept the terms at https://huggingface.co/kyutai/pocket-tts and run
`hf auth login` once. Kokoro-82M is the fallback: fixed voices, no cloning, no streaming.

Whisper runs on the GPU next to LM Studio's model: small.en in int8_float16 takes about 0.4 GB
and transcribes a few seconds of speech in under 0.1 s. It needs the CUDA libraries from the
nvidia-cublas-cu12 and nvidia-cudnn-cu12 pip packages (in requirements.txt); torch stays CPU-only.
Set device="cpu" to keep it off the GPU.
"""
from __future__ import annotations

import io
import os
import re
import threading
import time
from pathlib import Path

import numpy as np

TTS_RATE = 24000   # Pocket TTS and Kokoro output
STT_RATE = 16000   # Whisper input

# Which voice engine speaks the narration and the answers.
#   "pocket": Pocket TTS, cloning VOICE_SAMPLE (or one of its built-in voices, e.g. "michael", "alba").
#   "kokoro": Kokoro, with TTS.VOICE below.
# After changing any of these, re-record the narration: python prepare.py narrate --out prepared/<deck> --force
ENGINE = "pocket"
# A clean 5-20 s recording of the voice to clone (WAV), or a built-in Pocket TTS voice name.
# Only clone a voice with its owner's permission. The web app sets PRESENTER_VOICE for one talk at a time.
VOICE_SAMPLE = os.environ.get("PRESENTER_VOICE") or str(
    Path(__file__).resolve().parent.parent / "voices" / "presenter.wav")
# Pocket TTS sampling temperature. Its default, 0.3, is safe but flat; 0.6 gives more natural rises and
# falls on questions and emphasis (picked by ear, December 2026). Above ~0.9 emphasis gets odd.
POCKET_TEMPERATURE = 0.6


def voice_id() -> str:
    """Names the current voice, so narration recorded with another one is redone."""
    if ENGINE == "pocket":
        import hashlib

        p = Path(VOICE_SAMPLE)
        sample = hashlib.sha256(p.read_bytes()).hexdigest()[:12] if p.exists() else VOICE_SAMPLE
        return f"pocket:{sample}@{POCKET_TEMPERATURE}"
    return f"kokoro:{TTS.VOICE}@{TTS.SPEED}"


def make_tts(threads: int = 4):
    """The voice engine chosen by ENGINE."""
    return PocketTTS(VOICE_SAMPLE, threads=threads) if ENGINE == "pocket" else TTS(threads=threads)


class _Speaker:
    def stream(self, text: str):
        """Float32 audio pieces at TTS_RATE as they are made (one piece if the engine can't stream)."""
        yield self.synth(text)

    def wav_bytes(self, text: str) -> tuple[bytes, float]:
        """WAV file bytes and duration in seconds."""
        import soundfile as sf

        audio = self.synth(text)
        buf = io.BytesIO()
        sf.write(buf, audio, TTS_RATE, format="WAV", subtype="PCM_16")
        return buf.getvalue(), len(audio) / TTS_RATE


class PocketTTS(_Speaker):
    """Pocket TTS on the CPU, speaking in a cloned voice. Streams in 80 ms pieces."""

    def __init__(self, voice: str = VOICE_SAMPLE, threads: int = 4):
        import torch

        from pocket_tts import TTSModel  # importing it sets torch to 1 thread for the whole process

        torch.set_num_threads(threads)   # put it back: the search model shares the setting
        self.model = TTSModel.load_model(temp=POCKET_TEMPERATURE)
        if self.model.sample_rate != TTS_RATE:
            raise RuntimeError(f"Pocket TTS speaks at {self.model.sample_rate} Hz, expected {TTS_RATE}")
        if os.sep in voice and not os.path.exists(voice):
            raise FileNotFoundError(f"voice sample not found: {voice} (see VOICE_SAMPLE in presenter/speech.py)")
        self.state = self.model.get_state_for_audio_prompt(voice)
        self.voice = voice
        self.lock = threading.Lock()   # one sentence at a time: the model isn't thread-safe

    def stream(self, text: str):
        text = _speakable(text)
        if not text:
            return
        with self.lock:
            for piece in self.model.generate_audio_stream(self.state, text):
                yield piece.reshape(-1).numpy().astype(np.float32, copy=False)

    def synth(self, text: str) -> np.ndarray:
        pieces = list(self.stream(text))
        return np.concatenate(pieces) if pieces else np.zeros(0, dtype=np.float32)


class TTS(_Speaker):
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
