#!/usr/bin/env python3
"""The live presenter: slides in your browser, narration, and push-to-talk questions.

  python present.py --out prepared/<deck>
  then open http://localhost:8765 (it opens by itself unless you pass --no-browser)

Before the talk the deck must be prepared, exported and narrated:
  python prepare.py all ...   (or: export + narrate after editing scripts)

In the page:
  Space (hold)   push to talk: ask a question out loud, release when done
  P              play / pause the narration
  Right / Left   next / previous slide
  R              return to where the talk was interrupted and continue
  F              fullscreen        Tab   show or hide the presenter panel
You can also type a question in the box at the bottom.

Models: Qwen3.5-9B in LM Studio (GPU) answers and picks slides, Whisper small.en transcribes on
the GPU next to it, Pocket TTS (or Kokoro) speaks the answers on the CPU, Qwen3-Embedding searches on
the CPU.
"""
from __future__ import annotations

import argparse
import asyncio
import itertools
import json
import re
import struct
import sys
import time
import webbrowser
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from presenter.config import Config  # noqa: E402
from presenter import live_prompt  # noqa: E402

WEB = HERE / "presenter" / "web"
STATIC = {"/": ("index.html", "text/html; charset=utf-8"),
          "/app.js": ("app.js", "text/javascript; charset=utf-8"),
          "/style.css": ("style.css", "text/css; charset=utf-8")}
MAX_QUESTION_S = 30  # push-to-talk longer than this is cut
OPENERS = ["Sure.", "Okay.", "Right."]  # spoken straight away while the answer is worked out
FOLLOWUP = "Any more questions?"         # asked after every answer
GO_AHEAD = "Go ahead."                   # the reply to a bare "yes"
# Short replies to "Any more questions?" that end the questions without asking the model.
_DONE = re.compile(r"(?:no|nope|nah|not really|none|nothing|no more( questions)?|no questions|no thanks?( you)?|"
                   r"that'?s (all|it|fine|good)|(we'?re|i'?m|all) (good|fine|done|set)|all good|"
                   r"(you can |please |let'?s |go ahead and )?(continue|carry on|go on|move on|keep going|resume)"
                   r"( (with )?the (talk|presentation))?|thanks?( you)?|thank you( very much| so much)?|okay|ok)", re.I)
_YES = re.compile(r"(?:yes|yeah|yep|yup|sure|i do|i have one|one more)", re.I)


def _short_reply(text: str, pattern: re.Pattern) -> bool:
    """True if the whole reply is made of these phrases, e.g. "No, thanks. You can continue." """
    parts = [p.strip() for p in re.split(r"[,.!?;]+|\band\b", text.lower()) if p.strip()]
    return bool(parts) and len(text.split()) <= 10 and all(pattern.fullmatch(p) for p in parts)
def pcm16(audio: np.ndarray) -> bytes:
    """Float audio -> 16-bit little-endian samples, as the page plays them."""
    return (np.clip(audio, -1.0, 1.0) * 32767).astype("<i2").tobytes()


WHISPER_VRAM_MIB = 700   # small.en int8_float16 uses ~400 MiB; keep some room
RAM_NEEDED_MIB = 3500    # embeddings + the voice + Whisper + the server, on top of LM Studio


class Presenter:
    def __init__(self, out: Path, cfg: Config, stt_device: str):
        from presenter.lmstudio import LMStudio
        from presenter.qa import QA
        from presenter.speech import ENGINE, STT, make_tts

        self.out = out
        self.slides = json.loads((out / "slides.json").read_text())
        self.deck = json.loads((out / "live" / "deck.json").read_text())
        narration = out / "audio" / "narration.json"
        self.narration = json.loads(narration.read_text()) if narration.exists() else {}
        missing = [s["n"] for s in self.slides if not (out / "audio" / f"slide_{s['n']:03d}.wav").exists()]
        if missing:
            print(f"  [warn] no narration for slides {missing}: run `python prepare.py narrate --out {out}`")

        from presenter.speech import gpu_free_mib, ram_available_mib

        t = time.perf_counter()
        print(f"Loading the answer model (LM Studio), search, Whisper and {'Pocket TTS' if ENGINE == 'pocket' else 'Kokoro'} ...")
        lm = LMStudio(cfg)
        loaded = lm.loaded()
        if len(loaded) > 1:
            print(f"  [warn] {len(loaded)} models are loaded in LM Studio: {[m['identifier'] for m in loaded]}"
                  + (" (unloading the extra ones)" if lm.manage else ". Unload all but the answer model."))
        self.qa = QA(out, cfg, lm)  # with model management on, this leaves only the answer model loaded
        self.qa.warm_up()
        free = gpu_free_mib()
        if stt_device == "cuda" and free is not None and free < WHISPER_VRAM_MIB:
            print(f"  [warn] only {free} MiB of VRAM free after the answer model: Whisper goes on the CPU. "
                  "Close other programs using the GPU (nvidia-smi lists them) to put it back on the GPU.")
            stt_device = "cpu"
        self.stt = STT(device=stt_device, cpu_threads=cfg.cpu_threads)
        self.tts = make_tts(threads=cfg.cpu_threads)
        self.voice_name = "Pocket TTS" if ENGINE == "pocket" else "Kokoro"
        self.tts.synth("Ready.")
        # Short openers, spoken the moment a question is heard, while the model works out the answer.
        # Made once here, so playing one costs nothing. Neutral on purpose: they must fit any question.
        self.openers = [] if self.qa.fast else [(t, pcm16(self.tts.synth(t))) for t in OPENERS]
        self.next_opener = itertools.cycle(range(len(self.openers)))
        self.fixed = {t: pcm16(self.tts.synth(t)) for t in (FOLLOWUP, GO_AHEAD)}
        ram, free = ram_available_mib(), gpu_free_mib()
        print(f"Ready in {time.perf_counter() - t:.0f}s (Whisper on {self.stt.device}). "
              f"Free now: {free if free is not None else '?'} MiB VRAM, {ram if ram is not None else '?'} MiB RAM.")
        if ram is not None and ram < 1500:
            print("  [warn] memory is nearly full. If the system runs out, Linux kills the biggest process, "
                  "usually LM Studio's model. Close browser tabs and editors you don't need.")
        self.busy = asyncio.Lock()

    # ---- HTTP: page, slide images, narration and answer audio ----
    def http(self, connection, request):
        from websockets.datastructures import Headers
        from websockets.http11 import Response

        path = request.path.split("?")[0]
        if path == "/ws":
            return None  # websocket handshake
        body, ctype = None, None
        if path in STATIC:
            name, ctype = STATIC[path]
            body = (WEB / name).read_bytes()
        elif m := re.fullmatch(r"/slides/(\d+)\.png", path):
            p = self.out / "slides" / f"slide_{int(m.group(1)):03d}.png"
            body, ctype = (p.read_bytes() if p.exists() else None), "image/png"
        elif m := re.fullmatch(r"/narration/(\d+)\.wav", path):
            p = self.out / "audio" / f"slide_{int(m.group(1)):03d}.wav"
            body, ctype = (p.read_bytes() if p.exists() else None), "audio/wav"
        if body is None:
            return connection.respond(404, "Not found\n")
        headers = Headers([("Content-Type", ctype), ("Content-Length", str(len(body))),
                           ("Cache-Control", "no-store")])
        return Response(200, "OK", headers, body)

    def deck_message(self) -> dict:
        slides = []
        for s in self.slides:
            key = str(s["n"])
            has_audio = (self.out / "audio" / f"slide_{s['n']:03d}.wav").exists()
            slides.append({"n": s["n"], "title": s.get("title") or "", "image": f"/slides/{s['n']}.png",
                           "audio": f"/narration/{s['n']}.wav" if has_audio else None,
                           "seconds": self.narration.get(key, {}).get("seconds"),
                           "captions": self.narration.get(key, {}).get("captions") or []})
        return {"type": "deck", "title": self.deck.get("title"), "slides": slides, "stt": self.stt.device,
                "voice": self.voice_name}

    async def speak(self, ws, qid: int, text: str, pcm: bytes | None = None) -> float:
        """Send one piece of speech: a caption, then the audio as it is made (16-bit, 24 kHz, each binary
        message starts with the question id). Returns seconds until the first audio was sent."""
        t = time.perf_counter()
        await ws.send(json.dumps({"type": "say", "qid": qid, "text": text}))
        head = struct.pack("<I", qid)
        if pcm is not None:
            await ws.send(head + pcm)
            return time.perf_counter() - t
        loop = asyncio.get_running_loop()
        pieces: asyncio.Queue = asyncio.Queue()

        def make():  # in a worker thread, so the model keeps writing and the server keeps answering
            try:
                for a in self.tts.stream(text):
                    loop.call_soon_threadsafe(pieces.put_nowait, a)
            finally:
                loop.call_soon_threadsafe(pieces.put_nowait, None)

        job = loop.run_in_executor(None, make)
        first = None
        while (a := await pieces.get()) is not None:
            await ws.send(head + pcm16(a))
            first = first if first is not None else time.perf_counter() - t
        await job
        return first if first is not None else time.perf_counter() - t

    # ---- websocket: one browser tab drives the talk ----
    async def handler(self, ws):
        audio: list[np.ndarray] = []
        slide = 1
        async for msg in ws:
            if isinstance(msg, bytes):  # mic audio while push-to-talk is held: float32, 16 kHz, mono
                if sum(len(a) for a in audio) < MAX_QUESTION_S * 16000:
                    audio.append(np.frombuffer(msg, dtype=np.float32).copy())
                continue
            m = json.loads(msg)
            kind = m.get("type")
            if kind == "hello":
                await ws.send(json.dumps(self.deck_message()))
            elif kind == "ptt_start":
                audio, slide = [], int(m.get("slide", 1))
            elif kind in ("ptt_end", "ask_text"):
                pcm = None
                if kind == "ptt_end":
                    pcm = np.concatenate(audio) if audio else np.zeros(0, dtype=np.float32)
                    audio = []
                try:
                    await self.question(ws, pcm=pcm, text=(m.get("text") or "").strip(),
                                        slide=int(m.get("slide", slide)), qid=int(m.get("qid", 0)))
                except Exception as e:  # noqa: BLE001  (LM Studio stopped, model unloaded...)
                    print(f"  [error] {type(e).__name__}: {e}")
                    await ws.send(json.dumps({"type": "error", "text": f"Couldn't answer: {type(e).__name__}: {e}"}))

    async def question(self, ws, slide: int, pcm: np.ndarray | None = None, text: str = "", qid: int = 0) -> None:
        if self.busy.locked():
            await ws.send(json.dumps({"type": "status", "text": "Still answering the last question."}))
            return
        async with self.busy:
            t0 = time.perf_counter()
            timings = {}
            if pcm is not None:
                secs = len(pcm) / 16000
                if secs < 0.4:
                    await ws.send(json.dumps({"type": "status", "text": "Didn't hear anything. Hold Space while you talk."}))
                    return
                await ws.send(json.dumps({"type": "status", "text": "Transcribing ..."}))
                text, stt_s = await asyncio.to_thread(self.stt.transcribe, pcm)
                timings.update(audio_s=round(secs, 1), stt_s=round(stt_s, 3))
                await ws.send(json.dumps({"type": "transcript", "text": text, "stt_s": round(stt_s, 3)}))
                if not text:
                    await ws.send(json.dumps({"type": "status", "text": "Couldn't make out a question."}))
                    return
            if _short_reply(text, _DONE):  # "No, you can continue": back to the talk, no need to ask the model
                await ws.send(json.dumps({"type": "resume"}))
                await ws.send(json.dumps({"type": "turn", "question": text, "answer": "", "slide": slide, "from": slide,
                                          "action": "resume_presentation", "note": "short reply",
                                          "timings": {**timings, "total_s": round(time.perf_counter() - t0, 3)}}))
                print(f"[{slide} resume] {text!r}")
                return
            if _short_reply(text, _YES):  # a bare "yes": invite the question, then wait for it
                await self.speak(ws, qid, GO_AHEAD, self.fixed[GO_AHEAD])
                await ws.send(json.dumps({"type": "answer_end", "qid": qid}))
                return
            await ws.send(json.dumps({"type": "status", "text": "Thinking ..."}))
            # In the fast flow the model writes its own opening sentence instead (the "open" event below).
            if self.openers and not self.qa.fast and not live_prompt.is_navigation(text):
                await self.speak(ws, qid, *self.openers[next(self.next_opener)])
                timings["opener_s"] = round(time.perf_counter() - t0, 3)
            # The model runs in a worker thread and hands over the slide decision and each sentence as
            # soon as they exist; this loop speaks the sentences in order while the rest is generated.
            loop = asyncio.get_running_loop()
            events: asyncio.Queue = asyncio.Queue()
            put = lambda item: loop.call_soon_threadsafe(events.put_nowait, item)  # noqa: E731
            job = loop.run_in_executor(None, lambda: self.qa.ask(
                text, slide, on_slide=lambda n, action, note: put(("slide", n, action, note)),
                on_sentence=lambda sentence: put(("say", sentence)),
                on_opener=lambda sentence: put(("open", sentence))))
            job.add_done_callback(lambda _: loop.call_soon_threadsafe(events.put_nowait, ("done",)))
            spoken = 0
            while (ev := await events.get())[0] != "done":
                if ev[0] == "slide":
                    _, n, action, note = ev
                    await ws.send(json.dumps({"type": "slide", "n": n, "action": action, "note": note, "from": slide}))
                    if action == "resume_presentation":
                        await ws.send(json.dumps({"type": "resume"}))
                elif ev[0] == "open":
                    ready = time.perf_counter() - t0
                    timings["opener_s"] = round(ready + await self.speak(ws, qid, ev[1]), 3)
                else:
                    ready = time.perf_counter() - t0
                    first = await self.speak(ws, qid, ev[1])
                    if spoken == 0:
                        timings["first_speech_s"] = round(ready + first, 3)
                        timings["tts_first_s"] = round(first, 3)
                    spoken += 1
            turn = await job  # re-raises if the turn failed
            timings.update(turn.timings)
            if spoken and not turn.resume:  # an answer was given: invite the next question
                await self.speak(ws, qid, FOLLOWUP, self.fixed[FOLLOWUP])
            await ws.send(json.dumps({"type": "answer_end", "qid": qid, "spoken": spoken}))
            timings["total_s"] = round(time.perf_counter() - t0, 3)
            await ws.send(json.dumps({"type": "turn", "question": text, "answer": turn.answer, "opener": turn.opener,
                                      "action": turn.action,
                                      "slide": turn.slide, "from": slide, "note": turn.note, "timings": timings}))
            print(f"[{slide}->{turn.slide} {turn.action}] {text!r}  "
                  + "  ".join(f"{k}={v}" for k, v in timings.items()))


async def serve(p: Presenter, host: str, port: int, open_browser: bool) -> None:
    from websockets.asyncio.server import serve as ws_serve

    async with ws_serve(p.handler, host, port, process_request=p.http, max_size=2**22):
        url = f"http://{'localhost' if host in ('127.0.0.1', '0.0.0.0') else host}:{port}"
        print(f"\nPresenter running: {url}   (Ctrl+C to stop)")
        if open_browser:
            webbrowser.open(url)
        await asyncio.Future()


def check_before_loading(host: str, port: int) -> None:
    """Fail fast, before loading any model, if the port is taken or memory is short."""
    import socket

    from presenter.speech import ram_available_mib

    with socket.socket() as s:
        if s.connect_ex(("127.0.0.1" if host in ("0.0.0.0", "") else host, port)) == 0:
            sys.exit(f"Something is already running on port {port} (probably another present.py: open "
                     f"http://localhost:{port}, or stop it with `pkill -f present.py`). Or pass --port.")
    ram = ram_available_mib()
    if ram is not None and ram < RAM_NEEDED_MIB:
        print(f"  [warn] only {ram} MiB of RAM available; the presenter needs about {RAM_NEEDED_MIB} MiB "
              "besides LM Studio. Close browser tabs and editors first, or Linux may kill LM Studio's model.")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", type=Path, required=True, help="prepared deck folder")
    ap.add_argument("--config", type=Path, default=HERE / "prep.toml")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--host", default="127.0.0.1", help="127.0.0.1 = this laptop only")
    ap.add_argument("--stt-device", choices=["cuda", "cpu"], default="cuda", help="where Whisper runs")
    ap.add_argument("--no-manage-models", action="store_true", help="don't load models with `lms`")
    ap.add_argument("--no-browser", action="store_true")
    a = ap.parse_args()
    if not (a.out / "live" / "deck.json").exists():
        sys.exit(f"{a.out} isn't prepared: run `python prepare.py all --deck ... --out {a.out}` first.")
    cfg = Config.load(a.config, a.out / "manifest.json")
    if a.no_manage_models:
        cfg.manage_models = "off"
    check_before_loading(a.host, a.port)
    p = Presenter(a.out, cfg, a.stt_device)
    try:
        asyncio.run(serve(p, a.host, a.port, not a.no_browser))
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
