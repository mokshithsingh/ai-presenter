"""Settings for the preparation pipeline.

Defaults live here. Override any of them in a TOML file (default: ./prep.toml, see
prep.example.toml) or with command-line flags. The settings used for a deck are saved in
<out>/manifest.json, so later stages and the live loop use the same models.
"""
from __future__ import annotations

import dataclasses
import json
import tomllib
from dataclasses import dataclass, field
from pathlib import Path


@dataclass
class Config:
    # ---- LM Studio -------------------------------------------------------
    base_url: str = "http://localhost:1234/v1"
    # "auto": load/unload models with the `lms` CLI if it is installed (one model at a time).
    # "off": never touch LM Studio's loaded models; you load the right one yourself.
    manage_models: str = "auto"
    # Model keys as shown by `lms ls`. Empty = find it automatically by name.
    vl_model_key: str = ""          # Qwen3-VL-8B-Instruct (reads slide images)
    llm_model_key: str = "qwen3.5-9b"  # writes the scripts and answers live
    vl_identifier: str = "qwen3-vl-8b"
    llm_identifier: str = "qwen3.5-9b"
    vl_context: int = 8192
    script_context: int = 16384     # offline only; thinking needs room. Live uses live_context.
    live_context: int = 8192
    # How to turn thinking off: "none" for models that think unless told not to by the API (Qwen 3.5).
    # Empty = Qwen3's own "/no_think" in the prompt.
    reasoning_effort: str = "none"
    # How live answers sound. "plain": the answer rules in the prompt. "human": the same rules plus a
    # speaking-style note next to the question (live_prompt.HUMAN_STYLE). Slide picking is the same.
    answer_style: str = "human"
    # How a live question runs. "tools": slide tool call, then the answer, with fixed openers ("Sure.").
    # "fast": the model picks the slide and says its own opening sentence at once, then answers; every
    # step adds to one prompt that LM Studio already has in its cache (presenter/qa.py, _ask_fast).
    live_flow: str = "fast"

    # ---- Rendering ---------------------------------------------------------
    render_width: int = 1920        # PNG width saved for display in the live loop
    vl_max_side: int = 1280         # images are downscaled to this before going to the VL model
                                    # (Qwen3-VL: ~1 token per 32x32 px, so 1280x720 is ~900 tokens)

    # ---- Documents and chunking -------------------------------------------
    chunk_words: int = 220
    chunk_overlap_words: int = 40

    # ---- Embeddings / retrieval (CPU) --------------------------------------
    embed_model: str = "Qwen/Qwen3-Embedding-0.6B"
    reranker_model: str = "BAAI/bge-reranker-v2-m3"
    cpu_threads: int = 4
    query_task: str = ("Given a question from the audience of a presentation, "
                       "retrieve slide content and document passages that answer it")
    # A document chunk is tagged with every slide whose similarity is within tag_margin of
    # its best slide (max tag_max slides), as long as it is at least tag_min_sim.
    tag_min_sim: float = 0.40
    tag_margin: float = 0.04
    tag_max: int = 3
    # Live Q&A: if no slide record is at least this similar to the question, the answer is only in
    # the documents, so the presenter stays on the current slide instead of jumping to a loose match.
    stay_below_sim: float = 0.40
    # Live Q&A: the model may only move to a slide whose own records (the VL summary, key points,
    # text) are at least this similar to the question; otherwise the slide stays where it is.
    move_min_sim: float = 0.35

    # ---- Scripts -----------------------------------------------------------
    presenter_name: str = "the presenter"
    audience: str = "a general professional audience"
    words_per_slide: int = 110      # ~45 s at 150 words/min
    words_title_slide: int = 60
    script_thinking: bool = False   # think before writing a script. Qwen 3.5 can run past its token limit; Qwen3-8B was fine
    script_temperature: float = 0.6
    style_notes: str = ""           # extra instructions for the script writer, e.g. tone

    extra: dict = field(default_factory=dict)

    # ------------------------------------------------------------------------
    def update(self, values: dict) -> None:
        names = {f.name for f in dataclasses.fields(self)}
        for k, v in values.items():
            if v is None:
                continue
            k = k.replace("-", "_")
            if k in names:
                setattr(self, k, v)
            else:
                self.extra[k] = v

    def to_dict(self) -> dict:
        return dataclasses.asdict(self)

    @classmethod
    def load(cls, toml_path: Path | None, manifest_path: Path | None = None) -> "Config":
        cfg = cls()
        if manifest_path and manifest_path.exists():
            saved = json.loads(manifest_path.read_text()).get("config", {})
            for k in ("manage_models", "script_thinking", "llm_model_key", "llm_identifier",
                      "reasoning_effort", "answer_style", "live_flow"):  # per-run choices, not deck settings
                saved.pop(k, None)
            cfg.update(saved)
        if toml_path and toml_path.exists():
            with open(toml_path, "rb") as f:
                data = tomllib.load(f)
            flat = {}
            for k, v in data.items():  # allow optional [sections]
                if isinstance(v, dict):
                    flat.update(v)
                else:
                    flat[k] = v
            cfg.update(flat)
        return cfg
