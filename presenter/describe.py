"""Stage 2: Qwen3-VL-8B reads each slide image and writes a structured description."""
from __future__ import annotations

import base64
import io
import json
from pathlib import Path

from PIL import Image

from .lmstudio import LMStudio, parse_json

SCHEMA = {
    "type": "object",
    "properties": {
        "title": {"type": "string"},
        "one_line": {"type": "string"},
        "summary": {"type": "string"},
        "key_points": {"type": "array", "items": {"type": "string"}},
        "visuals": {"type": "array", "items": {
            "type": "object",
            "properties": {"type": {"type": "string"}, "description": {"type": "string"}},
            "required": ["type", "description"]}},
        "numbers": {"type": "array", "items": {"type": "string"}},
        "keywords": {"type": "array", "items": {"type": "string"}},
    },
    "required": ["title", "one_line", "summary", "key_points", "visuals", "numbers", "keywords"],
}

SYSTEM = """You read presentation slides and describe them precisely for a presenter's notes and a search index.
Rules:
- Use only what is visible on the slide (and the extracted text/notes given). Never invent facts or numbers.
- Copy every number exactly as shown, with its unit and what it measures.
- For each chart, table, diagram, photo or screenshot, describe what it shows: axes, series, trend, highest/lowest values, relationships, flow. Skip purely decorative images and logos.
- Write plain English sentences. No markdown.
Return a JSON object with these fields:
  title: the slide title (or a short made-up title if none is shown)
  one_line: under 15 words, what this slide is about, for a slide list ("Q3 revenue: $4.2M, up 18% QoQ")
  summary: 2-4 sentences covering the slide's message
  key_points: the main points, one short sentence each
  visuals: [{type, description}] for each chart/table/diagram/image (empty list if none)
  numbers: each figure as a short fact, e.g. "Churn rate: 2.1% in Q3" (empty list if none)
  keywords: 3-8 search terms, including names, products and acronyms on the slide"""


def _image_url(path: Path, max_side: int) -> str:
    return _pil_url(Image.open(path).convert("RGB"), max_side)


def _pil_url(img: Image.Image, max_side: int) -> str:
    """PNG data URL of `img`, downscaled so its longest side is at most `max_side`."""
    scale = max_side / max(img.size)
    if scale < 1:
        img = img.resize((round(img.width * scale), round(img.height * scale)), Image.LANCZOS)
    buf = io.BytesIO()
    img.save(buf, format="PNG", optimize=True)
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()


def describe(out: Path, slides: list[dict], cfg, lm: LMStudio, force: bool, save) -> None:
    todo = [s for s in slides if force or not s.get("summary")]
    if not todo:
        print("  all slides already described (use --force to redo)")
        return
    model = lm.ensure("vl", cfg.vl_context)
    total = len(slides)
    for s in todo:
        hints = []
        if s.get("native_text"):
            hints.append(f"Text extracted from the slide file (may be out of order):\n{s['native_text'][:2500]}")
        if s.get("notes"):
            hints.append(f"Speaker notes written by the author:\n{s['notes'][:2500]}")
        user = [
            {"type": "text", "text": f"Slide {s['n']} of {total}.\n" + ("\n\n".join(hints) or
                                                                      "No extracted text is available; read the image.")},
            {"type": "image_url", "image_url": {"url": _image_url(out / s["image"], cfg.vl_max_side)}},
        ]
        msgs = [{"role": "system", "content": SYSTEM}, {"role": "user", "content": user}]
        err = None
        for attempt in range(2):
            r = lm.chat(model, msgs, max_tokens=1500, temperature=0.1 if attempt == 0 else 0.3, json_schema=SCHEMA)
            try:
                d = parse_json(r.text)
                break
            except (ValueError, json.JSONDecodeError) as e:
                err = e
        else:
            print(f"  [warn] slide {s['n']}: could not parse the description ({err}); stored raw text")
            d = {"title": "", "one_line": "", "summary": r.text[:1500], "key_points": [], "visuals": [],
                 "numbers": [], "keywords": []}
        for k in SCHEMA["properties"]:
            s[k] = d.get(k, [] if SCHEMA["properties"][k]["type"] == "array" else "")
        s["describe_seconds"] = round(r.seconds, 2)
        save()
        print(f"  slide {s['n']:>3}/{total}  {r.seconds:5.1f}s  {s['one_line'][:70]}")
