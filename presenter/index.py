"""Stage 3b: embed slides + document chunks on the CPU, tag chunks with slide numbers, store in
LanceDB. Also the Retriever (search + rerank) that the `query`/`ask` commands and the live loop use."""
from __future__ import annotations

import json
import os
import time
from pathlib import Path

import numpy as np

os.environ.setdefault("LANCE_LOG", "error")  # hide lance's info/warn logging
TABLE = "chunks"


def _set_threads(n: int) -> None:
    os.environ.setdefault("OMP_NUM_THREADS", str(n))
    os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")
    try:
        import torch
        torch.set_num_threads(n)
    except Exception:  # noqa: BLE001
        pass


class Embedder:
    """Qwen3-Embedding on CPU. Documents are embedded as-is; queries get the instruction prompt
    (Qwen3-Embedding is trained that way). The live loop must use the same model + instruction."""

    def __init__(self, model: str, task: str, threads: int):
        _set_threads(threads)
        self.model_name = model
        self.query_prompt = f"Instruct: {task}\nQuery: "
        if os.environ.get("AIPRES_FAKE_EMBED"):  # test-only: no model download
            self.st = None
            self.dim = 256
            return
        from sentence_transformers import SentenceTransformer
        t = time.perf_counter()
        import torch
        # float32: this CPU has no fast bfloat16 path; bf16 measured ~5x slower (72 ms vs 241 ms per query)
        self.st = SentenceTransformer(model, device="cpu", model_kwargs={"dtype": torch.float32})
        self.dim = self.st.get_sentence_embedding_dimension()
        print(f"  embedding model {model} loaded on CPU in {time.perf_counter() - t:.1f}s (dim {self.dim})")

    def _fake(self, texts):
        out = np.zeros((len(texts), self.dim), dtype=np.float32)
        for i, t in enumerate(texts):
            for w in t.lower().split():
                w = "".join(ch for ch in w if ch.isalnum())
                if len(w) > 2:
                    out[i, hash(w) % self.dim] += 1
        out /= np.linalg.norm(out, axis=1, keepdims=True) + 1e-9
        return out

    def docs(self, texts: list[str]) -> np.ndarray:
        if self.st is None:
            return self._fake(texts)
        return self.st.encode(texts, batch_size=8, normalize_embeddings=True, convert_to_numpy=True,
                              show_progress_bar=len(texts) > 16).astype(np.float32)

    def queries(self, texts: list[str]) -> np.ndarray:
        if self.st is None:
            return self._fake(texts)
        return self.st.encode(texts, prompt=self.query_prompt, normalize_embeddings=True,
                              convert_to_numpy=True).astype(np.float32)


# ---- record text -------------------------------------------------------------------
def slide_record_text(s: dict) -> str:
    parts = [f"Slide {s['n']}: {s.get('title') or ''}".strip(), s.get("summary", "")]
    if s.get("key_points"):
        parts.append("Key points: " + " ".join(s["key_points"]))
    if s.get("native_text"):
        parts.append("Slide text: " + s["native_text"][:1500])
    if s.get("notes"):
        parts.append("Speaker notes: " + s["notes"][:1500])
    return "\n".join(p for p in parts if p)


def slide_visual_text(s: dict) -> str:
    parts = []
    for v in s.get("visuals") or []:
        parts.append(f"{v.get('type', 'Visual').capitalize()}: {v.get('description', '')}")
    if s.get("numbers"):
        parts.append("Figures: " + "; ".join(s["numbers"]))
    if not parts:
        return ""
    return f"Slide {s['n']} ({s.get('title') or ''}) visuals and figures:\n" + "\n".join(parts)


def script_record(s: dict) -> dict:
    return {"kind": "slide_script", "slide": s["n"], "slides": [s["n"]], "source": "slides", "page": s["n"],
            "section": s.get("title", ""),
            "text": f"Slide {s['n']} ({s.get('title') or ''}), presenter's script:\n{s['script']}"}


def refresh_script_records(out: Path, slides: list[dict], cfg) -> int:
    """Put the current speaker scripts into the index (they are written after the index is built,
    and may be edited by hand). Only the script records are replaced. Returns how many changed."""
    import lancedb
    import pyarrow as pa

    tbl = lancedb.connect(str(out / "index")).open_table(TABLE)
    rows = tbl.to_arrow().to_pylist()
    old = {r["slide"]: r["text"] for r in rows if r["kind"] == "slide_script"}
    new = [script_record(s) for s in slides if s.get("script")]
    if {r["slide"]: r["text"] for r in new} == old:
        return 0
    emb = Embedder(cfg.embed_model, cfg.query_task, cfg.cpu_threads)
    vecs = emb.docs([r["text"] for r in new]) if new else []
    next_id = max((r["id"] for r in rows), default=-1) + 1
    for i, r in enumerate(new):
        r.update(id=next_id + i, slide_score=1.0, vector=vecs[i].tolist())
    tbl.delete("kind = 'slide_script'")
    if new:
        tbl.add(pa.Table.from_pylist(new, schema=tbl.schema))
    with open(out / "chunks.jsonl", "w") as f:
        for r in sorted(tbl.to_arrow().to_pylist(), key=lambda r: r["id"]):
            f.write(json.dumps({k: v for k, v in r.items() if k != "vector"}, ensure_ascii=False) + "\n")
    changed = sum(old.get(r["slide"]) != r["text"] for r in new) + len(set(old) - {r["slide"] for r in new})
    return changed


def tag_slides(sims: np.ndarray, cfg) -> tuple[list[int], float, int]:
    """sims: similarity of one chunk to every slide (index 0 = slide 1)."""
    order = np.argsort(-sims)
    best = float(sims[order[0]])
    tags = []
    if best >= cfg.tag_min_sim:
        for j in order[: cfg.tag_max]:
            if sims[j] >= best - cfg.tag_margin:
                tags.append(int(j) + 1)
    return tags, best, int(order[0]) + 1


def build_index(out: Path, slides: list[dict], doc_chunks: list[dict], cfg) -> dict:
    import lancedb
    import pyarrow as pa

    emb = Embedder(cfg.embed_model, cfg.query_task, cfg.cpu_threads)
    records = []
    for s in slides:
        records.append({"kind": "slide", "slide": s["n"], "slides": [s["n"]], "source": "slides",
                        "page": s["n"], "section": s.get("title", ""), "text": slide_record_text(s)})
        if s.get("script"):  # what the presenter says on this slide: closer to how people ask
            records.append(script_record(s))
        vt = slide_visual_text(s)
        if vt:
            records.append({"kind": "slide_visual", "slide": s["n"], "slides": [s["n"]], "source": "slides",
                            "page": s["n"], "section": s.get("title", ""), "text": vt})
    n_slide_recs = len(records)
    for c in doc_chunks:
        records.append({"kind": "doc", "slide": 0, "slides": [], "source": c["source"],
                        "page": c.get("page") or 0, "section": c.get("section") or "", "text": c["text"]})

    print(f"  embedding {len(records)} records ({n_slide_recs} from slides, {len(doc_chunks)} from documents) on CPU ...")
    t = time.perf_counter()
    embed_texts = [(f"{r['section']}\n{r['text']}" if r["kind"] == "doc" and r["section"] else r["text"])
                   for r in records]
    vecs = emb.docs(embed_texts)
    print(f"  embedded in {time.perf_counter() - t:.1f}s")

    # Tag document chunks with slides, using the main slide records.
    slide_idx = [i for i, r in enumerate(records) if r["kind"] == "slide"]
    slide_mat = vecs[slide_idx]
    untagged = 0
    for i, r in enumerate(records):
        r["slide_score"] = 1.0
        if r["kind"] != "doc":
            continue
        sims = slide_mat @ vecs[i]
        tags, best, best_slide = tag_slides(sims, cfg)
        r["slides"] = tags
        r["slide"] = tags[0] if tags else best_slide
        r["slide_score"] = round(best, 4)
        untagged += not tags

    for i, r in enumerate(records):
        r["id"] = i
        r["vector"] = vecs[i].tolist()
    schema = pa.schema([
        ("id", pa.int32()), ("kind", pa.string()), ("slide", pa.int32()), ("slides", pa.list_(pa.int32())),
        ("slide_score", pa.float32()), ("source", pa.string()), ("page", pa.int32()), ("section", pa.string()),
        ("text", pa.string()), ("vector", pa.list_(pa.float32(), emb.dim)),
    ])
    db = lancedb.connect(str(out / "index"))
    tbl = db.create_table(TABLE, data=pa.Table.from_pylist(records, schema=schema), mode="overwrite")

    # Human-readable copy, for review.
    with open(out / "chunks.jsonl", "w") as f:
        for r in records:
            f.write(json.dumps({k: v for k, v in r.items() if k != "vector"}, ensure_ascii=False) + "\n")
    print(f"  LanceDB table '{TABLE}': {tbl.count_rows()} rows -> {out / 'index'}")
    if doc_chunks:
        print(f"  document chunks tagged with a slide: {len(doc_chunks) - untagged}/{len(doc_chunks)} "
              f"(untagged ones are still searchable; the live loop just won't change slide for them)")
    return {"rows": len(records), "slide_records": n_slide_recs, "doc_chunks": len(doc_chunks),
            "untagged_doc_chunks": untagged, "dim": emb.dim, "embed_model": cfg.embed_model,
            "query_prompt": emb.query_prompt}


class Retriever:
    """Vector search + optional cross-encoder rerank, all on CPU."""

    def __init__(self, out: Path, cfg, rerank: bool = True):
        import lancedb

        self.cfg = cfg
        self.emb = Embedder(cfg.embed_model, cfg.query_task, cfg.cpu_threads)
        self.tbl = lancedb.connect(str(out / "index")).open_table(TABLE)
        self.reranker = None
        if rerank and cfg.reranker_model and not os.environ.get("AIPRES_FAKE_EMBED"):
            import torch
            from sentence_transformers import CrossEncoder
            t = time.perf_counter()
            self.reranker = CrossEncoder(cfg.reranker_model, device="cpu", max_length=512,
                                         model_kwargs={"dtype": torch.float32})
            print(f"  reranker {cfg.reranker_model} loaded in {time.perf_counter() - t:.1f}s")

    def search(self, question: str, k: int = 15, top_n: int = 5, where: str | None = None) -> tuple[list[dict], dict]:
        t0 = time.perf_counter()
        qv = self.emb.queries([question])[0]
        t1 = time.perf_counter()
        q = self.tbl.search(qv).distance_type("cosine").limit(k)
        if where:
            q = q.where(where, prefilter=True)
        hits = q.to_list()
        # How close the question is to each slide's own records (summary, key points, text, visuals),
        # whatever ranks first overall: tells whether a slide covers it, and which ones.
        slide_sims: dict[int, float] = {}
        for rec in (self.tbl.search(qv).distance_type("cosine").where("kind != 'doc'", prefilter=True)
                    .limit(1000).to_list()):
            sim = 1.0 - float(rec["_distance"])
            slide_sims[int(rec["slide"])] = max(sim, slide_sims.get(int(rec["slide"]), -1.0))
        slide_sim = max(slide_sims.values(), default=0.0)
        for h in hits:
            h.pop("vector", None)
            h["sim"] = 1.0 - float(h.pop("_distance", 1.0))
        t2 = time.perf_counter()
        if self.reranker and hits:
            scores = self.reranker.predict([(question, h["text"]) for h in hits], batch_size=16)
            for h, s in zip(hits, scores):
                h["rerank"] = float(s)
            hits.sort(key=lambda h: -h["rerank"])
        t3 = time.perf_counter()
        return hits[:top_n], {"embed_s": t1 - t0, "search_s": t2 - t1, "rerank_s": t3 - t2, "total_s": t3 - t0,
                              "slide_sim": slide_sim, "slide_sims": slide_sims,
                              "stay": slide_sim < self.cfg.stay_below_sim}

    def best_slide(self, hits: list[dict]) -> int | None:
        """Slide to show for these results: the top hit's slide tag (None if it has none)."""
        for h in hits:
            if h["slides"]:
                return int(h["slides"][0])
        return None
