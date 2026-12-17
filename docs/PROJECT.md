# Architecture

This document explains how the local AI presenter is built: the parts, how data moves between them, and the design choices behind them. For installation and usage, see the [README](../README.md). For measured speeds, see [benchmarks.md](benchmarks.md).

## Goal

Give a slide talk and answer the audience's questions, out loud, on one laptop, with no cloud services. The work is split in two:

- **Preparation**, before the talk, where speed doesn't matter. Large models read the slides and source documents and write everything the live presenter will need.
- **The live loop**, during the talk, where every step counts toward the delay between a question and the spoken answer.

Anything that can be done ahead of time is done in preparation, so the live loop only has to listen, search, choose a slide and answer.

## Models and where they run

| Job | Model | Device | Used in |
|---|---|---|---|
| Read slide images, scans and pictures | Qwen3-VL-8B-Instruct | GPU, via LM Studio | Preparation |
| Write slide scripts | Qwen3-8B, thinking on | GPU, via LM Studio | Preparation |
| Answer questions and change slides | Qwen3-8B, thinking off | GPU, via LM Studio | Live |
| Embeddings | Qwen3-Embedding-0.6B (sentence-transformers, float32) | CPU | Both |
| Reranking (optional) | bge-reranker-v2-m3 or bge-reranker-base | CPU | Testing only, off live |
| Speech to text | faster-whisper `small.en`, int8_float16 | GPU, alongside Qwen3-8B | Live |
| Text to speech | Kokoro-82M | CPU | Preparation (slide narration) and live (answers) |
| Vector store | LanceDB | Disk | Both |

Two rules shape this split:

1. **One LM Studio model on the GPU at a time.** An 8 GB GPU holds one 8B model at 4-bit with its cache. The pipeline unloads one model before loading the next, using LM Studio's `lms` command.
2. **Everything else on the CPU, with one exception.** PyTorch is installed CPU-only and pinned, so no package can pull in a CUDA build and take GPU memory from the language model. The exception is Whisper: faster-whisper runs on CTranslate2, not PyTorch, and `small.en` in int8_float16 needs only about 0.4 GB of VRAM. On the GPU it transcribes a chunk in about 0.07 s, roughly ten times faster than on the CPU, without slowing Qwen3-8B down.

The language models are reached through LM Studio's OpenAI-compatible server (`presenter/lmstudio.py`), so any server with the same API and tool calling could replace it.

## Preparation pipeline

`prepare.py` runs five stages. Each stage reads what the previous ones saved in the output folder, so any stage can be rerun on its own.

```
deck (PDF, PPTX, images)
   │
   ▼
1 render ──────────► slide PNGs, slide text, speaker notes
   │
   ▼
2 describe ────────► per slide: title, one-line summary, summary, key points,
   │  Qwen3-VL         visuals, numbers, keywords (JSON schema output)
   │
source documents ──► 3 index ──► chunks embedded with Qwen3-Embedding,
   │                    │          tagged with slide numbers, stored in LanceDB
   ▼                    ▼
4 scripts ─────────► one spoken script per slide (Qwen3-8B, thinking on),
   │                   using the slide and its tagged document passages
   ▼
5 export ──────────► live system prompt, tool definitions, deck.json, review.md
```

A planned sixth stage will render each slide's script to audio with Kokoro ahead of time, so the live loop only has to synthesize answers.

### 1. Render (`presenter/render.py`)

- PDFs are rendered with pypdfium2. PowerPoint, Keynote and OpenDocument decks are converted to PDF with LibreOffice first. A folder of images is used as is, in natural sort order.
- Each slide is saved as a PNG at `render_width` (1920 px by default) for display during the talk.
- Slide text comes from the PDF. Speaker notes come from the `.pptx` when one is given.

### 2. Describe (`presenter/describe.py`)

Qwen3-VL reads each slide image, downscaled to `vl_max_side` (about 900 image tokens for a 16:9 slide), and returns JSON that follows a fixed schema: `title`, `one_line`, `summary`, `key_points`, `visuals`, `numbers` and `keywords`. The descriptions are the main source for search and for the scripts, because they cover charts and diagrams that have no text layer.

### 3. Index (`presenter/docs.py`, `presenter/index.py`)

**Reading documents.** Every supported format goes through one reader, [markitdown](https://github.com/microsoft/markitdown), which turns the file into Markdown. Three kinds of file get extra help:

| Kind | How it's read |
|---|---|
| PDF | pypdfium2, page by page, so each chunk keeps its page number. Pages with almost no text (scans) go to Qwen3-VL |
| Images | Qwen3-VL transcribes the text and describes charts and diagrams |
| Old or OpenDocument office files (DOC, ODT, RTF, PPT, ODP, ODS) | LibreOffice converts them to DOCX, PPTX or XLSX, then markitdown reads them |

Unsupported files are refused with a message rather than read as garbage. The full list of types is in the README.

**Chunking.** The Markdown is split into blocks by heading and paragraph, then packed into chunks of about `chunk_words` words with `chunk_overlap_words` overlap. Each chunk keeps its source file, page and section heading. Tables are split by row, with the header row repeated in every chunk.

**Records.** The index holds three kinds of record:

| `kind` | Text | One per |
|---|---|---|
| `slide` | Title, summary, key points, slide text and notes | Slide |
| `slide_visual` | Descriptions of charts, figures and numbers | Slide that has visuals |
| `doc` | A document chunk, with its section heading | Chunk |

**Embedding.** All records are embedded on the CPU with Qwen3-Embedding-0.6B in float32 (on CPUs without fast bfloat16 support, float32 is several times faster). Documents are embedded as they are. Questions are embedded with an instruction prefix, as the model was trained; the instruction is saved in `live/deck.json` so the live loop uses exactly the same one.

**Slide tagging.** Each document chunk is compared with every `slide` record. It is tagged with its best slide, and with any other slide within `tag_margin` of the best, up to `tag_max` slides, as long as the best similarity is at least `tag_min_sim`. A chunk with no tag is still searchable, but answering from it won't change the slide.

**Storage.** Records go into the LanceDB table `chunks`:

| Column | Type | Meaning |
|---|---|---|
| `id` | int | Record number |
| `kind` | string | `slide`, `slide_visual` or `doc` |
| `slide` | int | Best slide |
| `slides` | list of int | Slide tags (empty if none fits) |
| `slide_score` | float | Similarity of a document chunk to its best slide |
| `source`, `page`, `section` | string, int, string | Where the text came from |
| `text` | string | The text |
| `vector` | 1024 floats | The embedding |

A readable copy of every record, without vectors, is written to `chunks.jsonl`.

**Retrieval.** `index.Retriever` embeds the question, runs a cosine search for the top `k` records, optionally reranks them with a cross-encoder, and returns the top `top_n`. It also returns how similar the question is to each slide's own records (`slide_sims`), which the live Q&A uses to decide whether a slide covers the question at all. A reranker adds seconds per question on a laptop CPU, so the live loop searches without one.

### 4. Scripts (`presenter/scripts.py`)

Qwen3-8B writes the exact words to be spoken for each slide, with thinking on and a larger context, since time doesn't matter offline. Its input is the outline of the whole talk, the slide's description, text and speaker notes, the end of the previous slide's script for a smooth transition, and up to four document passages: first those tagged with the slide, then the nearest by search. The first slide opens the talk and the last one wraps it up. The instructions ask for plain spoken English, no markdown, no invented numbers, and roughly `words_per_slide` words. Scripts are saved as text files for review. A hash of each generated file is kept, so scripts edited by hand are never overwritten unless asked.

### 5. Export (`prepare.py`, `presenter/live_prompt.py`)

Writes the files the live loop reads:

| File | Contents |
|---|---|
| `live/system_prompt.txt` | The live system prompt |
| `live/tools.json` | The four slide tools |
| `live/deck.json` | Slide list, scripts, image paths and index settings |
| `review.md` | Every slide image, description and script on one page, for a human to check |

### Resuming and caching

`manifest.json` records the settings used, a hash of the deck and index statistics. On a rerun, unchanged slides aren't re-rendered or re-described, the index is rebuilt only when slides, documents or index settings change, and existing scripts are kept. Settings saved in the manifest are reused, so later stages and the live loop always use the same models as the index.

## Live Q&A design

### Slide tools

The language model controls the slides through four tools:

| Tool | When the model should call it |
|---|---|
| `go_to_slide(n)` | Any question about the talk's content, even when the answer is on the current or the next slide |
| `next_slide()` | Only when someone explicitly asks to move forward |
| `previous_slide()` | Only when someone explicitly asks to go back |
| `resume_presentation()` | When the audience asks to continue, says thanks or has no more questions |

Early tests showed the model reaching for `previous_slide` or `next_slide` when the answer was on a neighbouring slide, sometimes in the wrong direction. The prompt and the tool descriptions now make `go_to_slide(n)` mandatory for every content question.

### Prompt layout

- The **system prompt** is fixed for the whole talk: it starts with `/no_think` to turn thinking off, then holds the tool rules, the answer rules (two to four short spoken sentences, only facts from the context, never invented numbers) and the numbered list of slides. Because it never changes, LM Studio can reuse its prompt cache between questions.
- Everything that changes goes in the **user turn**: the current slide, the retrieved passages, and the question. Slide records are labelled with their slide number; document passages only with their source and page. Their slide tags are a similarity guess, and showing them pulled the model towards loosely related slides.
- The model calls exactly one tool, gets its result, then answers.

### Deciding whether to change slide

The model picks the slide, but two checks in code decide whether the slide actually changes. Both use the question's similarity to each slide's own records, which come from the Qwen3-VL descriptions:

1. **No slide covers the question.** If no slide is at least `stay_below_sim` (0.40) similar to it, and it isn't a request to move ("next slide", "carry on"), the turn is sent with no tools. The model answers from the document passages and the slide stays. Telling the model to stay put in the prompt didn't work: it always found some slide to move to.
2. **The chosen slide doesn't match.** If the model calls `go_to_slide(n)` and slide `n` is less than `move_min_sim` (0.35) similar to the question, the tool call is refused, the slide stays, and the model answers from the passages.

On a 44-request test deck, this gets slide questions right about 90% of the time, questions only the documents answer about 67% of the time, and requests to move every time. Details are in [benchmarks.md](benchmarks.md).

### Live loop

The live loop is the next part to be built. The design:

```
push-to-talk ─► microphone ─► faster-whisper small.en (GPU)
                                      │ question text
                                      ▼
                        Retriever.search (no reranker)
                                      │ passages
                                      ▼
             Qwen3-8B with the live prompt and tools ─► go_to_slide(n) ─► local web page (websockets)
                                      │
                                      ▼ answer, streamed sentence by sentence
                                   Kokoro ─► speakers
```

- **Push-to-talk.** The presenter, or someone in the room, holds a key or button while a question is asked. This stops the presenter's own speech from the speakers, or room noise, being taken as a question, and makes it clear when a question ends.
- **Speech to text on the GPU.** The recording is transcribed in short chunks while the key is held, so only the last chunk adds to the delay.
- **Slide choice by the language model, checked in code.** Qwen3-8B picks the slide with `go_to_slide(n)`, and the checks above stop it from moving to a slide that doesn't cover the question. A hybrid where search suggests the slide was no more accurate than the model alone, so it was dropped.
- **No reranker live.** A cross-encoder reranker adds seconds per question on a laptop CPU.
- **Slides on a local web page.** The rendered slide images are shown in a browser page served on the laptop. The live loop changes slides by sending messages over websockets, so the page can be shown fullscreen on a projector.
- **Pre-rendered narration.** When there are no questions, the presenter plays the narration audio made during preparation, slide by slide. Only answers are synthesized live, and they are spoken sentence by sentence as they stream, so speech starts after the first sentence.
- The slide changes as soon as the tool call is complete, before the answer is spoken. `resume_presentation()` returns to the narration where it stopped.

## Configuration

Settings are layered: defaults in `presenter/config.py`, then the deck's saved `manifest.json`, then `prep.toml`, then command-line flags. `prep.example.toml` lists them all with comments. The main groups:

| Group | Settings |
|---|---|
| LM Studio | `base_url`, `manage_models`, `vl_model_key`, `llm_model_key`, context lengths |
| Slides | `render_width`, `vl_max_side` |
| Documents | `chunk_words`, `chunk_overlap_words` |
| Retrieval | `embed_model`, `reranker_model`, `cpu_threads`, `tag_min_sim`, `tag_margin`, `tag_max` |
| Live Q&A | `stay_below_sim`, `move_min_sim` |
| Scripts | `presenter_name`, `audience`, `words_per_slide`, `words_title_slide`, `script_thinking`, `script_temperature`, `style_notes` |

## Code map

| Path | Role |
|---|---|
| `prepare.py` | Command line: stages, `status`, `query`, `ask` |
| `presenter/config.py` | Settings and how they are loaded |
| `presenter/lmstudio.py` | Finds, loads and unloads models with `lms`; chat requests; strips thinking text; parses JSON replies |
| `presenter/render.py` | Stage 1 |
| `presenter/describe.py` | Stage 2 |
| `presenter/docs.py` | Stage 3: document readers and chunking |
| `presenter/index.py` | Stage 3: embeddings, slide tagging, LanceDB, `Retriever` |
| `presenter/scripts.py` | Stage 4 |
| `presenter/live_prompt.py` | Live system prompt, tools and user turn |
| `check_env.py`, `setup_env.sh` | Environment setup and checks |
| `test_tool_calling.py`, `bench_whisper.py` | Benchmarks for the live parts (`bench_whisper.py --device cuda` for the GPU) |
| `eval_slides.py` | Measures slide choice on a question set with known answers |

## Extending

- **A new document type:** add its extension to the right set in `presenter/docs.py`. If markitdown reads it, nothing else is needed. Otherwise add a reader that returns blocks of `{text, page, heading}` and register it in `_reader()`.
- **A different language model:** change the name patterns in `ROLES` in `presenter/lmstudio.py`, or set `vl_model_key` and `llm_model_key`. The live model must support tool calling.
- **A different embedding model:** set `embed_model` and rebuild the index. The live loop must use the same model and query instruction as the index.

## Known limitations

- Slide choice is about 90% right. The misses are close calls between related slides, for example the demo app slide and the live demo slide.
- A vague question about the talk, like "Who built this project?", can be too loose a match for any slide, so it's answered without changing slide.
- Some questions only the documents answer are close enough to a slide that the presenter still moves there.
- The reranker improves ranking in some cases but is too slow for live use on a CPU.
- Speaker notes are read only from `.pptx` decks.
