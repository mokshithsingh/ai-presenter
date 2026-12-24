"""Connects the presenter on this computer to the Lectern web app.

This program dials out to the web app and waits, so nothing on this computer has to be opened to the
network. When somebody starts a talk on the page it runs present.sh for that deck, exactly as you would
by hand, and passes messages and sound between present.py and the web app. When the talk ends it stops
present.sh, which unloads the models.

It also prepares the presentations that people upload on the page, with prepare.sh, in a folder below
data/decks. A talk goes first: the preparation stops for it, and later carries on where it was.

Between talks it makes speech in people's own voices (voice.py), from recordings that the web app sends.
Those are in a temporary folder only while they are used.

  bash presenter.sh                 connect to the web app on this computer
  bash presenter.sh online          connect to the one on your server; asks for its address and key once
  bash presenter.sh on              the same in the background, now and at every login
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import os
import re
import signal
import socket
import sys
import tempfile
import time
from pathlib import Path
from urllib.parse import urlsplit

from websockets.asyncio.client import connect
from websockets.exceptions import ConnectionClosed, InvalidStatus, WebSocketException

from transfer import Refused, Transfer

WEBAPP = Path(__file__).resolve().parent.parent
PROJECT = WEBAPP.parent
MAX_MESSAGE = 2**22
DECK_ROOT = "prepared"      # besides uploads, the web app may only open decks below this project folder
DECK_EXT = (".pdf", ".pptx", ".ppt", ".odp", ".key")
STEPS = {"1": "render", "2": "describe", "3": "index", "4": "scripts", "5": "export", "6": "narrate"}
BUSY_S = 15        # between looks at whether the GPU is free
RETRY_S = 2
RETRY_SLOW_S = 20  # between tries when nothing is waiting and the web app has been away for a minute
WAITING = "Connected to Lectern. Start a talk or upload a presentation on its page."
KEEP_S = 600       # how long a deck stays loaded without a connection to the web app
PIECE = 512 * 1024   # of the sound sent to the web app in one message
STOP_S = 30        # how long present.sh gets to unload the models


def read_env(path: Path) -> dict[str, str]:
    values = {}
    for line in path.read_text().splitlines():
        name, eq, value = line.strip().partition("=")
        if eq and not name.startswith("#"):
            values[name.strip()] = value.strip().strip("'\"")
    return values


def settings() -> tuple[str, str]:
    """(address, key) of the web app: from the environment, or from the web app's own .env."""
    url, key = os.environ.get("LECTERN_URL"), os.environ.get("LECTERN_KEY")
    if not (url and key):
        try:
            env = read_env(WEBAPP / ".env")
        except OSError as e:
            sys.exit(f"Can't read the web app's settings ({e}). Run `sh setup.sh` in {WEBAPP} first.")
        url = url or f"http://localhost:{env.get('PORT') or 8080}"
        # The web app makes the same key from the same secret.
        key = key or env.get("PRESENTER_KEY") or hmac.new(
            env.get("APP_SECRET", "").encode(), b"presenter-link", hashlib.sha256).hexdigest()
    parts = urlsplit(url)
    if parts.scheme != "https" and parts.hostname not in ("localhost", "127.0.0.1"):
        sys.exit("Use an https:// address. Without it, the key and what people say could be read on the way.")
    return url.rstrip("/").replace("http", "ws", 1) + "/api/presenter", key


def only_one() -> socket.socket | None:
    """Two of these would push each other off the web app, and share one GPU. Holds a name that the
    system frees when this program ends, however it ends. None if another one has it."""
    lock = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
    try:
        lock.bind(f"\0lectern-presenter-{os.getuid()}")
        return lock
    except OSError:
        lock.close()
        return None


def busy_with(own: set[int]) -> str | None:
    """The program of this project that is using the GPU, if one was started by hand. Those in the process
    groups `own` were started here."""
    for entry in Path("/proc").glob("[0-9]*"):
        try:
            command = (entry / "cmdline").read_bytes().split(b"\0")
            if (entry / "cwd").resolve() != PROJECT or b"python" not in command[0] \
                    or os.getpgid(int(entry.name)) in own:
                continue
        except OSError:
            continue  # somebody else's, or it has just ended
        for name in ("present.py", "prepare.py"):
            if any(Path(os.fsdecode(part)).name == name for part in command[1:3]):
                return name
    return None


def notify(text: str) -> None:
    """Tells systemd what this is doing, for `presenter.sh status`. Does nothing in a terminal."""
    address = os.environ.get("NOTIFY_SOCKET")
    if not address:
        return
    with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as s:
        try:
            s.sendto(f"READY=1\nSTATUS={text}".encode(), "\0" + address[1:] if address[0] == "@" else address)
        except OSError:
            pass


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def reason(lines: list[str]) -> str:
    """Why prepare.sh stopped, from the last things it said."""
    said = [x.strip() for x in lines if x.strip() and "Unloading models" not in x and not x.startswith("  slide")]
    crashed = any(x.startswith("Traceback") for x in said)
    return " ".join(said[-1:] if crashed else said[-3:])[-400:]


class Preparation:
    """One run of prepare.sh, and how far it is."""

    def __init__(self, folder: str, title: str):
        self.folder, self.title = folder, title
        self.step, self.part, self.total = "fetch", 0.0, 0
        self.process: asyncio.subprocess.Process | None = None
        self.task: asyncio.Task | None = None

    def state(self) -> dict:
        return {"dir": self.folder, "step": self.step, "part": round(self.part, 3)}

    def read(self, line: str) -> bool:
        """Follows what prepare.py prints. True if it got further."""
        line = re.sub(r"\x1b\[[\d;]*m", "", line)
        if m := re.match(r"== (\d)/\d ", line):
            self.step, self.part = STEPS.get(m[1]), 0.0
        elif m := re.match(r"  (\d+) slides -> |  deck unchanged, keeping (\d+)", line):
            self.total = int(m[1] or m[2])
        elif (m := re.match(r"  slide +(\d+)(?:/\d+)?\b", line)) and self.total:
            self.part = min(1.0, int(m[1]) / self.total)
        else:
            return False
        return True


def voice_env(voice: dict | None, file: str | None = None) -> dict[str, str]:
    """Which voice presenter/speech.py uses: a recording, one of the built-in ones, or its usual one."""
    name = file or (voice or {}).get("name")
    return {"PRESENTER_VOICE": name} if name else {}


def config_for(presenter: str | None):
    """prep.toml with somebody else's name in it, as a temporary file. None if it is used as it is."""
    if not presenter:
        return None
    try:
        text = (PROJECT / "prep.toml").read_text()
    except FileNotFoundError:
        text = ""
    text = re.sub(r"(?m)^\s*(presenter_name|audience)\s*=.*$", "", text)
    name = re.sub(r"[\x00-\x1f\x7f]", " ", presenter)
    config = tempfile.NamedTemporaryFile("w", prefix="lectern-", suffix=".toml", encoding="utf-8")
    config.write(f"presenter_name = {json.dumps(name, ensure_ascii=False)}\naudience = \"a general audience\"\n{text}")
    config.flush()
    return config


def config_args(config) -> list[str]:
    return ["--config", config.name] if config else []


class Link:
    def __init__(self, command: list[str], transfer: Transfer):
        self.command = command       # what starts the presenter; the deck and port are added
        self.prepare_command = [*command[:-1], str(Path(command[-1]).with_name("prepare.sh"))]
        self.transfer = transfer
        self.job: Preparation | None = None
        self.unsaid: dict[str, dict] = {}   # results that the web app hasn't been told yet
        self.speaking: asyncio.Task | None = None
        self.server = None           # the connection to the web app
        self.folder: str | None = None
        self.voice: str | None = None   # whose voice it speaks with, if not its usual one
        self.ready = False
        self.process: asyncio.subprocess.Process | None = None
        self.local = None            # the connection to present.py
        self.task: asyncio.Task | None = None

    def own_groups(self) -> set[int]:
        return {p.pid for p in (self.process, self.job and self.job.process) if p}

    async def tell(self, message: dict | bytes) -> bool:
        try:
            if self.server:
                await self.server.send(message if isinstance(message, bytes) else json.dumps(message))
                return True
        except ConnectionClosed:
            pass  # main() connects again; what was being said is lost
        return False

    # ---- preparing uploads ----
    async def prepare(self, m: dict) -> None:
        folder = m["dir"]
        if self.task or (self.job and self.job.folder == folder):
            return  # a talk is open, or it is busy with this one already
        await self.stop_job()
        self.unsaid.pop(folder, None)
        self.job = Preparation(folder, m["title"])
        self.job.task = asyncio.create_task(self.run_job(self.job, m.get("voice"), m.get("presenter")))

    async def stop_job(self) -> None:
        job, self.job = self.job, None
        if job:
            job.task.cancel()
            await asyncio.gather(job.task, return_exceptions=True)

    async def keep(self, folders: list[str]) -> None:
        """Forgets presentations that were deleted on the page."""
        if self.job and self.job.folder not in folders:
            await self.stop_job()
        if not self.task:  # a talk may still be reading its files; the web app says this again later
            await asyncio.to_thread(self.transfer.keep, folders)

    async def finish(self, job: Preparation, result: dict) -> None:
        if self.job is job:
            self.job = None
        self.unsaid[job.folder] = {**result, "dir": job.folder}
        await self.say_results()

    async def say_results(self) -> None:
        for folder, result in list(self.unsaid.items()):
            if self.server and await self.tell(result):
                self.unsaid.pop(folder, None)

    async def run_job(self, job: Preparation, voice: dict | None, presenter: str | None) -> None:
        """Fetches an upload, runs prepare.sh for it and sends back the result, until that is done, fails or is cancelled."""
        async def progress(part: float) -> None:
            job.part = part
            await self.tell({"link": "progress", **job.state()})

        last: list[str] = []
        config = None
        try:
            print(f"\nPreparing {job.title} ({job.folder}) ...", flush=True)
            out = await self.transfer.fetch(job.folder, progress)
            while busy_with(self.own_groups()):  # somebody uses the GPU by hand
                await asyncio.sleep(BUSY_S)
            notify(f"Preparing {job.title}.")
            decks, documents = out / "sources" / "deck", out / "sources" / "documents"
            found = sorted(decks.iterdir())
            # Several files are a deck made of pictures.
            deck = found[0] if len(found) == 1 and found[0].suffix.lower() in DECK_EXT else decks
            docs = [str(documents)] if any(documents.iterdir()) else []
            config = config_for(presenter)
            job.process = await self.start(
                *self.prepare_command, "--deck", str(deck), "--docs", *docs, "--out", str(out), f"--title={job.title}",
                *config_args(config), env=voice_env(voice))
            async for raw in job.process.stdout:
                for line in re.split(r"[\r\n]+", raw.decode(errors="replace")):
                    if not line.strip():
                        continue
                    print("  " + line, flush=True)
                    last = [*last, line][-30:]
                    if job.read(line):
                        last = [] if "== " in line[:12] else last   # only what the current step said matters
                        await self.tell({"link": "progress", **job.state()})
            if await job.process.wait() != 0:
                await self.finish(job, {"link": "not_prepared", "text": reason(last)})
                return
            job.step = "send"
            await self.transfer.send(job.folder, progress)
            print("Prepared.", flush=True)
            await self.finish(job, {"link": "prepared"})
        except asyncio.CancelledError:
            raise
        except Exception as e:  # noqa: BLE001  (it must reach the page, not only this terminal)
            print(f"  [error] {type(e).__name__}: {e}", flush=True)
            await self.finish(job, {"link": "not_prepared", "text": str(e) if isinstance(e, (Refused, ConnectionError)) else f"{type(e).__name__}: {e}"})
        finally:
            process, job.process = job.process, None
            if await self.stop(process):
                print("Preparation stopped. What is done is kept.", flush=True)
            if config:
                config.close()
            if not self.task and not self.job:
                notify(WAITING if self.server else "Trying to reach Lectern ...")

    # ---- one deck at a time ----
    async def open(self, folder: str, voice: dict | None, presenter: str | None) -> None:
        voice_id = voice and voice["id"]
        if (folder, voice_id) == (self.folder, self.voice) and self.task and not self.task.done():
            if self.ready:
                notify(f"A talk is open: {folder}.")
                await self.tell({"link": "opened", "dir": folder})
            return  # otherwise it is still loading and will say so itself
        await self.stop_speaking()  # a talk goes first; the web app asks for the rest afterwards
        await self.close()
        await self.stop_job()
        self.folder, self.voice = folder, voice_id
        self.task = asyncio.create_task(self.run(folder, voice, presenter))

    async def close(self) -> None:
        if self.task:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)
        self.task, self.folder, self.voice = None, None, None

    async def run(self, folder: str, voice: dict | None, presenter: str | None) -> None:
        """Runs the presenter for one deck until it is cancelled or stops by itself."""
        deck = (self.transfer.workspace(folder) or PROJECT / folder).resolve()
        inside = any(deck.is_relative_to(root.resolve()) for root in (PROJECT / DECK_ROOT, self.transfer.root))
        if not inside or not (deck / "live" / "deck.json").exists():
            await self.tell({"link": "failed", "dir": folder, "text": f"There is no prepared deck in {folder} on this computer."})
            return
        if other := busy_with(self.own_groups()):
            await self.tell({"link": "failed", "dir": folder, "text": f"The laptop is busy: {other} is running in a terminal there. Try again when it has finished."})
            return
        print(f"\nOpening {folder} ...", flush=True)
        notify(f"Loading {folder} for a talk.")
        port = free_port()
        last: list[str] = []
        relay = None
        sample = config = None
        try:
            if voice and "recording" in voice:
                sample = tempfile.NamedTemporaryFile(prefix="lectern-voice-", suffix=".wav")  # only we can read it
                sample.write(base64.b64decode(voice["recording"]))
                sample.flush()
            config = config_for(presenter)
            self.process = await self.start(
                *self.command, "--out", str(deck), "--port", str(port), "--no-browser", *config_args(config),
                env=voice_env(voice, sample and sample.name))
            async for raw in self.process.stdout:
                line = raw.decode(errors="replace").rstrip()
                print("  " + line, flush=True)
                last = [*last, line][-6:]
                if "Presenter running:" in line and relay is None:
                    if sample:
                        sample.close()  # it has been read, so it isn't needed any more
                    self.local = await connect(f"ws://127.0.0.1:{port}/ws", max_size=MAX_MESSAGE)
                    relay = asyncio.create_task(self.from_presenter(port))
                    self.ready = True
                    notify(f"A talk is open: {folder}.")
                    await self.tell({"link": "opened", "dir": folder})
            await self.process.wait()
            why = next((x.strip() for x in reversed(last) if x.strip() and "Unloading models" not in x), "")
            await self.tell({"link": "failed", "dir": folder, "text": f"The presenter stopped. {why}".strip()})
        except asyncio.CancelledError:
            raise
        except Exception as e:  # noqa: BLE001  (anything else must reach the page, not only this terminal)
            print(f"  [error] {type(e).__name__}: {e}", flush=True)
            await self.tell({"link": "failed", "dir": folder, "text": f"{type(e).__name__}: {e}"})
        finally:
            self.ready = False
            if sample:
                sample.close()
            local, self.local = self.local, None
            if relay:
                relay.cancel()
            if local:
                await local.close()
            if config:
                config.close()
            process, self.process = self.process, None
            if await self.stop(process):
                print("Talk closed.", flush=True)
            notify(WAITING if self.server else "Trying to reach Lectern ...")

    # ---- speech in somebody's own voice, between talks ----
    async def stop_speaking(self) -> None:
        task, self.speaking = self.speaking, None
        if task:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    async def speak(self, m: dict) -> None:
        """Runs voice.py for one job and sends each slide's sound as soon as it is made."""
        job, process, why, last = m["job"], None, "", ""
        if self.task and self.task.done():
            await self.close()
        if self.task or busy_with(self.own_groups()):
            await self.tell({"link": "not_spoken", "job": job, "later": True})
            return
        print(f"\nMaking speech in a recorded voice ({len(m['items'])} parts) ...", flush=True)
        notify("Making speech in a recorded voice.")
        try:
            with tempfile.TemporaryDirectory(prefix="lectern-voice-") as folder:
                recording = Path(folder) / "recording.wav"
                recording.write_bytes(base64.b64decode(m["recording"]))
                process = await asyncio.create_subprocess_exec(
                    sys.executable, str(WEBAPP / "presenter" / "voice.py"), cwd=PROJECT, limit=MAX_MESSAGE,
                    stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT,
                    start_new_session=True)
                process.stdin.write(json.dumps({"folder": folder, "recording": str(recording), "items": m["items"],
                                                "check": m.get("check")}).encode())
                process.stdin.close()
                async for raw in process.stdout:
                    line = raw.decode(errors="replace").rstrip()
                    if line.startswith("@"):
                        made = json.loads(line[1:])
                        if "problem" in made:
                            why = made["problem"]
                        else:
                            await self.send_sound(job, made)
                    elif line:
                        print("  " + line, flush=True)
                        last = line
                if await process.wait() == 0:
                    print("  Done.", flush=True)
                    await self.tell({"link": "spoke", "job": job})
                else:
                    await self.tell({"link": "not_spoken", "job": job, "text": why or f"The laptop couldn't make the voice. {last.strip()}"})
        except asyncio.CancelledError:
            print("  Stopped. What was made is kept.", flush=True)
            raise
        except Exception as e:  # noqa: BLE001  (it must reach the page, not only this terminal)
            print(f"  [error] {type(e).__name__}: {e}", flush=True)
            await self.tell({"link": "not_spoken", "job": job, "text": f"{type(e).__name__}: {e}"})
        finally:
            if process and process.returncode is None:
                try:
                    os.killpg(process.pid, signal.SIGKILL)  # it only works on files that are thrown away
                except ProcessLookupError:
                    pass
                await process.wait()
            if not self.task and not self.job:
                notify(WAITING if self.server else "Trying to reach Lectern ...")

    async def send_sound(self, job: str, made: dict) -> None:
        file = Path(made.pop("file"))
        sound = file.read_bytes()
        file.unlink()
        for start in range(0, len(sound), PIECE):
            last = start + PIECE >= len(sound)
            await self.tell({"link": "spoken", "job": job, "last": last, **(made if last else {}),
                             "data": base64.b64encode(sound[start:start + PIECE]).decode()})

    async def from_presenter(self, port: int) -> None:
        """Passes on what present.py says. Connects to it again if that breaks, as it can when the
        laptop was asleep. run() cancels this when present.py stops."""
        while True:
            try:
                async for message in self.local:
                    await self.tell(message if isinstance(message, bytes) else {"relay": json.loads(message)})
            except ConnectionClosed:
                pass
            await asyncio.sleep(0.5)
            try:
                self.local = await connect(f"ws://127.0.0.1:{port}/ws", max_size=MAX_MESSAGE)
            except (OSError, WebSocketException, asyncio.TimeoutError):
                pass  # tries again; the closed connection above ends at once

    @staticmethod
    async def start(*command: str, env: dict[str, str]) -> asyncio.subprocess.Process:
        return await asyncio.create_subprocess_exec(
            *command, cwd=PROJECT, env={**os.environ, "PYTHONUNBUFFERED": "1", **env},
            stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT,
            # Its own group, so that Ctrl+C reaches it through stop(). A program started in the
            # background can inherit "ignore Ctrl+C", which would leave the models loaded.
            start_new_session=True, preexec_fn=lambda: signal.signal(signal.SIGINT, signal.default_int_handler))

    @staticmethod
    async def stop(process: asyncio.subprocess.Process | None) -> bool:
        """Stops a program that start() started. False if it had stopped by itself."""
        if not process or process.returncode is not None:
            return False
        # Keep reading, or the last lines it prints could fill the pipe and block it.
        drain = asyncio.create_task(process.stdout.read())
        for sig in (signal.SIGINT, signal.SIGKILL):
            try:
                os.killpg(process.pid, sig)
                await asyncio.wait_for(process.wait(), STOP_S)
                break
            except ProcessLookupError:
                break
            except asyncio.TimeoutError:
                print("  It didn't stop by itself. Check LM Studio for loaded models.", flush=True)
        drain.cancel()
        return True

    # ---- messages from the web app ----
    async def serve(self, server) -> None:
        self.server = server
        await self.say_results()
        await self.tell({"link": "hello", "dir": self.folder, "voices": True, "prepares": True, "job": self.job and self.job.state()})
        try:
            async for message in server:
                if isinstance(message, bytes):
                    await self.to_presenter(message)
                    continue
                m = json.loads(message)
                if "relay" in m:
                    await self.to_presenter(json.dumps(m["relay"]))
                elif m.get("link") == "open":
                    await self.open(m["dir"], m.get("voice"), m.get("presenter"))
                elif m.get("link") == "close":
                    await self.close()
                elif m.get("link") == "prepare":
                    await self.prepare(m)
                elif m.get("link") == "stop":
                    if self.job and self.job.folder == m["dir"]:
                        await self.stop_job()
                    await self.tell({"link": "stopped", "dir": m["dir"]})
                elif m.get("link") == "keep":
                    await self.keep(m["dirs"])
                elif m.get("link") == "speak":
                    await self.stop_speaking()
                    self.speaking = asyncio.create_task(self.speak(m))
                elif m.get("link") == "quiet":
                    await self.stop_speaking()
        finally:
            self.server = None
            await self.stop_speaking()  # its results couldn't be sent; the web app asks again

    async def to_presenter(self, message: str | bytes) -> None:
        try:
            if self.local:
                await self.local.send(message)
        except ConnectionClosed:
            pass  # run() notices that present.py stopped


async def main(command: list[str], wait: bool = False) -> None:
    url, key = settings()
    lock = only_one()
    if not lock and not wait:
        sys.exit("The presenter is connected already, in the background or in another terminal.\n"
                 "`bash presenter.sh status` shows the one in the background, and `bash presenter.sh off` stops it.")
    link = Link(command, Transfer(PROJECT, url, key))
    me = asyncio.current_task()
    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        asyncio.get_running_loop().add_signal_handler(sig, me.cancel)
    said = None
    lost = None        # since when there is no connection

    def say(text: str) -> None:
        nonlocal said
        if text != said:
            print(text, flush=True)
            notify(text)
        said = text

    try:
        if not lock:
            say("Waiting for the presenter that runs in a terminal to stop.")
            while not (lock := only_one()):
                await asyncio.sleep(RETRY_S)
        notify("Connecting ...")
        while True:
            try:
                async with connect(url, additional_headers={"Authorization": f"Bearer {key}"},
                                   max_size=MAX_MESSAGE) as server:
                    say(WAITING if wait else WAITING + " Leave this running; Ctrl+C stops it.")
                    lost = None
                    await link.serve(server)
                say("The connection to Lectern closed. Trying again ...")
            except InvalidStatus as e:
                code = e.response.status_code
                say("Lectern refused the key. It must be the PRESENTER_KEY of that web app. "
                        "For the one online, delete .env.online and run the same command again." if code == 401
                    else f"Lectern answered {code}. Is the web app up to date? Trying again ...")
            except (OSError, WebSocketException, asyncio.TimeoutError) as e:
                say(f"Can't reach Lectern at {url.split('/api')[0].replace('ws', 'http', 1)} yet "
                    f"({str(e) or type(e).__name__}). Trying again ...")
            lost = lost or time.monotonic()
            if link.task and time.monotonic() - lost > KEEP_S:
                print("No connection for ten minutes, so the talk is closed here.", flush=True)
                await link.close()
            slow = not link.task and not link.job and time.monotonic() - lost > 60
            await asyncio.sleep(RETRY_SLOW_S if slow else RETRY_S)
    except asyncio.CancelledError:
        print("\nStopping ...", flush=True)
    finally:
        await link.stop_speaking()
        await link.close()
        await link.stop_job()


if __name__ == "__main__":
    args = sys.argv[1:]
    waits = args[:1] == ["--wait"]   # the background service: wait for one in a terminal instead of giving up
    asyncio.run(main(args[waits:] or ["bash", str(PROJECT / "present.sh")], waits))
