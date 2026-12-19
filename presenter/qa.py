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
            if not clean(r.text):
                r = self.lm.chat(self.model, msgs + [{"role": "user", "content": "Answer the audience's question "
                                 "now, in 2-4 short spoken sentences. /no_think"}], max_tokens=300,
                                 temperature=temperature, tools=tools)
            return trim_not_covered(clean(r.text)), time.perf_counter() - t
        splitter = SentenceStream(on_sentence)
        # "auto": the prompt stays word for word the same as the slide tool call's, so LM Studio reuses what
        # it already read (one slot keeps only the last prompt). If it calls a tool again, the text comes
        # back empty and the retry below asks once more with tools off.
        for piece in self.lm.chat_stream(self.model, msgs, max_tokens=300, temperature=temperature, tools=tools,
                                         tool_choice="auto"):
            splitter.feed(piece)
            if splitter.finished():
                break  # closing the stream stops the generation in LM Studio too
        text = splitter.close()
        if not text:  # nothing to say (e.g. the model spent its tokens thinking): ask once more, plainly
            retry = msgs + [{"role": "user", "content": "Answer the audience's question now, in 2-4 short "
                                                        "spoken sentences. /no_think"}]
            for piece in self.lm.chat_stream(self.model, retry, max_tokens=300, temperature=temperature,
                                             tools=tools):
                splitter.feed(piece)
            text = splitter.close()
        return text, time.perf_counter() - t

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
        # "required": every normal turn calls a slide tool (go_to_slide may name the current slide).
        # Smaller models otherwise answer straight away and never move.
        first = self.lm.chat(self.model, msgs, max_tokens=300, temperature=0.2, tools=self.tools,
                             tool_choice="required")
        timings["tool_s"] = round(first.seconds, 3)
        if not first.tool_calls:  # answered without a tool: stay
            if on_slide:
                on_slide(current, "stay", "no tool call")
            text = trim_not_covered(clean(first.text))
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
        if name == "resume_presentation" and not live_prompt.is_navigation(question):
            # With a tool call required, the model sometimes "resumes" on a question it can't answer.
            # Real requests to carry on are caught above (present.py) or by is_navigation: answer instead.
            name, n, note = "stay", current, "resume_presentation on a question: answered instead"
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


_EMOJI = re.compile("[\U0001F000-\U0001FAFF\u2600-\u27BF\uFE0F\u200D]")
_LIST_ITEM = re.compile(r"(?:^|(?<=[\s:]))[1-9][.)]\s+(?=\S)", re.M)


_NOT_COVERED = re.compile(r"\b(isn['’]?t|is not|not) covered in this talk\b", re.I)


def trim_not_covered(text: str) -> str:
    """Cut an answer after its "isn't covered in this talk" sentence: the model sometimes runs on
    with general facts about the talk after it (even without a space: "guess.FAULTLINE is ...")."""
    m = _NOT_COVERED.search(text)
    if not m:
        return text
    end = re.search(r"[.!?]", text[m.end():])
    return text[: m.end() + end.end()] if end else text


def clean(text: str) -> str:
    """Spoken text: no markdown, list markers, emoji or stray tool syntax."""
    text = re.sub(r"<think>.*?(</think>|$)", " ", text or "", flags=re.S)
    text = re.sub(r"<tool_call>.*?(</tool_call>|$)", " ", text, flags=re.S)
    text = _EMOJI.sub("", text)
    text = re.sub(r"\n\s*(?:\d{1,2}[.)]|[-\u2022])\s+", ". ", text)  # one list item per line -> sentences
    if re.search(r"(?:^|\s)1[.)]\s+\S.*?\s2[.)]\s+\S", text, flags=re.S):  # an inline numbered list
        text = _LIST_ITEM.sub("", text)
    text = re.sub(r"^\s*A:\s*", "", text)  # copied from the prompt's example answers
    text = re.sub(r"^\s*[1-9][.)]\s+(?=\S)", "", text)  # a streamed sentence that is one list item
    text = re.sub(r":\s*1[.)]\s+(?=\S)", ": ", text)  # "the steps are: 1. First..." 
    text = re.sub(r"[*_#`>]+", "", text)
    text = re.sub(r"\s+", " ", text)
    text = re.sub(r"(?<=[.!?:])\s*\.\s", " ", text)  # "steps:. First" -> "steps: First"
    return text.strip()


class SentenceStream:
    """Collects streamed text and hands over each finished sentence."""

    _END = re.compile(r"(?<![\s:][1-9]\.)(?<!^[1-9]\.)(?<=[.!?])\s+(?=[A-Z0-9\"'(])")  # not after a "1." list marker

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
        # Whole sentences only. Cutting the first one at a comma started speech ~0.4 s sooner, but each
        # half got its own falling tone; the opener ("Sure.") already covers the wait (Dec 2026).

    def _send(self, sentence: str) -> None:
        s = trim_not_covered(clean(sentence))
        if s and not self.finished():
            if s in self.out:  # the model started repeating itself: stop here
                self.done = True
                return
            self.out.append(s)
            self.emit(s)
            if _NOT_COVERED.search(s):  # "That isn't covered in this talk...": that is the whole answer
                self.done = True

    def finished(self) -> bool:
        return getattr(self, "done", False)

    def close(self) -> str:
        self._send(re.sub(r"<think>.*", "", self.buf, flags=re.S))
        self.buf = ""
        return " ".join(self.out)


def sentences(text: str) -> list[str]:
    """Split an answer into sentences, so speech can start after the first one."""
    parts = re.split(r"(?<=[.!?])\s+(?=[A-Z0-9\"'])", text.strip())
    return [p.strip() for p in parts if p.strip()]
