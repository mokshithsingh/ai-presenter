"""Measure how well the presenter picks the slide for an audience question.

Compares three ways of choosing the slide on a prepared deck:
  llm     the model picks with its go_to_slide tool, using the live prompt (the current design)
  search  the top search hit's slide tag, no LLM
  hybrid  search suggests a slide in the user turn, the model confirms or overrides it
  stay    like llm, plus a rule to stay on the current slide when no slide covers the question
  live    the live design: the model with the live prompt, but when no slide record is a close
          search match (cfg.stay_below_sim) it answers without tools and stays on the slide, and
          it only moves to a slide whose own records match the question (cfg.move_min_sim)
  nomatch like stay, and when no slide record is a close search match (best similarity below
          --slide-sim), the user turn says so and suggests staying on the current slide
It also reports search quality with and without the reranker.

Questions file (JSON): {"questions": [{"q": ..., "current": 5, "best": [6], "stay_ok": false,
"doc_only": false}, ...]}. A pick is right if it is in `best`, or if it stays on the current
slide and `stay_ok` is true (the answer is only in the documents).

  python bench/slide_choice.py --out prepared/<deck> --questions prepared/<deck>/eval_questions.json
"""
from __future__ import annotations

import argparse
import json
import statistics
import time
from pathlib import Path

import sys

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))  # run from anywhere: find presenter/

from presenter import live_prompt  # noqa: E402
from presenter.config import Config  # noqa: E402


def hybrid_turn(question: str, current: int, hits: list[dict], suggested: int | None, slides: list[dict]) -> str:
    base = live_prompt.user_turn(question, current, hits)
    if suggested:
        title = slides[suggested - 1].get("title") or ""
        hint = (f"SEARCH SUGGESTS: slide {suggested} (\"{title}\") best matches this question. "
                f"Call go_to_slide({suggested}) unless another slide in the SLIDES list clearly answers it better. "
                f"If no slide covers it and the answer is only in the CONTEXT documents, "
                f"call go_to_slide({current}) to stay.")
    else:
        hint = (f"SEARCH SUGGESTS: no slide matches well. If no slide covers it, call go_to_slide({current}) to stay.")
    return base.replace("\n\nAudience question:", f"\n\n{hint}\n\nAudience question:")


STAY_RULE = ("- If no slide in the SLIDES list covers the question and the answer is only in the CONTEXT "
             "documents, call go_to_slide with the CURRENT slide number to stay where you are.\n")


def with_stay_rule(system: str) -> str:
    return system.replace("- Call next_slide or previous_slide ONLY", STAY_RULE + "- Call next_slide or previous_slide ONLY", 1)


def slide_from_call(calls, current: int, n_slides: int) -> int:
    if not calls:
        return current
    name, args = calls[0]
    n = {"go_to_slide": args.get("n"), "next_slide": current + 1, "previous_slide": current - 1}.get(name, current)
    try:
        return max(1, min(n_slides, int(n)))
    except (TypeError, ValueError):
        return current


def right(pick: int, q: dict) -> bool:
    return pick in q["best"] or (q.get("stay_ok", False) and pick == q["current"])


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", type=Path, required=True, help="prepared deck folder")
    ap.add_argument("--questions", type=Path, required=True)
    ap.add_argument("--repeat", type=int, default=2, help="LLM runs per question and mode")
    ap.add_argument("--top-n", type=int, default=5)
    ap.add_argument("--no-llm", action="store_true", help="search only (CPU)")
    ap.add_argument("--no-rerank-test", action="store_true", help="skip the reranker comparison")
    ap.add_argument("--modes", default="llm,live", help="LLM modes: llm, live, hybrid, stay, nomatch")
    ap.add_argument("--slide-sim", type=float, default=0.45, help="nomatch: closest slide below this = no match")
    ap.add_argument("--json", type=Path, help="write every result here")
    a = ap.parse_args()

    cfg = Config.load(Path("prep.toml") if Path("prep.toml").exists() else None, a.out / "manifest.json")
    slides = json.loads((a.out / "slides.json").read_text())
    qs = json.loads(a.questions.read_text())["questions"]
    from presenter.index import Retriever

    results = {"questions": qs, "search": {}, "llm": {}}

    # ---- search, with and without the reranker ----
    for rerank in ([False] if a.no_rerank_test else [False, True]):
        r = Retriever(a.out, cfg, rerank=rerank)
        r.search("warm up", top_n=a.top_n)
        rows = []
        for q in qs:
            hits, t = r.search(q["q"], top_n=a.top_n)
            pick = r.best_slide(hits) or q["current"]
            tags = [set([h["slide"]] + list(h.get("slides") or [])) for h in hits]
            rows.append({"pick": pick, "right": right(pick, q), "s": t["total_s"],
                         "hit1": bool(q["best"]) and bool(tags[0] & set(q["best"])) if tags else False,
                         "hit5": bool(q["best"]) and any(tg & set(q["best"]) for tg in tags),
                         "hits": [{k: h.get(k) for k in ("kind", "slide", "slides", "source", "page", "sim", "rerank")}
                                  | {"text": h["text"][:120]} for h in hits]})
        results["search"]["rerank" if rerank else "plain"] = rows
        if not rerank:
            plain = [r.search(q["q"], top_n=a.top_n) for q in qs]
            plain_hits = [h for h, _ in plain]
            stays = [info["stay"] for _, info in plain]
            slide_sims = [info["slide_sims"] for _, info in plain]
            suggestions = [r.best_slide(h) for h in plain_hits]
            # closest slide record (not document chunk) for each question
            best_slide_sim = [max([h["sim"] for h in r.search(q["q"], k=200, top_n=200,
                                                               where="kind != 'doc'")[0]] or [0.0]) for q in qs]
            results["best_slide_sim"] = best_slide_sim

    # ---- LLM: current design vs hybrid ----
    if not a.no_llm:
        from presenter.lmstudio import LMStudio
        lm = LMStudio(cfg)
        model = lm.ensure("llm", cfg.live_context)
        sys_msg = {"role": "system", "content": (a.out / "live" / "system_prompt.txt").read_text()}
        tools = json.loads((a.out / "live" / "tools.json").read_text())
        extra, tail = None, ""
        if cfg.reasoning_effort:  # as presenter/qa.py: thinking off through the API, not "/no_think"
            from presenter.qa import TOOL_ONLY
            extra, tail = {"reasoning_effort": cfg.reasoning_effort}, TOOL_ONLY
            sys_msg["content"] = sys_msg["content"].removeprefix("/no_think\n")
        lm.chat(model, [sys_msg, {"role": "user", "content": "warm up"}], max_tokens=1, tools=tools)
        stay_sys = {"role": "system", "content": with_stay_rule(sys_msg["content"])}
        assert stay_sys["content"] != sys_msg["content"], "live prompt changed: update STAY_RULE's anchor"
        for mode in a.modes.split(","):
            rows = []
            for i, q in enumerate(qs):
                hits = plain_hits[i]
                turn = (hybrid_turn(q["q"], q["current"], hits, suggestions[i], slides) if mode == "hybrid"
                        else live_prompt.user_turn(q["q"], q["current"], hits))
                if mode == "nomatch" and best_slide_sim[i] < a.slide_sim:
                    turn = turn.replace("\n\nAudience question:", (
                        f"\n\nSEARCH NOTE: no slide is a close match for this question; the answer is probably "
                        f"only in the CONTEXT documents. Unless a slide in the SLIDES list clearly covers it, "
                        f"call go_to_slide({q['current']}) to stay on the current slide.\n\nAudience question:"))
                system = stay_sys if mode in ("stay", "nomatch") else sys_msg
                use_tools = tools
                if mode == "live" and stays[i] and not live_prompt.is_navigation(q["q"]):
                    turn = live_prompt.user_turn_stay(q["q"], q["current"], hits)
                    use_tools = None
                if extra:
                    turn = turn.replace("\n/no_think", "") + (tail if use_tools else "")
                for rep in range(a.repeat):
                    res = lm.chat(model, [system, {"role": "user", "content": turn}], max_tokens=300,
                                  temperature=0.2, tools=use_tools, extra=extra,
                                  tool_choice="required" if mode == "live" else "auto")  # as presenter/qa.py
                    pick = slide_from_call(res.tool_calls, q["current"], len(slides))
                    if (mode == "live" and res.tool_calls and res.tool_calls[0][0] == "go_to_slide"
                            and pick != q["current"] and slide_sims[i].get(pick, 0.0) < cfg.move_min_sim):
                        pick = q["current"]  # target slide doesn't match the question: stay
                    rows.append({"i": i, "rep": rep, "pick": pick, "right": right(pick, q), "s": res.seconds,
                                 "answer": res.text[:300],
                                 "call": [c[0] for c in res.tool_calls], "p_tok": res.prompt_tokens})
            results["llm"][mode] = rows

    # ---- report ----
    def pct(rows, sel):
        rs = [x for x in rows if sel(x)]
        return f"{sum(x['right'] for x in rs)}/{len(rs)} ({100 * sum(x['right'] for x in rs) / max(1, len(rs)):.0f}%)"

    deck = lambda i: not qs[i].get("doc_only") and not qs[i].get("nav")
    docs = lambda i: bool(qs[i].get("doc_only"))
    nav = lambda i: bool(qs[i].get("nav"))
    print(f"\n{len(qs)} questions: {sum(deck(i) for i in range(len(qs)))} about the slides, "
          f"{sum(docs(i) for i in range(len(qs)))} only answered in the documents, "
          f"{sum(nav(i) for i in range(len(qs)))} navigation requests")
    print(f"{'method':28} {'deck questions':>16} {'docs-only':>14} {'navigation':>12} {'median s':>9}")
    for name, rows in results["search"].items():
        idx = [dict(x, i=i) for i, x in enumerate(rows)]
        print(f"{'search, ' + name:28} {pct(idx, lambda x: deck(x['i'])):>16} {pct(idx, lambda x: docs(x['i'])):>14} "
              f"{pct(idx, lambda x: nav(x['i'])):>12} {statistics.median(x['s'] for x in rows):9.2f}")
    for name, rows in results["llm"].items():
        print(f"{name + ' (x' + str(a.repeat) + ')':28} {pct(rows, lambda x: deck(x['i'])):>16} "
              f"{pct(rows, lambda x: docs(x['i'])):>14} {pct(rows, lambda x: nav(x['i'])):>12} "
              f"{statistics.median(x['s'] for x in rows):9.2f}")
    for name, rows in results["search"].items():
        dq = [x for i, x in enumerate(rows) if deck(i)]
        print(f"search {name}: right slide in top hit {sum(x['hit1'] for x in dq)}/{len(dq)}, "
              f"in top {a.top_n} {sum(x['hit5'] for x in dq)}/{len(dq)} (deck questions)")
    print("\nWrong picks:")
    for name, rows in list(results["search"].items()) + list(results["llm"].items()):
        bad = {}
        for j, x in enumerate(rows):
            i = x.get("i", j)
            if not x["right"]:
                bad.setdefault(i, []).append(x["pick"])
        for i, picks in bad.items():
            q = qs[i]
            print(f"  {name:7} '{q['q']}' (on {q['current']}, want {q['best'] or 'stay'}): got {picks}")
    if a.json:
        a.json.write_text(json.dumps(results, indent=1, default=str))
        print(f"\nAll results: {a.json}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
