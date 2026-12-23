"""Stage 4: the language model writes the spoken script for each slide.

Scripts are saved as scripts/slide_001.txt etc. for you to review and edit by hand.
Edited files are never overwritten unless you pass --overwrite-edits.
"""
from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path

from .lmstudio import LMStudio

SYSTEM = """You write the exact words a presenter will speak aloud for one slide of a live talk. A text-to-speech voice will read your text word for word.
Rules:
- Spoken English: short sentences, natural rhythm, contractions are fine. Talk to the audience ("you", "we").
- Plain text only: no markdown, no bullet points, no headings, no emojis, no stage directions, no "[pause]".
- Explain the slide; don't read its bullet points verbatim. Point to visuals naturally ("as the chart shows, ...").
- Use only facts from the slide and the source passages provided. Never invent numbers, names or dates. Say numbers the way a person would say them.
- Don't say "next slide", "on this slide we have", or "slide number". Don't greet the audience again after the first slide.
- Link smoothly from the previous slide where it helps, in a few words.
- Stay close to the requested length.
Reply with the script text only."""


def _clean(text: str) -> str:
    text = re.sub(r"[*_#`>]+", "", text)
    text = re.sub(r"^\s*(script|transcript)( for slide \d+)?\s*:\s*", "", text, flags=re.I)
    text = re.sub(r"^\s*[-•]\s+", "", text, flags=re.M)
    text = re.sub(r"\[[^\]]{0,30}\]", "", text)  # [pause], [Slide 3]
    text = text.strip().strip('"').strip()
    return re.sub(r"[ \t]+", " ", re.sub(r"\n{3,}", "\n\n", text))


def _hash(text: str) -> str:
    return hashlib.sha256(text.strip().encode()).hexdigest()[:16]


def _slide_block(s: dict) -> str:
    lines = [f"Title: {s.get('title', '')}", f"Summary: {s.get('summary', '')}"]
    if s.get("key_points"):
        lines.append("Key points:\n" + "\n".join(f"- {p}" for p in s["key_points"]))
    for v in s.get("visuals") or []:
        lines.append(f"Visual ({v.get('type', '')}): {v.get('description', '')}")
    if s.get("numbers"):
        lines.append("Figures: " + "; ".join(s["numbers"]))
    if s.get("native_text"):
        lines.append(f"Text on the slide:\n{s['native_text'][:1500]}")
    if s.get("notes"):
        lines.append(f"Author's speaker notes (follow their intent):\n{s['notes'][:2000]}")
    return "\n".join(lines)


def _passages(tbl, s: dict, emb, max_n: int = 4, max_words: int = 700) -> list[dict]:
    """Document chunks for this slide: chunks tagged with it, plus nearest by vector."""
    picked, seen = [], set()
    try:
        tagged = (tbl.search().where(f"kind = 'doc' AND array_has(slides, {int(s['n'])})")
                  .select(["id", "source", "page", "text", "slide_score"]).limit(50).to_list())
    except Exception:  # noqa: BLE001 - older lancedb without array_has
        tagged = [r for r in tbl.search().where("kind = 'doc'").select(["id", "source", "page", "text", "slides", "slide_score"])
                  .limit(100000).to_list() if s["n"] in (r.get("slides") or [])]
    tagged.sort(key=lambda r: -r["slide_score"])
    query = f"{s.get('title', '')}. {s.get('summary', '')} {' '.join(s.get('keywords') or [])}"
    near = (tbl.search(emb.queries([query])[0]).distance_type("cosine").where("kind = 'doc'", prefilter=True)
            .limit(max_n).to_list())
    words = 0
    for r in tagged[:max_n] + near:
        if r["id"] in seen or len(picked) >= max_n:
            continue
        w = len(r["text"].split())
        if picked and words + w > max_words:
            continue
        seen.add(r["id"]); picked.append(r); words += w
    return picked


def write_scripts(out: Path, slides: list[dict], deck_title: str, cfg, lm: LMStudio, save,
                  redo: set[int] | None, overwrite_edits: bool) -> None:
    import lancedb

    from .index import TABLE, Embedder

    sdir = out / "scripts"
    sdir.mkdir(exist_ok=True)
    gen_file = sdir / ".generated.json"
    generated = json.loads(gen_file.read_text()) if gen_file.exists() else {}

    def edited(path: Path) -> bool:
        return path.exists() and generated.get(path.name) != _hash(path.read_text())

    todo = []
    for s in slides:
        p = sdir / f"slide_{s['n']:03d}.txt"
        if p.exists():
            s["script"] = p.read_text().strip()  # pick up hand edits
            if not (redo is not None and (not redo or s["n"] in redo)):
                continue
            if edited(p) and not overwrite_edits:
                print(f"  slide {s['n']}: {p.name} was edited by hand, keeping it (--overwrite-edits to replace)")
                continue
        todo.append(s)
    save()
    if not todo:
        print("  all scripts exist (use --redo all or --redo 3,5 to regenerate)")
        return

    tbl = lancedb.connect(str(out / "index")).open_table(TABLE)
    emb = Embedder(cfg.embed_model, cfg.query_task, cfg.cpu_threads)
    model = lm.ensure("llm", cfg.script_context)
    outline = "\n".join(f"{s['n']}. {s.get('one_line') or s.get('title', '')}" for s in slides)
    total = len(slides)
    for s in todo:
        n = s["n"]
        short = n == 1 or (n == total and len(s.get("key_points") or []) <= 1)
        target = cfg.words_title_slide if short else cfg.words_per_slide
        prev = next((x for x in slides if x["n"] == n - 1), None)
        prev_tail = " ".join((prev or {}).get("script", "").split()[-60:])
        position = ("This is the FIRST slide: open the talk, greet the audience briefly, say what the talk covers."
                    if n == 1 else
                    "This is the LAST slide: wrap up the key messages and invite questions." if n == total else
                    f"This is slide {n} of {total}.")
        passages = _passages(tbl, s, emb)
        ptxt = "\n\n".join(f"[{p['source']}{', p.' + str(p['page']) if p.get('page') else ''}] {p['text']}"
                           for p in passages) or "(none)"
        user = (f"Talk: \"{deck_title}\", presented by {cfg.presenter_name} to {cfg.audience}.\n"
                + (f"Style: {cfg.style_notes}\n" if cfg.style_notes else "") +
                f"\nFULL OUTLINE:\n{outline}\n\n{position}\n\n"
                f"THIS SLIDE ({n}):\n{_slide_block(s)}\n\n"
                f"SOURCE PASSAGES (use only if relevant to this slide):\n{ptxt}\n\n"
                + (f"END OF THE PREVIOUS SLIDE'S SCRIPT:\n...{prev_tail}\n\n" if prev_tail else "") +
                f"Write the script for slide {n}: about {target} words.")
        api_off = not cfg.script_thinking and cfg.reasoning_effort  # Qwen 3.5; Qwen3 reads "/no_think" instead
        sys_txt = SYSTEM if cfg.script_thinking or api_off else "/no_think\n" + SYSTEM
        r = lm.chat(model, [{"role": "system", "content": sys_txt}, {"role": "user", "content": user}],
                    max_tokens=6000 if cfg.script_thinking else 1200, temperature=cfg.script_temperature,
                    extra={"reasoning_effort": cfg.reasoning_effort} if api_off else None)
        text = _clean(r.text)
        if not text:
            print(f"  [warn] slide {n}: empty script (finish_reason={r.finish_reason}); try again with --redo {n}")
            continue
        p = sdir / f"slide_{n:03d}.txt"
        p.write_text(text + "\n")
        generated[p.name] = _hash(text + "\n")
        gen_file.write_text(json.dumps(generated, indent=1))
        s["script"] = text
        s["script_sources"] = [f"{x['source']}" + (f" p.{x['page']}" if x.get("page") else "") for x in passages]
        save()
        print(f"  slide {n:>3}/{total}  {r.seconds:5.1f}s  {len(text.split()):>3} words  "
              f"({r.completion_tokens or '?'} tokens incl. thinking)")
