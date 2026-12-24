"""Makes speech in a recorded voice, on the CPU. link.py runs it between talks.

Reads one job as JSON on stdin:
  folder      where to put the sound
  recording   WAV file of the voice
  check       {text, words} that the person was asked to read, or null when it was checked before
  items       [{n, sentences}], one for each slide
Prints a line that starts with @ for each finished item, or for a problem that the person should see.
"""
from __future__ import annotations

import difflib
import json
import os
import re
import sys
from pathlib import Path

PROJECT = Path(__file__).resolve().parents[2]
sys.path[0] = str(PROJECT)  # `presenter` is the project's package, not the folder of this file

import numpy as np  # noqa: E402
import soundfile as sf  # noqa: E402

from presenter import speech  # noqa: E402

THREADS = 6
BARS = 40               # like wavPeaks() in server/src/library.js
QUIET = 0.02            # peaks below this are background noise at best
LOUD = 0.7              # what the loudest moment is brought to


def say(**message) -> None:
    print("@" + json.dumps(message), flush=True)


def give_up(problem: str):
    say(problem=problem)
    sys.exit(1)


def words(text: str) -> list[str]:
    return re.findall(r"[a-z]+", text.lower().replace("'", ""))


def tidy(sound: np.ndarray, rate: int) -> np.ndarray:
    """Cuts the silence before and after the words, and evens out how loud recordings are."""
    size = rate // 50
    levels = np.sqrt(np.mean(sound[: len(sound) // size * size].reshape(-1, size) ** 2, axis=1))
    top = float(np.percentile(levels, 95))
    if top < QUIET / 2:
        give_up("The recording is too quiet. Move closer to the microphone and try again.")
    spoken = np.flatnonzero(levels > top / 10)
    start, end = max(0, spoken[0] - 10) * size, (spoken[-1] + 11) * size
    sound = sound[start:end]
    return np.clip(sound * (LOUD / np.percentile(np.abs(sound), 99.9)), -1, 1)


def check(sound: np.ndarray, rate: int, asked: dict) -> None:
    """The person must have read the text they were given, with the words that were new this time."""
    at = np.arange(0, len(sound) * speech.STT_RATE // rate) * rate / speech.STT_RATE
    heard, _ = speech.STT(device="cpu", cpu_threads=THREADS).transcribe(
        np.interp(at, np.arange(len(sound)), sound).astype(np.float32))
    print(f"Heard: {heard}")
    said = words(heard)
    alike = difflib.SequenceMatcher(None, words(asked["text"]), said, autojunk=False).ratio()
    new = sum(any(difflib.SequenceMatcher(None, w, s).ratio() > 0.75 for s in said) for w in asked["words"])
    if alike < 0.6 or new < 2:
        give_up("The words didn't match the text. Read the text as it is shown, in a quiet room, and try again.")


def peaks(sound: np.ndarray) -> list[float] | None:
    if len(sound) < BARS:
        return None
    size = len(sound) // BARS
    levels = np.sqrt(np.mean(sound[: size * BARS].reshape(BARS, size) ** 2, axis=1))
    return [round(float(v), 3) for v in levels / (levels.max() or 1)]


def main() -> None:
    job = json.load(sys.stdin)
    cores = set(range(12)) & os.sched_getaffinity(0)  # the fast ones on the laptop, like prepare.sh
    if cores:
        os.sched_setaffinity(0, cores)
    recording = Path(job["recording"])
    sound, rate = sf.read(recording, dtype="float32")
    sound = tidy(sound, rate)
    if job["check"]:
        check(sound, rate, job["check"])
    sf.write(recording, sound, rate, subtype="PCM_16")
    voice = speech.PocketTTS(str(recording), threads=THREADS)
    for item in job["items"]:
        parts, captions, at = [], [], 0.0
        for sentence in item["sentences"]:
            part = voice.synth(sentence)
            captions.append([round(at, 2), sentence])
            parts.append(part)
            at += len(part) / speech.TTS_RATE
        whole = np.concatenate(parts) if parts else np.zeros(0, dtype=np.float32)
        file = Path(job["folder"]) / f"{item['n']}.flac"
        sf.write(file, whole, speech.TTS_RATE, subtype="PCM_16")
        print(f"Part {item['n']}: {at:.1f}s of speech")
        say(n=item["n"], seconds=round(at, 2), captions=captions, peaks=peaks(whole), file=str(file))


if __name__ == "__main__":
    main()
