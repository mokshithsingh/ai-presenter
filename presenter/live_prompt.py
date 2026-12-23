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


def slide_list(slides: list[dict]) -> str:
    def entry(s: dict) -> str:
        line = f"{s['n']}. {s.get('title') or '(untitled)'}: {s.get('one_line') or ''}".rstrip(": ")
        points = [p.strip().rstrip(".") for p in (s.get("key_points") or [])[:4] if p.strip()]
        return line + (f"\n   Covers: {'; '.join(points)}." if points else "")

    return "\n".join(entry(s) for s in slides)


def fast_system_prompt(slides: list[dict], deck_title: str, presenter_name: str, human: bool) -> str:
    """The fixed start of every prompt in the fast flow. It never changes during a talk, so it stays cached."""
    style = HUMAN_STYLE.strip() if human else (
        "Answer style: 2-4 short spoken sentences in plain words, no markdown, no lists, no URLs.")
    return (
        f"You are {presenter_name}, presenting the slide deck \"{deck_title}\" live and answering the audience's "
        "questions out loud. Each question takes two steps.\n\n"
        "STEP 1. You get the question and fill in two lines.\n"
        "SLIDE: the number from the SLIDES list that best answers the question, even if it is the current slide or "
        "the one next to it.\n"
        "OPENING: what you say out loud while you think. One relaxed sentence of 7 to 14 words about what you are "
        "about to look at, naming the topic of THIS question, in a tone that fits the type of question: walk through "
        "a how, dig into a why, take a worry seriously, look up a number, smile at a joke. You haven't looked "
        "anything up yet, so it never explains, never states a fact, and never says whether the talk covers it. "
        "Avoid the worn-out \"see if we have details on\".\n"
        "Examples from other talks (for the tone, never reuse their words or topics):\n"
        "How do you keep the bread fresh?\nSLIDE: 4\nOPENING: Let me walk you through a night in the life of that bread.\n"
        "Why do you close on Mondays?\nSLIDE: 7\nOPENING: So, let's get to the bottom of those quiet Mondays.\n"
        "Will this scratch my floor?\nSLIDE: 2\nOPENING: Let's make sure your floor is safe before anything else.\n"
        "How many people came last year?\nSLIDE: 9\nOPENING: Right, let me dig up last year's turnout for you.\n"
        "Is it cheaper than the bus?\nSLIDE: 5\nOPENING: Hmm, let's put us next to the bus for a second.\n"
        "Can I bring my dog?\nSLIDE: 3\nOPENING: Ah, let me think about whether your dog gets a seat.\n"
        "Who's your favourite singer?\nSLIDE: 1\nOPENING: Let me not start a fight in here over singers.\n\n"
        "STEP 2. You get CONTEXT passages. Give the answer itself, carrying straight on from your opening "
        "sentence without repeating it.\n"
        "- Use only the slides and the CONTEXT. Never invent numbers, names or dates. If they don't contain the "
        "answer, say only: \"That isn't covered in this talk.\"\n"
        "- It is spoken aloud: no markdown, lists, URLs or emoji. Never mention these steps or the CONTEXT.\n\n"
        f"{style}\n\nSLIDES:\n{slide_list(slides)}\n")


def fast_question(question: str, current_slide: int) -> str:
    return (f"STEP 1. Slide {current_slide} is showing. Question: {question}\n"
            "OPENING: only what you're about to look at. No facts, no numbers, and nothing on whether it's covered.")


# How an opening sentence starts. The model writes the rest to fit the question. Started this way it says what
# it is about to look at; left free, a third of them stated facts or wrongly said "that isn't covered" (Dec 2026).
OPENING_STARTS = ["Let me", "So, let's", "Right, let me", "Let's", "Ah, let's", "Hmm, let me"]


def fast_context(question: str, hits: list[dict], slide: dict | None, human: bool) -> str:
    """Step 2: what the answer may use. `slide` is the slide now showing, None if none covers the question."""
    ctx = []
    for h in hits:
        where = (f"slide {h['slide']}" if h["kind"] != "doc" else
                 f"{h['source']}" + (f", p.{h['page']}" if h.get("page") else ""))
        text = h["text"]
        if h["kind"] == "slide":  # its key points are already in the SLIDES list
            text = re.sub(r"^Key points: .*\n?", "", text, flags=re.M)
        ctx.append(f"({where}) {text}")
    if slide and not any(h["kind"] == "slide" and h["slide"] == slide["n"] for h in hits):
        ctx.append(f"(slide {slide['n']}, now showing) {slide.get('summary') or ''}")
    ask = ("Two or three short sentences, under 40 words, in everyday words. Make the first one under 10 words. Facts only from above; if it isn't "
           "there, say only \"That isn't covered in this talk.\" Give one or the other, never both." if human else "Answer in 2-4 short sentences.")
    return "STEP 2. CONTEXT:\n" + "\n\n".join(ctx) + f"\n\nNow answer: {question}\n{ask}"


# Requests to move or continue. They never match a slide's content, so they are recognised by
# their words and always go through the normal turn with every tool.
_NAV = re.compile(r"\b(next (slide|one|page)|previous (slide|one|page)|go back|back one|"
                  r"(skip|move) (ahead|forward|on)|continue|carry on|go on|keep going|resume|"
                  r"that'?s all|no more questions|that answers)\b", re.I)


_RESUME = re.compile(r"\b(continue|carry on|go on|keep going|resume|that'?s all|no more questions|that answers)\b", re.I)


def is_resume(text: str) -> bool:
    """A request to pick the talk up again, as opposed to moving one slide."""
    return bool(_RESUME.search(text))


_BACK = re.compile(r"\b(previous|back)\b", re.I)


def move(text: str, picked: int | None, current: int) -> tuple[str, int] | None:
    """What a request to move asks for: (action, slide). None if it names some other slide ("go back to the
    one about pricing"), which is then handled like a question."""
    if not is_navigation(text):
        return None
    if is_resume(text):
        return "resume_presentation", current
    if picked and abs(picked - current) > 1:
        return None
    return ("previous_slide", current - 1) if _BACK.search(text) else ("next_slide", current + 1)


def is_plain_move(text: str) -> bool:
    """A move that needs no model at all, like "Next slide, please"."""
    return is_navigation(text) and len(text.split()) <= 8 and not re.search(r"\b(about|where|when|with|how)\b", text, re.I)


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


# Given with the slide tool's result (or the question, when the slide stays), not in the system prompt:
# right before the answer it is followed more closely, and the slide-pick prompt stays the same.
HUMAN_STYLE = """\
Speaking style for this answer: you're a person on stage, chatting with someone who raised a hand. Not a manual.
- First words = the answer. Never start by repeating the question back.
- Two or three short sentences, under 40 words in all. Contractions, "we" and "you".
- Describe what happens in plain words. Leave out function names, file names, paths, settings and jargon unless they asked for one.
- Sounding relaxed never means guessing. Every fact must be in the slide or CONTEXT, with numbers kept exactly, and no extra details about how or why.
- If they don't mention it, don't answer yes, no, "not yet" or "coming later". Say only: "That isn't covered in this talk."
- End when it's answered. No recap, no benefits, no "this ensures".
Two examples from a sports club, for the tone only. Never reuse their words or facts:
Too stiff: "Court access is permitted until 22:00, after which entry is automatically disabled by the door controller."
Like this: "Until ten at night. After that the doors lock on their own."
Too stiff: "Membership cancellation is processed at the end of the calendar month in which the request is submitted."
Like this: "You can leave whenever you want. It just runs to the end of that month."
"""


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
