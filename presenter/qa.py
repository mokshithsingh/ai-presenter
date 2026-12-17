"""One live Q&A turn: search, let Qwen3-8B pick the slide, check the pick, answer.

Used by `prepare.py ask` (text only) and by the live presenter (`present.py`). The rules:
  * No slide covers the question (closest slide below stay_below_sim) and it isn't a request
    to move: answer from the documents with no tools, so the slide stays.
  * Otherwise Qwen3-8B calls one slide tool. A go_to_slide(n) to a slide that is less than
    move_min_sim similar to the question is refused, and it answers in place.
"""
from __future__ import annotations

import json
import re
import time
from dataclasses import dataclass, field
from pathlib import Path

from . import live_prompt


@dataclass
class Turn:
    question: str
    current: int                     # slide showing when the question was asked
    slide: int                       # slide to show now
    action: str                      # go_to_slide, next_slide, previous_slide, resume_presentation, stay
    answer: str = ""
    resume: bool = False             # the audience asked to carry on
    note: str = ""                   # why the slide stayed, if it did
    timings: dict = field(default_factory=dict)
    sources: list = field(default_factory=list)


class QA:
    def __init__(self, out: Path, cfg, lm, rerank: bool = False, top_n: int = 5):
        from .index import Retriever

        self.out, self.cfg, self.lm, self.top_n = out, cfg, lm, top_n
        self.slides = json.loads((out / "slides.json").read_text())
        self.model = lm.ensure("llm", cfg.live_context)
        self.retriever = Retriever(out, cfg, rerank=rerank)
        self.sys_msg = {"role": "system", "content": (out / "live" / "system_prompt.txt").read_text()}
        self.tools = json.loads((out / "live" / "tools.json").read_text())

    def warm_up(self) -> None:
        self.retriever.search("warm up", top_n=self.top_n)
        self.lm.chat(self.model, [self.sys_msg, {"role": "user", "content": "warm up"}], max_tokens=1,
                     tools=self.tools)

    def _answer(self, msgs: list, tools, on_sentence, temperature: float) -> tuple[str, float]:
        """Answer text and seconds. With on_sentence, stream and hand over each sentence as it is done."""
        t = time.perf_counter()
        if on_sentence is None:
            r = self.lm.chat(self.model, msgs, max_tokens=300, temperature=temperature, tools=tools)
            return clean(r.text), time.perf_counter() - t
        splitter = SentenceStream(on_sentence)
        for piece in self.lm.chat_stream(self.model, msgs, max_tokens=300, temperature=temperature, tools=tools):
            splitter.feed(piece)
        return splitter.close(), time.perf_counter() - t

    def ask(self, question: str, current: int, on_slide=None, on_sentence=None) -> Turn:
        """One turn. on_slide(n, action, note) is called as soon as the slide is decided, and
        on_sentence(text) for each answer sentence as it streams out (both optional)."""
        t0 = time.perf_counter()
        hits, tr = self.retriever.search(question, top_n=self.top_n)
        timings = {"search_s": round(tr["total_s"], 3), "slide_sim": round(tr["slide_sim"], 3)}
        sources = [{"kind": h["kind"], "slide": h["slide"], "source": h.get("source"), "page": h.get("page"),
                    "sim": round(h["sim"], 3)} for h in hits]

        if tr["stay"] and not live_prompt.is_navigation(question):
            note = f"no slide covers it (closest {tr['slide_sim']:.2f} < {self.cfg.stay_below_sim})"
            if on_slide:
                on_slide(current, "stay", note)
            msgs = [self.sys_msg, {"role": "user", "content": live_prompt.user_turn_stay(question, current, hits)}]
            text, secs = self._answer(msgs, None, on_sentence, 0.3)
            timings.update(answer_s=round(secs, 3), total_s=round(time.perf_counter() - t0, 3))
            return Turn(question, current, current, "stay", text, note=note, timings=timings, sources=sources)

        msgs = [self.sys_msg, {"role": "user", "content": live_prompt.user_turn(question, current, hits)}]
        first = self.lm.chat(self.model, msgs, max_tokens=300, temperature=0.2, tools=self.tools)
        timings["tool_s"] = round(first.seconds, 3)
        if not first.tool_calls:  # answered without a tool: stay
            if on_slide:
                on_slide(current, "stay", "no tool call")
            text = clean(first.text)
            if on_sentence:
                for s in sentences(text):
                    on_sentence(s)
            timings["total_s"] = round(time.perf_counter() - t0, 3)
            return Turn(question, current, current, "stay", text, note="no tool call",
                        timings=timings, sources=sources)

        name, args = first.tool_calls[0]
        n = {"go_to_slide": args.get("n"), "next_slide": current + 1, "previous_slide": current - 1}.get(name, current)
        try:
            n = max(1, min(len(self.slides), int(n)))
        except (TypeError, ValueError):
            n = current
        note = ""
        target_sim = tr["slide_sims"].get(n, 0.0)
        if name == "go_to_slide" and n != current and target_sim < self.cfg.move_min_sim:
            note = f"slide {n} doesn't match the question ({target_sim:.2f} < {self.cfg.move_min_sim})"
            result = live_prompt.move_refused(n, current)
            n, name = current, "stay"
        else:
            s = self.slides[n - 1]
            result = {"ok": True, "now_showing": n, "title": s.get("title"), "summary": s.get("summary"),
                      "figures": s.get("numbers")}
        msgs.append({"role": "assistant", "content": None, "tool_calls": [
            {"id": "call_0", "type": "function",
             "function": {"name": first.tool_calls[0][0], "arguments": json.dumps(args)}}]})
        msgs.append({"role": "tool", "tool_call_id": "call_0", "content": json.dumps(result, ensure_ascii=False)})
        if on_slide:
            on_slide(n, name, note)
        if name in ("resume_presentation", "next_slide", "previous_slide"):
            # the talk carries on (from where it stopped, or with the next/previous slide): nothing to say
            timings["total_s"] = round(time.perf_counter() - t0, 3)
            return Turn(question, current, n, name, "", resume=True, timings=timings, sources=sources)
        text, secs = self._answer(msgs, self.tools, on_sentence, 0.3)
        timings.update(answer_s=round(secs, 3), total_s=round(time.perf_counter() - t0, 3))
        return Turn(question, current, n, name, text, note=note, timings=timings, sources=sources)


def clean(text: str) -> str:
    """Spoken text: no markdown, no stray tool syntax."""
    text = re.sub(r"<tool_call>.*?(</tool_call>|$)", " ", text or "", flags=re.S)
    text = re.sub(r"[*_#`>]+", "", text)
    return re.sub(r"\s+", " ", text).strip()


class SentenceStream:
    """Collects streamed text and hands over each finished sentence."""

    _END = re.compile(r"(?<=[.!?])\s+(?=[A-Z0-9\"'(])")
    _CLAUSE = re.compile(r"[,;:]\s+")

    def __init__(self, emit):
        self.emit, self.buf, self.out = emit, "", []

    def feed(self, piece: str) -> None:
        self.buf += piece
        self.buf = re.sub(r"<think>.*?</think>", "", self.buf, flags=re.S)
        if "<think>" in self.buf:
            return
        parts = self._END.split(self.buf)
        for sentence in parts[:-1]:
            self._send(sentence)
        self.buf = parts[-1]
        if not self.out:  # speech starts sooner if the first piece is a short clause
            for m in self._CLAUSE.finditer(self.buf):
                if len(self.buf[:m.start()].split()) >= 5:
                    self._send(self.buf[:m.end()])
                    self.buf = self.buf[m.end():]
                    break

    def _send(self, sentence: str) -> None:
        s = clean(sentence)
        if s:
            self.out.append(s)
            self.emit(s)

    def close(self) -> str:
        self._send(re.sub(r"<think>.*", "", self.buf, flags=re.S))
        self.buf = ""
        return " ".join(self.out)


def sentences(text: str) -> list[str]:
    """Split an answer into sentences, so speech can start after the first one."""
    parts = re.split(r"(?<=[.!?])\s+(?=[A-Z0-9\"'])", text.strip())
    return [p.strip() for p in parts if p.strip()]
