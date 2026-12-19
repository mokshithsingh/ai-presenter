"""The live Q&A prompt and slide tools, built from the prepared deck.

The system prompt is a fixed prefix (rules + slide list) so LM Studio can reuse its prompt
cache between questions. Everything that changes per question (current slide, retrieved
passages, the question) goes in the user turn.

Tool-choice fix from step 2 testing (80% -> target >=90%): Qwen3-8B sometimes answered
content questions with previous_slide/next_slide when the right slide was adjacent. The rules
below make go_to_slide(n) mandatory for every content question, and allow next/previous only
on an explicit request.
"""
from __future__ import annotations

import re


def tools(n_slides: int) -> list[dict]:
    return [
        {"type": "function", "function": {
            "name": "go_to_slide",
            "description": ("Show the slide with this number. Use this for EVERY question about the talk's "
                            "content, even when the slide is right next to the current one or is the current one."),
            "parameters": {"type": "object", "properties": {
                "n": {"type": "integer", "description": "1-based slide number from the SLIDES list",
                      "minimum": 1, "maximum": n_slides}},
                "required": ["n"]}}},
        {"type": "function", "function": {
            "name": "next_slide",
            "description": "Advance one slide. Only when the audience explicitly asks for the next slide.",
            "parameters": {"type": "object", "properties": {}}}},
        {"type": "function", "function": {
            "name": "previous_slide",
            "description": "Go back one slide. Only when the audience explicitly asks to go back.",
            "parameters": {"type": "object", "properties": {}}}},
        {"type": "function", "function": {
            "name": "resume_presentation",
            "description": ("Return to where the talk was interrupted and continue presenting. Use when the "
                            "audience says to carry on or has no more questions."),
            "parameters": {"type": "object", "properties": {}}}},
    ]


def system_prompt(slides: list[dict], deck_title: str, presenter_name: str) -> str:
    def entry(s: dict) -> str:
        line = f"{s['n']}. {s.get('title') or '(untitled)'}: {s.get('one_line') or ''}".rstrip(": ")
        points = [p.strip().rstrip(".") for p in (s.get("key_points") or [])[:4] if p.strip()]
        return line + (f"\n   Covers: {'; '.join(points)}." if points else "")

    slide_list = "\n".join(entry(s) for s in slides)
    return (
        "/no_think\n"
        f"You are {presenter_name}, presenting the slide deck \"{deck_title}\" live to an audience and "
        "answering their questions. You control the slides with tools.\n\n"
        "Tool rules:\n"
        "- For ANY question about the content of the talk, call go_to_slide with the number of the slide "
        "that best answers it. Do this even if that slide is right next to the current one, or is the "
        "current one. Take the number from the SLIDES list below; the CONTEXT passages also say which "
        "slide they belong to.\n"
        "- Call next_slide or previous_slide ONLY when the audience explicitly asks to move forward or "
        "back (\"next slide\", \"go back one\"). Never use them to reach a slide for a content question.\n"
        "- If the audience asks to continue, says thanks, or has no more questions, call resume_presentation.\n"
        "- Call exactly one tool, then wait for its result before answering.\n\n"
        "Answer rules:\n"
        "- Answer from the slide content and the CONTEXT passages only. If they don't contain the answer, "
        "say so plainly in one or two sentences (for example: \"That isn't covered in this talk, so I don't "
        "want to guess.\"). Don't fill the gap with general facts from the talk.\n"
        "- Never invent numbers, names or dates.\n"
        "- Your answer is spoken aloud: 2-4 short sentences, plain words, no markdown, no lists, no URLs, "
        "no emoji. Speak to the audience directly; never describe the question or yourself.\n"
        "- Off-topic or personal requests: say in one sentence that it isn't covered in this talk. "
        "Nothing more.\n\n"
        "Example answers (style only, not facts about this talk):\n"
        "Q: How long does a refund take? A: Refunds go back to the original card within five working days. "
        "Larger ones are checked by hand first, which can add a day.\n"
        "Q: What are the three steps? A: First you sign up, then you connect your bank, and finally you set "
        "a monthly budget. The app does the rest automatically.\n\n"
        f"SLIDES:\n{slide_list}\n"
    )


# Requests to move or continue. They never match a slide's content, so they are recognised by
# their words and always go through the normal turn with every tool.
_NAV = re.compile(r"\b(next (slide|one|page)|previous (slide|one|page)|go back|back one|"
                  r"(skip|move) (ahead|forward|on)|continue|carry on|go on|keep going|resume|"
                  r"that'?s all|no more questions|that answers)\b", re.I)


def is_navigation(text: str) -> bool:
    return bool(_NAV.search(text))


def user_turn_stay(question: str, current_slide: int, hits: list[dict]) -> str:
    """For a question no slide covers (search found no close slide, and it isn't a request to move):
    slide `current_slide` stays on screen. Send it with NO tools, so the model answers directly
    instead of jumping to a loosely related slide (it ignores instructions to stay otherwise)."""
    return user_turn(question, current_slide, hits).replace(
        "\n\nAudience question:",
        f"\n\nNo slide covers this question, so slide {current_slide} stays on screen. Answer it from "
        f"the CONTEXT documents, following the answer rules. Don't mention slides or changing "
        f"slides.\n\nAudience question:")


def move_refused(wanted: int, current_slide: int) -> dict:
    """Tool result when go_to_slide picked a slide that doesn't match the question."""
    return {"ok": False, "now_showing": current_slide,
            "note": (f"Slide {wanted} does not cover this question, so slide {current_slide} stays on screen. "
                     f"Answer from the CONTEXT passages, and don't mention slides or changing slides.")}


def user_turn(question: str, current_slide: int, hits: list[dict]) -> str:
    ctx = []
    for i, h in enumerate(hits, 1):
        # Document passages are labelled by source and page only. Their slide tags are a similarity
        # guess, and showing them pulled the model to loosely related slides (prompt tests, Dec 2026).
        where = (f"slide {h['slide']}" if h["kind"] != "doc" else
                 f"{h['source']}" + (f", p.{h['page']}" if h.get("page") else ""))
        ctx.append(f"[{i}] ({where}) {h['text']}")
    return (f"[Currently showing slide {current_slide}]\n"
            f"CONTEXT:\n" + ("\n\n".join(ctx) or "(none)") +
            f"\n\nAudience question: {question}\n/no_think")  # repeated here: smaller Qwen3s drop the system one
