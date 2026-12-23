#!/usr/bin/env python3
"""Slide preparation pipeline for the local AI presenter (step 4).

Everything runs before the talk, one GPU model at a time:
  1. render    deck (PDF / PPTX / folder of images) -> slide PNGs + slide text + speaker notes
  2. describe  Qwen3-VL-8B (GPU) reads each slide image -> title, summary, key points, visuals, figures
  3. index     source documents -> chunks; Qwen3-Embedding-0.6B (CPU) embeds slides + chunks;
               chunks are tagged with slide numbers; stored in LanceDB
  4. scripts   Qwen3.5-9B (GPU) writes the spoken script per slide -> scripts/*.txt
  5. export    live/system_prompt.txt, live/tools.json, live/deck.json, review.md
  6. narrate   Pocket TTS or Kokoro (CPU) reads each script aloud -> audio/slide_NNN.wav, played during the talk

Quick start:
  python prepare.py all --deck talks/q3.pdf --docs talks/q3_sources/
  # review/edit prepared/q3/scripts/*.txt, then:
  python prepare.py export --out prepared/q3
  python prepare.py narrate --out prepared/q3
  python prepare.py ask --out prepared/q3 "What was the churn rate?"
  python present.py --out prepared/q3          # the live presenter in your browser

Run `python prepare.py <command> -h` for options.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
import time
from datetime import datetime
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from presenter.config import Config  # noqa: E402


# ---- state ------------------------------------------------------------------------
class Deck:
    def __init__(self, out: Path, cfg: Config):
        self.out, self.cfg = out, cfg
        self.mpath, self.spath = out / "manifest.json", out / "slides.json"
        self.manifest = json.loads(self.mpath.read_text()) if self.mpath.exists() else {}
        self.slides = json.loads(self.spath.read_text()) if self.spath.exists() else []

    def save(self) -> None:
        self.out.mkdir(parents=True, exist_ok=True)
        self.manifest["config"] = self.cfg.to_dict()
        self.manifest["updated"] = datetime.now().isoformat(timespec="seconds")
        for path, data in ((self.spath, self.slides), (self.mpath, self.manifest)):
            tmp = path.with_suffix(".tmp")
            tmp.write_text(json.dumps(data, indent=1, ensure_ascii=False))
            tmp.replace(path)

    @property
    def title(self) -> str:
        return (self.manifest.get("title") or (self.slides[0].get("title") if self.slides else "")
                or self.manifest.get("deck_name", "the talk"))

    def need(self, what: str) -> None:
        checks = {
            "slides": (bool(self.slides), "render"),
            "descriptions": (bool(self.slides) and all(s.get("summary") for s in self.slides), "describe"),
            "index": ((self.out / "index").exists(), "index"),
        }
        ok, cmd = checks[what]
        if not ok:
            sys.exit(f"{what} missing in {self.out}. Run: python prepare.py {cmd} --out {self.out}")


def file_hash(p: Path) -> str:
    h = hashlib.sha256()
    if p.is_dir():
        for f in sorted(p.iterdir()):
            if f.is_file():
                h.update(f.name.encode()); h.update(f.read_bytes())
    else:
        h.update(p.read_bytes())
    return h.hexdigest()[:16]


def stage(name: str):
    print(f"\n\033[1;36m== {name}\033[0m")
    return time.perf_counter()


# ---- stages -----------------------------------------------------------------------
def do_render(d: Deck, deck_path: Path, force: bool) -> None:
    from presenter.render import render

    t = stage(f"1/5 render  {deck_path}")
    h = file_hash(deck_path)
    if not force and d.slides and d.manifest.get("deck_hash") == h:
        print(f"  deck unchanged, keeping {len(d.slides)} rendered slides (use --force to re-render)")
        return
    if d.slides and d.manifest.get("deck_hash") not in (None, h):
        print("  deck changed: re-rendering; descriptions and the index will be rebuilt")
    old = {s["n"]: s for s in d.slides} if d.manifest.get("deck_hash") == h else {}
    slides = render(deck_path, d.out, d.cfg.render_width)
    for s in slides:  # keep descriptions when re-rendering the same deck with --force
        for k, v in old.get(s["n"], {}).items():
            s.setdefault(k, v)
    d.slides = slides
    d.manifest.update(deck=str(deck_path.resolve()), deck_hash=h, deck_name=deck_path.stem)
    d.save()
    print(f"  {len(slides)} slides -> {d.out / 'slides'}  ({time.perf_counter() - t:.1f}s)")


def do_describe(d: Deck, lm, force: bool) -> None:
    from presenter.describe import describe

    d.need("slides")
    t = stage("2/6 describe slides with Qwen3-VL-8B (GPU)")
    describe(d.out, d.slides, d.cfg, lm, force, d.save)
    print(f"  done in {time.perf_counter() - t:.1f}s")


def do_index(d: Deck, docs: list[Path] | None, lm, force: bool = False) -> None:
    from presenter.docs import load_chunks
    from presenter.index import build_index

    d.need("descriptions")
    t = stage("3/6 chunk documents + build the LanceDB index (CPU)")
    if docs is None:
        docs = [Path(p) for p in d.manifest.get("docs", [])]
    d.manifest["docs"] = [str(p.resolve()) for p in docs]
    from presenter.docs import find_docs
    sig = hashlib.sha256(json.dumps([
        [(str(f), f.stat().st_size, f.stat().st_mtime) for f in find_docs(docs)],
        [{k: s.get(k) for k in ("n", "title", "summary", "key_points", "visuals", "numbers", "native_text", "notes")}
         for s in d.slides],
        [d.cfg.embed_model, d.cfg.chunk_words, d.cfg.chunk_overlap_words, d.cfg.tag_min_sim, d.cfg.tag_margin,
         d.cfg.tag_max]], default=str).encode()).hexdigest()[:16]
    if not force and (d.out / "index").exists() and d.manifest.get("index", {}).get("signature") == sig:
        print("  slides, documents and settings unchanged: keeping the index (use --force to rebuild)")
        return
    # Images and scanned PDF pages are read by Qwen3-VL, so it stays loaded until the documents are read.
    chunks = load_chunks(docs, d.cfg.chunk_words, d.cfg.chunk_overlap_words, cfg=d.cfg, lm=lm) if docs else []
    if not docs:
        print("  no --docs given: indexing the slides only")
    if lm is not None:
        lm.unload_all()  # the VL model isn't needed any more; embeddings run on the CPU
    d.manifest["index"] = build_index(d.out, d.slides, chunks, d.cfg) | {"signature": sig}
    d.save()
    print(f"  done in {time.perf_counter() - t:.1f}s")


def do_scripts(d: Deck, lm, redo: str | None, overwrite_edits: bool) -> None:
    from presenter.scripts import write_scripts

    d.need("descriptions"); d.need("index")
    t = stage(f"4/6 write speaker scripts with {d.cfg.llm_identifier} (GPU, thinking {'on' if d.cfg.script_thinking else 'off'})")
    redo_set = None
    if redo:
        redo_set = set() if redo == "all" else {int(x) for x in redo.replace(" ", "").split(",") if x}
    write_scripts(d.out, d.slides, d.title, d.cfg, lm, d.save, redo_set, overwrite_edits)
    print(f"  done in {time.perf_counter() - t:.1f}s. Review and edit {d.out / 'scripts'}/slide_*.txt")


def do_export(d: Deck) -> None:
    from presenter import live_prompt

    d.need("descriptions")
    stage("5/6 export for the live loop")
    sdir = d.out / "scripts"
    for s in d.slides:  # pick up hand edits
        p = sdir / f"slide_{s['n']:03d}.txt"
        if p.exists():
            s["script"] = p.read_text().strip()
    if (d.out / "index").exists():  # scripts are searchable too: keep them in step with the files
        from presenter.index import refresh_script_records
        changed = refresh_script_records(d.out, d.slides, d.cfg)
        if changed:
            print(f"  search index: {changed} slide script(s) updated")
    live = d.out / "live"
    live.mkdir(exist_ok=True)
    (live / "system_prompt.txt").write_text(live_prompt.system_prompt(d.slides, d.title, d.cfg.presenter_name))
    (live / "tools.json").write_text(json.dumps(live_prompt.tools(len(d.slides)), indent=1))
    deck = {
        "title": d.title, "n_slides": len(d.slides), "out_dir": str(d.out.resolve()),
        "index": {"path": str((d.out / "index").resolve()), "table": "chunks",
                  "embed_model": d.cfg.embed_model, "query_prompt": f"Instruct: {d.cfg.query_task}\nQuery: ",
                  "reranker_model": d.cfg.reranker_model},
        "llm": {"identifier": d.cfg.llm_identifier, "context": d.cfg.live_context},
        "slides": [{k: s.get(k) for k in ("n", "image", "title", "one_line", "summary", "key_points",
                                         "visuals", "numbers", "notes", "script")} for s in d.slides],
    }
    for s in deck["slides"]:
        s["image"] = str((d.out / s["image"]).resolve())
    (live / "deck.json").write_text(json.dumps(deck, indent=1, ensure_ascii=False))

    # One file to read through before the talk.
    lines = [f"# {d.title}: review", "", f"{len(d.slides)} slides. Edit scripts in `scripts/slide_NNN.txt`, "
             "then rerun `python prepare.py export --out <this folder>`.", ""]
    missing = []
    for s in d.slides:
        lines += [f"## Slide {s['n']}: {s.get('title', '')}", "", f"![slide {s['n']}]({s['image']})", "",
                  f"**List entry:** {s.get('one_line', '')}", "", f"**Summary:** {s.get('summary', '')}", ""]
        if s.get("key_points"):
            lines += ["**Key points:**"] + [f"- {p}" for p in s["key_points"]] + [""]
        for v in s.get("visuals") or []:
            lines += [f"**{v.get('type', 'Visual').capitalize()}:** {v.get('description', '')}", ""]
        if s.get("numbers"):
            lines += ["**Figures:** " + "; ".join(s["numbers"]), ""]
        script = s.get("script") or ""
        if not script:
            missing.append(s["n"])
        words = len(script.split())
        lines += [f"**Script** ({words} words, ~{words / 150 * 60:.0f} s):", "", script or "_(no script yet)_", ""]
    (d.out / "review.md").write_text("\n".join(lines))
    total_words = sum(len((s.get("script") or "").split()) for s in d.slides)
    d.save()
    print(f"  {live / 'system_prompt.txt'}\n  {live / 'tools.json'}\n  {live / 'deck.json'}\n  {d.out / 'review.md'}")
    print(f"  talk length from scripts: {total_words} words, about {total_words / 150:.1f} min at 150 words/min")
    if missing:
        print(f"  [warn] slides without a script: {missing}")


def do_narrate(d: Deck, force: bool = False) -> None:
    """Read every slide's script aloud, ahead of time. Unchanged scripts in the same voice are skipped."""
    import numpy as np
    import soundfile as sf

    from presenter import speech
    from presenter.qa import sentences as qa_sentences

    stage(f"6/6 narrate the scripts with {'Pocket TTS' if speech.ENGINE == 'pocket' else 'Kokoro'} (CPU)")
    voice = speech.voice_id()
    sdir, adir = d.out / "scripts", d.out / "audio"
    adir.mkdir(exist_ok=True)
    meta_path = adir / "narration.json"
    meta = json.loads(meta_path.read_text()) if meta_path.exists() else {}
    tts = None
    total = 0.0
    for s in d.slides:
        p = sdir / f"slide_{s['n']:03d}.txt"
        text = p.read_text().strip() if p.exists() else ""
        if not text:
            print(f"  slide {s['n']:>3}: no script, skipped")
            continue
        wav = adir / f"slide_{s['n']:03d}.wav"
        h = hashlib.sha256(f"{voice}\n{text}".encode()).hexdigest()[:16]
        key = str(s["n"])
        if not force and wav.exists() and meta.get(key, {}).get("hash") == h:
            total += meta[key]["seconds"]
            continue
        if tts is None:
            tts = speech.make_tts(threads=d.cfg.cpu_threads)
        t = time.perf_counter()
        # Sentence by sentence, so the page can show each one as a caption while it is spoken.
        parts, captions, at = [], [], 0.0
        for sentence in qa_sentences(text):
            audio = tts.synth(sentence)
            captions.append([round(at, 2), sentence])
            parts.append(audio)
            at += len(audio) / speech.TTS_RATE
        sf.write(wav, np.concatenate(parts) if parts else np.zeros(0, dtype=np.float32), speech.TTS_RATE,
                 subtype="PCM_16")
        secs = at
        meta[key] = {"hash": h, "seconds": round(secs, 2), "captions": captions}
        meta_path.write_text(json.dumps(meta, indent=1))
        total += secs
        print(f"  slide {s['n']:>3}: {secs:5.1f}s of audio in {time.perf_counter() - t:.1f}s")
    print(f"  narration: {total / 60:.1f} min in {adir}")


def do_status(d: Deck) -> None:
    print(f"Prepared deck: {d.out}")
    print(f"  title: {d.title}\n  deck: {d.manifest.get('deck', '-')}")
    n = len(d.slides)
    desc = sum(bool(s.get("summary")) for s in d.slides)
    sdir = d.out / "scripts"
    scripts = len(list(sdir.glob("slide_*.txt"))) if sdir.exists() else 0
    idx = d.manifest.get("index", {})
    print(f"  slides rendered: {n}\n  described: {desc}/{n}\n  scripts: {scripts}/{n}")
    print(f"  index: {idx.get('rows', 0)} rows ({idx.get('doc_chunks', 0)} document chunks, "
          f"{idx.get('untagged_doc_chunks', 0)} without a slide tag)" if idx else "  index: not built")
    print(f"  live export: {'yes' if (d.out / 'live' / 'deck.json').exists() else 'no'}")
    adir = d.out / "audio"
    print(f"  narration: {len(list(adir.glob('slide_*.wav'))) if adir.exists() else 0}/{n} slides")


def do_query(d: Deck, question: str, k: int, top_n: int, rerank: bool) -> None:
    from presenter.index import Retriever

    d.need("index")
    r = Retriever(d.out, d.cfg, rerank=rerank)
    r.search("warm up", k=k, top_n=top_n)
    hits, t = r.search(question, k=k, top_n=top_n)
    print(f"\nQ: {question}")
    print(f"embed {t['embed_s']*1000:.0f} ms | search {t['search_s']*1000:.0f} ms | "
          f"rerank {t['rerank_s']*1000:.0f} ms | total {t['total_s']*1000:.0f} ms")
    print(f"slide to show (top hit's tag): {r.best_slide(hits)}\n")
    for i, h in enumerate(hits, 1):
        score = f"rerank {h['rerank']:.2f} " if "rerank" in h else ""
        page = f" p.{h['page']}" if h.get("page") else ""
        src = f"slide {h['slide']}" if h["kind"] != "doc" else f"{h['source']}{page} -> slides {h['slides'] or 'none'}"
        print(f"[{i}] {score}sim {h['sim']:.3f}  {h['kind']}  {src}\n    {h['text'][:220].replace(chr(10), ' ')}")


def do_ask(d: Deck, lm, question: str, current: int, top_n: int, rerank: bool) -> None:
    """Dry run of one live Q&A turn (no audio): search -> slide tool -> checks -> answer."""
    from presenter.qa import QA

    d.need("index")
    if not (d.out / "live" / "system_prompt.txt").exists():
        do_export(d)
    qa = QA(d.out, d.cfg, lm, rerank=rerank, top_n=top_n)
    qa.warm_up()
    t = qa.ask(question, current)
    tm = t.timings
    print(f"\nQ: {question}   (showing slide {current})")
    print(f"search {tm['search_s']:.2f}s; closest slide similarity {tm['slide_sim']:.2f}")
    if "tool_s" in tm:
        print(f"tool call in {tm['tool_s']:.2f}s: {t.action}")
    if t.note:
        print(f"  staying on slide {current}: {t.note}")
    print(f"slide now: {t.slide}" + ("   (resume the talk)" if t.resume else ""))
    if "answer_s" in tm:
        print(f"answer in {tm['answer_s']:.2f}s; end to end {tm['total_s']:.2f}s (LLM not streamed here)")
    print(f"\nA: {t.answer}")


# ---- CLI --------------------------------------------------------------------------
def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)

    def common(p, deck=False, docs=False):
        p.add_argument("--out", type=Path, help="output folder (default: prepared/<deck name>)")
        p.add_argument("--config", type=Path, default=HERE / "prep.toml", help="settings file (default: prep.toml)")
        p.add_argument("--no-manage-models", action="store_true",
                       help="don't load/unload LM Studio models with `lms`; load the right one yourself")
        if deck:
            p.add_argument("--deck", type=Path, required=True, help="PDF, PPTX/PPT/ODP/KEY, or a folder of slide images")
            p.add_argument("--title", help="talk title (default: first slide's title)")
        if docs:
            p.add_argument("--docs", type=Path, nargs="*",
                           help="source documents or folders: PDF, Word, PowerPoint, Excel, CSV, JSON, HTML, "
                                "EPUB, Markdown, text, images and more (see README.md)")
        return p

    p = common(sub.add_parser("all", help="run every stage"), deck=True, docs=True)
    p.add_argument("--force", action="store_true", help="re-render and re-describe every slide")
    p.add_argument("--redo-scripts", metavar="all|3,5", help="regenerate scripts (hand-edited ones are kept)")
    p.add_argument("--overwrite-edits", action="store_true")
    p = common(sub.add_parser("render", help="1. deck -> slide images + text"), deck=True)
    p.add_argument("--force", action="store_true")
    p = common(sub.add_parser("describe", help="2. Qwen3-VL-8B slide descriptions"))
    p.add_argument("--force", action="store_true", help="redo slides that are already described")
    p = common(sub.add_parser("index", help="3. chunk documents + LanceDB index"), docs=True)
    p.add_argument("--force", action="store_true", help="rebuild even if nothing changed")
    p = common(sub.add_parser("scripts", help="4. speaker scripts"))
    p.add_argument("--redo", metavar="all|3,5", help="regenerate these scripts (hand-edited ones are kept)")
    p.add_argument("--overwrite-edits", action="store_true", help="also replace scripts you edited")
    p.add_argument("--no-think", action="store_true", help="thinking off (faster, usually a bit flatter)")
    common(sub.add_parser("export", help="5. files for the live loop + review.md"))
    p = common(sub.add_parser("narrate", help="6. read each script aloud (Pocket TTS or Kokoro) -> audio/"))
    p.add_argument("--force", action="store_true", help="redo every slide, not only changed scripts")
    common(sub.add_parser("status", help="what has been prepared"))
    p = common(sub.add_parser("query", help="test retrieval (CPU only)"))
    p.add_argument("question"); p.add_argument("--k", type=int, default=15); p.add_argument("--top", type=int, default=5)
    p.add_argument("--no-rerank", action="store_true")
    p = common(sub.add_parser("ask", help="dry run of one live Q&A turn (no audio)"))
    p.add_argument("question"); p.add_argument("--slide", type=int, default=1, help="slide currently showing")
    p.add_argument("--top", type=int, default=4); p.add_argument("--no-rerank", action="store_true")
    a = ap.parse_args()

    out = a.out or (Path("prepared") / a.deck.stem if getattr(a, "deck", None) else None)
    if out is None:
        sys.exit("Pass --out <prepared deck folder> (or --deck for a new one).")
    cfg = Config.load(a.config, out / "manifest.json")
    if a.no_manage_models:
        cfg.manage_models = "off"
    if getattr(a, "no_think", False):
        cfg.script_thinking = False
    d = Deck(out, cfg)
    if getattr(a, "title", None):
        d.manifest["title"] = a.title

    def lm():
        from presenter.lmstudio import LMStudio
        return LMStudio(cfg)

    t0 = time.perf_counter()
    if a.cmd == "all":
        client = lm()
        print(f"Output: {out}   LM Studio: {cfg.base_url}   "
              f"model management: {'lms' if client.manage else 'manual (load models yourself)'}")
        steps = [("1 render slides", lambda: do_render(d, a.deck, a.force)),
                 ("2 describe slides (Qwen3-VL)", lambda: do_describe(d, client, a.force)),
                 ("3 read documents + index", lambda: do_index(d, a.docs, client, a.force)),
                 ("4 write scripts", lambda: do_scripts(d, client, a.redo_scripts, a.overwrite_edits)),
                 ("5 export live files", lambda: do_export(d)),
                 ("6 record narration", lambda: do_narrate(d, a.force))]
        took = []
        for name, run in steps:
            ts = time.perf_counter()
            run()
            took.append((name, time.perf_counter() - ts))
        print("\nTime per step (includes loading models):")
        for name, secs in took:
            print(f"  {name:<32} {secs // 60:3.0f} min {secs % 60:4.1f} s")
        total = time.perf_counter() - t0
        print(f"  {'total':<32} {total // 60:3.0f} min {total % 60:4.1f} s")
        print(f"\nAll stages done in {total / 60:.1f} min.")
        print(f"Next: read {out / 'review.md'}, edit scripts in {out / 'scripts'}/, then "
              f"`python prepare.py export --out {out}` and `python prepare.py narrate --out {out}`.\n"
              f"Then present: `python present.py --out {out}`.")
        if client.manage:
            print(f"Before the talk, load the model that answers live: "
                  f"lms unload --all && lms load {cfg.llm_model_key or '<model key>'} --gpu max "
                  f"--context-length {cfg.live_context} --identifier {cfg.llm_identifier}"
                  "   (`ask` and `present.py` do this for you)")
    elif a.cmd == "render":
        do_render(d, a.deck, a.force)
    elif a.cmd == "describe":
        do_describe(d, lm(), a.force)
    elif a.cmd == "index":
        do_index(d, a.docs, lm(), a.force)
    elif a.cmd == "scripts":
        do_scripts(d, lm(), a.redo, a.overwrite_edits)
    elif a.cmd == "export":
        do_export(d)
    elif a.cmd == "narrate":
        do_narrate(d, a.force)
    elif a.cmd == "status":
        do_status(d)
    elif a.cmd == "query":
        do_query(d, a.question, a.k, a.top, not a.no_rerank)
    elif a.cmd == "ask":
        do_ask(d, lm(), a.question, a.slide, a.top, not a.no_rerank)
    return 0


if __name__ == "__main__":
    sys.exit(main())
