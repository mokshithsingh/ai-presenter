"""Talks to LM Studio: picks/loads the right model (one at a time) and runs chat requests."""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import time
from dataclasses import dataclass

from openai import BadRequestError, OpenAI

THINK_RE = re.compile(r"<think>.*?</think>", re.S)

ROLES = {
    # role: (must contain all, must contain none)
    "vl": (("qwen3", "vl", "8b"), ("embed", "thinking")),
    "llm": (("qwen3.5", "9b"), ("vl", "embed", "omni", "coder")),
}


def strip_think(text: str) -> str:
    text = THINK_RE.sub("", text or "")
    if "</think>" in text:  # opening tag was in the template, only the closing one came back
        text = text.split("</think>", 1)[1]
    return text.strip()


def _matches(name: str, role: str) -> bool:
    must, never = ROLES[role]
    n = name.lower().replace("_", "-")
    return all(m in n for m in must) and not any(x in n for x in never)


@dataclass
class ChatResult:
    text: str
    reasoning: str
    seconds: float
    prompt_tokens: int | None
    completion_tokens: int | None
    tool_calls: list
    finish_reason: str | None


class LMStudio:
    def __init__(self, cfg):
        self.cfg = cfg
        self.client = OpenAI(base_url=cfg.base_url, api_key="lm-studio", timeout=900)
        lms = shutil.which("lms") or os.path.expanduser("~/.lmstudio/bin/lms")
        self.lms = lms if os.path.exists(lms) else None
        self.manage = cfg.manage_models == "auto" and self.lms is not None

    # ---- lms CLI helpers ---------------------------------------------------
    def _lms(self, *args: str, check: bool = True, quiet: bool = False) -> str:
        cmd = [self.lms, *args]
        if not quiet:
            print("  $ lms " + " ".join(args))
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=600)
        if check and p.returncode != 0:
            raise RuntimeError(f"`lms {' '.join(args)}` failed:\n{p.stdout}\n{p.stderr}")
        return p.stdout

    def _lms_json(self, *args: str) -> list | None:
        """Parsed `lms <args> --json`, or None if lms failed / has no --json."""
        try:
            out = self._lms(*args, "--json", quiet=True)
            data = json.loads(out)
            return data if isinstance(data, list) else data.get("models", [])
        except Exception:  # noqa: BLE001
            return None

    @staticmethod
    def _key(entry: dict) -> str:
        return entry.get("modelKey") or entry.get("path") or entry.get("identifier") or ""

    def downloaded_keys(self) -> list[str]:
        return [self._key(e) for e in self._lms_json("ls") or [] if self._key(e)]

    def loaded(self) -> list[dict]:
        if self.lms:
            ps = self._lms_json("ps")
            if ps is not None:
                return [{"identifier": e.get("identifier") or self._key(e), "key": self._key(e),
                         "context": e.get("contextLength") or e.get("context_length")} for e in ps]
        try:
            return [{"identifier": m.id, "key": m.id} for m in self.client.models.list().data]
        except Exception as e:  # noqa: BLE001
            sys.exit(f"Cannot reach LM Studio at {self.cfg.base_url}: {e}\n"
                     "Start the server with `lms server start` (or the Developer tab).")

    # ---- model selection ----------------------------------------------------
    def ensure(self, role: str, context: int) -> str:
        """Make sure the model for `role` ('vl' or 'llm') is the only one loaded. Returns its id."""
        key_cfg = getattr(self.cfg, f"{role}_model_key")
        ident = getattr(self.cfg, f"{role}_identifier")
        label = "Qwen3-VL-8B" if role == "vl" else key_cfg or "Qwen3.5-9B"
        loaded = self.loaded()

        def is_ours(m):
            return m["identifier"] == ident or (key_cfg and key_cfg in (m["key"], m["identifier"])) \
                or (not key_cfg and (_matches(m["identifier"], role) or _matches(m["key"], role)))

        if not self.manage:
            ours = [m for m in loaded if is_ours(m)]
            if not ours:
                hint = (f"lms unload --all && lms load {key_cfg or '<model key from lms ls>'} "
                        f"--gpu max --context-length {context} --identifier {ident}")
                sys.exit(f"{label} is not loaded in LM Studio. Load it (and only it), e.g.:\n  {hint}\n"
                         f"Loaded now: {[m['identifier'] for m in loaded] or 'nothing'}")
            others = [m["identifier"] for m in loaded if not is_ours(m)]
            if others and self.lms:
                print(f"  [warn] other models are also loaded: {others}. Before the talk only one model "
                      "should use the GPU; unload them with `lms unload <id>`.")
            return ours[0]["identifier"]

        # Managed: unload everything else, load ours if needed.
        if len(loaded) == 1 and loaded[0]["identifier"] == ident and loaded[0].get("context") in (None, context) \
                and (not key_cfg or key_cfg in (loaded[0]["key"], loaded[0]["identifier"])):
            print(f"  {label} already loaded as '{ident}'")
            return ident
        key = key_cfg or self._find_key(role)
        if loaded:
            self._lms("unload", "--all")
        print(f"  Loading {label} ({key}), context {context}. This takes ~10-30 s.")
        args = ["load", key, "--gpu", "max", "--context-length", str(context), "--identifier", ident,
                "--parallel", "1"]
        try:
            self._lms(*args, "--yes")
        except RuntimeError:  # older lms without --yes
            self._lms(*args)
        return ident

    def _find_key(self, role: str) -> str:
        keys = self.downloaded_keys()
        cands = [k for k in keys if _matches(k, role)]
        if not cands:
            name = "vl_model_key" if role == "vl" else "llm_model_key"
            sys.exit(f"Could not find a downloaded {'Qwen3-VL-8B' if role == 'vl' else 'Qwen3.5-9B'} "
                     f"model in `lms ls`: {keys}\nSet {name} in prep.toml to its exact key.")
        # Prefer Q4_K_M when several quantizations are listed.
        cands.sort(key=lambda k: (("q4_k_m" not in k.lower()), len(k)))
        return cands[0]

    def unload_all(self) -> None:
        if self.manage and self.loaded():
            self._lms("unload", "--all")

    # ---- chat ---------------------------------------------------------------
    def chat(self, model: str, messages: list[dict], *, max_tokens: int = 1024,
             temperature: float = 0.2, json_schema: dict | None = None,
             tools: list | None = None, extra: dict | None = None, tool_choice: str = "auto") -> ChatResult:
        kw = dict(model=model, messages=messages, max_tokens=max_tokens, temperature=temperature)
        if extra:  # other sampling settings, e.g. frequency_penalty
            kw.update(extra)
        if tools:
            kw.update(tools=tools, tool_choice=tool_choice)
        if json_schema:
            kw["response_format"] = {"type": "json_schema",
                                     "json_schema": {"name": "result", "strict": True, "schema": json_schema}}
        t0 = time.perf_counter()
        try:
            r = self.client.chat.completions.create(**kw)
        except BadRequestError:
            if not json_schema:
                raise
            kw.pop("response_format")  # server/model can't do structured output: plain prompt
            r = self.client.chat.completions.create(**kw)
        dt = time.perf_counter() - t0
        msg = r.choices[0].message
        raw = msg.content or ""
        reasoning = (getattr(msg, "reasoning_content", None) or getattr(msg, "reasoning", None) or "")
        reasoning += "".join(re.findall(r"<think>(.*?)</think>", raw, re.S))
        calls = []
        for tc in msg.tool_calls or []:
            try:
                args = json.loads(tc.function.arguments or "{}")
            except json.JSONDecodeError:
                args = {"_unparsed": tc.function.arguments}
            calls.append((tc.function.name, args))
        u = r.usage
        return ChatResult(strip_think(raw), reasoning, dt, getattr(u, "prompt_tokens", None),
                          getattr(u, "completion_tokens", None), calls, r.choices[0].finish_reason)

    def complete_stream(self, model: str, prompt: str, *, max_tokens: int = 200, temperature: float = 0.3,
                        stop: list | None = None):
        """Continue a raw prompt, piece by piece. Unlike chat, the caller controls every character, so a
        prompt that only grows is never read twice."""
        for chunk in self.client.completions.create(model=model, prompt=prompt, max_tokens=max_tokens,
                                                    temperature=temperature, stop=stop or ["<|im_end|>"], stream=True):
            if chunk.choices and chunk.choices[0].text:
                yield chunk.choices[0].text

    def chat_stream(self, model: str, messages: list[dict], *, max_tokens: int = 300,
                    temperature: float = 0.3, tools: list | None = None, tool_choice: str = "none",
                    extra: dict | None = None):
        """Yield the answer text as it is generated (tool calls, if any, are dropped).

        tool_choice "none" makes LM Studio leave the tool list out of the prompt, so the prompt no longer
        starts like the tool call's and the model reads it all again. "auto" keeps it identical."""
        kw = dict(model=model, messages=messages, max_tokens=max_tokens, temperature=temperature, stream=True,
                  **(extra or {}))
        if tools:  # the conversation already used tools; the server needs them to read it
            kw.update(tools=tools, tool_choice=tool_choice)
        for chunk in self.client.chat.completions.create(**kw):
            if chunk.choices and chunk.choices[0].delta and chunk.choices[0].delta.content:
                yield chunk.choices[0].delta.content


def chatml(role: str, text: str) -> str:
    """One finished message in the format Qwen3 and Qwen 3.5 are trained on."""
    return f"<|im_start|>{role}\n{text}<|im_end|>\n"


# Start of an answer with thinking already closed, so the model speaks straight away.
CHATML_ANSWER = "<|im_start|>assistant\n<think>\n\n</think>\n\n"


def parse_json(text: str) -> dict:
    """Parse a JSON object from model output, tolerating code fences or extra text."""
    text = strip_think(text)
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        pass
    m = re.search(r"\{.*\}", text, re.S)
    if m:
        return json.loads(m.group(0))
    raise ValueError(f"no JSON object in model output: {text[:200]!r}")
