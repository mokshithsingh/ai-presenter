"""Fetches uploaded files from the Lectern web app, and sends back what prepare.py made of them.

The web app can be on another computer, so an uploaded presentation has a folder on both. This one is the
workspace: it also has the search index and the scripts, which the web app doesn't need.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import shutil
import time
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import urlencode, urlsplit

ROOT = "data/decks"        # in the project folder; then one folder for each web app
PIECE = 900_000            # a web server in front of Lectern may refuse more than 1 MB at once
RETRY_S = 5
GIVE_UP_S = 600            # how long to try again when the web app can't be reached
SENT = ".sent.json"        # hashes of what the web app has, so that only changes are sent
_ID = r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
UPLOADED = re.compile(rf"data/users/({_ID}/{_ID})")


class Refused(Exception):
    """The web app doesn't want this any more, for example because the presentation was deleted."""


class Transfer:
    def __init__(self, project: Path, url: str, key: str):
        """`url` is where the web app listens for this program: ws(s)://host/api/presenter"""
        self.url, self.key = url.replace("ws", "http", 1), key
        self.root = project / ROOT / re.sub(r"[^A-Za-z0-9.-]", "_", urlsplit(url).netloc)

    def workspace(self, folder: str) -> Path | None:
        """Where an uploaded presentation is on this computer. None for other folders."""
        m = UPLOADED.fullmatch(folder)
        return self.root / m[1] if m else None

    def keep(self, folders: list[str]) -> None:
        """Deletes the workspaces of presentations that the web app no longer has."""
        wanted = {self.workspace(f) for f in folders}
        for old in self.root.glob("*/*"):
            if re.fullmatch(_ID, old.name) and old not in wanted:
                shutil.rmtree(old, ignore_errors=True)

    # ---- requests ----
    async def ask(self, method: str, what: str, query: dict, body: bytes | None = None, to: Path | None = None) -> bytes:
        """One request. Tries again while the web app can't be reached."""
        request = urllib.request.Request(f"{self.url}/{what}?{urlencode(query)}", data=body, method=method, headers={
            "Authorization": f"Bearer {self.key}", "Content-Type": "application/octet-stream"})

        def go() -> bytes:
            with urllib.request.urlopen(request, timeout=60) as answer:
                if to is None:
                    return answer.read()
                with open(to, "wb") as f:
                    shutil.copyfileobj(answer, f, 2**20)
                return b""

        started = time.monotonic()
        while True:
            try:
                return await asyncio.to_thread(go)
            except urllib.error.HTTPError as e:
                if e.code < 500:
                    raise Refused(f"Lectern refused a file ({e.code}).") from None
                why = f"Lectern answered {e.code}"
            except OSError as e:
                why = str(e) or type(e).__name__
            if time.monotonic() - started > GIVE_UP_S:
                raise ConnectionError(f"The laptop couldn't exchange files with Lectern ({why}).")
            await asyncio.sleep(RETRY_S)

    # ---- both ways ----
    async def fetch(self, folder: str, progress) -> Path:
        """Makes sources/ in the workspace the same as on the web app. Returns the workspace."""
        out = self.workspace(folder)
        if out is None:
            raise Refused(f"{folder} is not a folder for uploads.")
        files = json.loads(await self.ask("GET", "files", {"dir": folder}))["sources"]
        wanted, done = set(), 0
        for kind in ("deck", "documents"):
            (out / "sources" / kind).mkdir(parents=True, exist_ok=True)
        for f in files:
            m = re.fullmatch(r"sources/(deck|documents)/([^/\0]+)", f["path"])
            if not m or m[2].startswith("."):
                raise Refused("Lectern sent a file name that can't be right.")
            file = out / "sources" / m[1] / m[2]
            wanted.add(file)
            info = file.stat() if file.is_file() else None
            # prepare.py reads the documents again when a time changes, so the times are copied too.
            if not info or (info.st_size, int(info.st_mtime)) != (f["size"], f["changed"]):
                part = out / "sources" / ".part"
                await self.ask("GET", "file", {"dir": folder, "path": f["path"]}, to=part)
                if part.stat().st_size != f["size"]:
                    raise ConnectionError(f"{m[2]} didn't arrive whole.")
                os.utime(part, (f["changed"], f["changed"]))
                part.replace(file)
            done += 1
            await progress(done / len(files))
        for old in (out / "sources").glob("*/*"):
            if old not in wanted:
                old.unlink()
        return out

    async def send(self, folder: str, progress) -> None:
        """Sends what the web pages show and play. manifest.json goes last."""
        out = self.workspace(folder)
        slides = [s["n"] for s in json.loads((out / "slides.json").read_text())]
        names = [f"slides/slide_{n:03d}.png" for n in slides] + [f"audio/slide_{n:03d}.wav" for n in slides]
        names += ["audio/narration.json", "chunks.jsonl", "slides.json", "manifest.json"]
        names = [n for n in names if (out / n).is_file()]
        there = json.loads(await self.ask("GET", "files", {"dir": folder}))["made"]
        note = out / SENT
        sent = json.loads(note.read_text()) if note.exists() else {}
        for i, name in enumerate(names):
            data = (out / name).read_bytes()
            digest = hashlib.sha256(data).hexdigest()
            if sent.get(name) != digest or there.get(name) != len(data):
                for at in range(0, len(data), PIECE):
                    await self.ask("PUT", "file", {"dir": folder, "path": name, "at": at, "size": len(data)}, data[at:at + PIECE])
                sent[name] = digest
                note.write_text(json.dumps(sent))
            await progress((i + 1) / len(names))
