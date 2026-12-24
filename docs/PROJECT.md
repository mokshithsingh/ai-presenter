# Architecture

This document explains how the local AI presenter is built: the parts, how data moves between them, and the design choices behind them. For installation and usage, see the [README](../README.md). For measured speeds, see [benchmarks.md](benchmarks.md).

## Goal

Give a slide talk and answer the audience's questions, out loud, with every model on one laptop and no cloud AI services. The work is split in two:

- **Preparation**, before the talk, where speed doesn't matter. Large models read the slides and source documents and write everything the live presenter will need.
- **The live loop**, during the talk, where every step counts toward the delay between a question and the spoken answer.

Anything that can be done ahead of time is done in preparation, so the live loop only has to listen, search, choose a slide and answer.

## Models and where they run

| Job | Model | Device | Used in |
|---|---|---|---|
| Read slide images, scans and pictures | Qwen3-VL-8B-Instruct | GPU, via LM Studio | Preparation |
| Write slide scripts | Qwen3.5-9B (Q4_K_M), thinking off | GPU, via LM Studio | Preparation |
| Answer questions and pick slides | Qwen3.5-9B (Q4_K_M), thinking off | GPU, via LM Studio | Live |
| Embeddings | Qwen3-Embedding-0.6B (sentence-transformers, float32) | CPU | Both |
| Reranking (optional) | bge-reranker-v2-m3 or bge-reranker-base | CPU | Testing only, off live |
| Speech to text | faster-whisper `small.en`, int8_float16 | GPU, alongside Qwen3.5-9B | Live |
| Text to speech | Pocket TTS, in a voice cloned from a short recording (Kokoro-82M is the alternative) | CPU | Preparation (slide narration) and live (answers) |
| Vector store | LanceDB | Disk | Both |

Two rules shape this split:

1. **One LM Studio model on the GPU at a time.** An 8 GB GPU holds one 8B or 9B model at 4-bit with its cache. The pipeline unloads one model before loading the next, using LM Studio's `lms` command.
2. **Everything else on the CPU, with one exception.** PyTorch is installed CPU-only and pinned, so no package can pull in a CUDA build and take GPU memory from the language model. The exception is Whisper: faster-whisper runs on CTranslate2, not PyTorch, and `small.en` in int8_float16 needs only about 0.4 GB of VRAM. On the GPU it transcribes a chunk in about 0.07 s, roughly ten times faster than on the CPU, without slowing the language model down (measured with Qwen3-8B).

The language models are reached through LM Studio's OpenAI-compatible server (`presenter/lmstudio.py`). The live flow sends raw text prompts in Qwen's chat format to its completions endpoint; everything else uses the chat endpoint.

## Preparation pipeline

`prepare.py` runs six stages. Each stage reads what the previous ones saved in the output folder, so any stage can be rerun on its own.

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
4 scripts ─────────► one spoken script per slide (Qwen3.5-9B, thinking off),
   │                   using the slide and its tagged document passages
   ▼
5 export ──────────► live system prompt, tool definitions, deck.json, review.md
   │
   ▼
6 narrate ─────────► one audio file per slide, with sentence timings for captions
```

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

Qwen3.5-9B writes the exact words to be spoken for each slide, about 4 seconds per slide. Thinking is off (`script_thinking`): with it on, the model thought for so long that a 10-minute test run produced no script at all. Its input is the outline of the whole talk, the slide's description, text and speaker notes, the end of the previous slide's script for a smooth transition, and up to four document passages: first those tagged with the slide, then the nearest by search. The first slide opens the talk and the last one wraps it up. The instructions ask for plain spoken English, no markdown, no invented numbers, and roughly `words_per_slide` words. Scripts are saved as text files for review. A hash of each generated file is kept, so scripts edited by hand are never overwritten unless asked.

### 5. Export (`prepare.py`, `presenter/live_prompt.py`)

Writes the files the live loop reads:

| File | Contents |
|---|---|
| `live/system_prompt.txt` | System prompt for the earlier "tools" flow |
| `live/tools.json` | The four slide tools for that flow |
| `live/deck.json` | Slide list, scripts, image paths and index settings |
| `review.md` | Every slide image, description and script on one page, for a human to check |

### 6. Narrate (`prepare.py narrate`)

Records each script with the presenter's voice, so only answers are synthesized live. It also saves when each sentence starts, which the page uses for captions. Slides are re-recorded when their script or the voice changes.

### Resuming and caching

`manifest.json` records the settings used, a hash of the deck and index statistics. On a rerun, unchanged slides aren't re-rendered or re-described, the index is rebuilt only when slides, documents or index settings change, and existing scripts are kept. Settings saved in the manifest are reused, so later stages and the live loop always use the same embedding model as the index. The language model isn't one of them: it always comes from `prep.toml` or the defaults.

## Live Q&A design

### One question, step by step

```
push-to-talk ─► browser microphone ─► faster-whisper small.en (GPU)
                                          │ question text
                     ┌────────────────────┴───────────────────┐
                     ▼                                        ▼
     Qwen3.5-9B: slide number,                    Retriever.search (CPU, no reranker)
     then its own opening sentence ─► spoken                  │ passages
                     └────────────────────┬───────────────────┘
                                          ▼
                       checks in code ─► slide changes on the page
                                          ▼
                       Qwen3.5-9B: answer, sentence by sentence
                                          ▼
                       Pocket TTS (CPU) ─► browser, streamed
```

This is the "fast" flow (`live_flow = "fast"`, `QA._ask_fast` in `presenter/qa.py`). All three model steps continue **one growing prompt**, so the model never reads the same text twice:

1. **Fixed part:** answer rules, speaking style, and the slide list with key points. It is loaded into LM Studio's prompt cache at startup and again after each answer, while nobody is waiting.
2. **Question**, then the **slide number** (temperature 0).
3. **Opening sentence** (temperature 0.6), spoken straight away. Code supplies its first words, in rotation ("Let me", "So, let's", ...), and the model writes the rest for that question.
4. **Passages** from the search, which ran alongside steps 2 and 3.
5. **Answer**, spoken from its first whole sentence.

**Why raw prompts.** Qwen 3.5 can only rewind its cache to certain saved points, so any change to earlier text makes it read about 500 tokens again. The chat endpoint rewrites earlier turns; a raw prompt that only grows doesn't have that problem.

**Guarding the opening sentence.** It is spoken before the model has seen the passages, so it must not state facts. `ok_opener` rejects openings with numbers, negations, yes or no, filler such as "Sure" or "Great question", or claims about what the talk covers. If one is rejected, the answer simply comes first.

**Answer style.** `answer_style = "human"` adds a short speaking-style note with example pairs next to the question. If the passages don't cover a question, the answer is only "That isn't covered in this talk."

### Deciding whether to change slide

Requests such as "next slide", "go back" or "carry on" are recognised in code. For other questions the model picks the slide, and two checks decide whether it actually changes. Both use the question's similarity to each slide's own records:

1. **No slide covers the question.** If no slide is at least `stay_below_sim` (0.40) similar to it, the slide stays and the model answers from the document passages.
2. **The chosen slide doesn't match.** If the picked slide is less than `move_min_sim` (0.35) similar to the question, the slide stays.

Accuracy is in [benchmarks.md](benchmarks.md).

### The earlier "tools" flow

`live_flow = "tools"` keeps the first version, used with Qwen3-8B: a chat prompt where the model calls one of four tools (`go_to_slide`, `next_slide`, `previous_slide`, `resume_presentation`), gets the result, then answers. A fixed "Sure.", "Okay." or "Right." covers the wait.

### Other choices

- **Push-to-talk.** Holding a key or button stops the presenter's own speech, or room noise, being taken as a question, and makes it clear when a question ends.
- **Slides on a local web page.** `present.py` serves the page on the laptop and controls it over a websocket.
- **Pre-recorded narration.** Only answers are synthesized live. After a question, the talk resumes from where it stopped.
- **No reranker live.** It adds seconds per question on a laptop CPU.
- **One question at a time.** No queue, and each question is answered on its own: the model doesn't see earlier ones.

## The web app: Lectern

`webapp/` puts accounts, uploads and live talks around the same two programs. It can run on the laptop, or on a server without a GPU. The models, the voice and the search always stay on the laptop.

```
browsers ──https──► web app (Express) ──► Postgres: accounts, talks, voices
(controller,             ▲    └────────► data/users/: uploads, slide pictures, narration
 viewers)                │ websocket, opened by the laptop
                         ▼
              webapp/presenter/link.py ──► prepare.sh, present.sh, voice.py ──► LM Studio
```

- **The laptop dials out.** `link.py` connects to the web app and shows a key, so no port is opened on the laptop and LM Studio is never public. It connects again by itself after a break.
- **One job on the GPU at a time.** A talk goes first. A running preparation stops for it, keeps what is done, and carries on afterwards.
- **A talk** runs `present.sh` for that deck. The browser plays slides and narration from the web app, and only questions and answers travel to the laptop and back.
- **An upload** goes to the server in pieces under 1 MB, then to the laptop, where `prepare.sh` runs. The pictures, narration and texts go back to the server. The search index and scripts stay in `data/decks/` on the laptop.
- **Viewers** open a link that belongs to one talk. They can ask one at a time, the controller can always cut in, and a talk can be limited to viewers who sign in.
- **A person's own voice** is a short reading. `voice.py` checks with Whisper that the text was read, and speaks the scripts with it on the CPU. Each voice belongs to one account. The narration that a deck was prepared with is kept.

Setup, the server and daily use are in [webapp/README.md](../webapp/README.md).

## Decisions and plans

As of 24 December 2026, version 3. **Built** means it runs today; **planned** means decided but not built.

| Topic | Decision | State |
|---|---|---|
| Language model | Qwen3.5-9B Q4_K_M replaces Qwen3-8B for scripts and live answers. The 8B stays available in the settings | Built |
| Answer style | Relaxed, spoken answers, with an opening sentence the model writes itself instead of a fixed "Sure." | Built |
| Voice | Pocket TTS with a cloned voice, instead of Kokoro | Built |
| Product name | **Lectern** | Built: the web app. The local page of `present.py` still says AI Presenter |
| Design | "Daylight" for the app and landing page, "Velvet" for the viewer page and the operator window | Built |
| Login | Google sign-in, plus one-time codes sent by email. No passwords, and only invited people get an account | Built |
| Email sending | Gmail over SMTP for now. A paid sending service and an own domain only at launch | Built with Gmail |
| Commercial use | No plans yet | |
| Hosting | No rented GPU. LM Studio and Whisper stay on the laptop; everything else runs on a server. The laptop opens the connection outwards, so LM Studio is never public. Expected cost: about 0.07 s per answer, estimated from a 24 ms ping | Built |
| Deployment | Docker Compose behind the server's nginx. The project owner runs the deploy commands on the server | Built |

**Not built yet:** trying a question on a deck's page without starting a talk.

**An idea, not decided:** remembering the previous question, so follow-ups like "and how long does that take?" work.

## Configuration

Settings are layered: defaults in `presenter/config.py`, then the deck's saved `manifest.json`, then `prep.toml`, then command-line flags. `prep.example.toml` lists them all with comments. The main groups:

| Group | Settings |
|---|---|
| LM Studio | `base_url`, `manage_models`, `vl_model_key`, `llm_model_key`, context lengths |
| Slides | `render_width`, `vl_max_side` |
| Documents | `chunk_words`, `chunk_overlap_words` |
| Retrieval | `embed_model`, `reranker_model`, `cpu_threads`, `tag_min_sim`, `tag_margin`, `tag_max` |
| Live Q&A | `live_flow`, `answer_style`, `reasoning_effort`, `stay_below_sim`, `move_min_sim` |
| Scripts | `presenter_name`, `audience`, `words_per_slide`, `words_title_slide`, `script_thinking`, `script_temperature`, `style_notes` |

## Code map

| Path | Role |
|---|---|
| `prepare.py` | Command line: stages, `status`, `query`, `ask` |
| `present.py`, `presenter/web/` | The live presenter: web server, question handling and the page |
| `presenter/qa.py` | One live question: slide, opening sentence, search, answer |
| `presenter/speech.py` | Whisper, Pocket TTS and Kokoro |
| `presenter/config.py` | Settings and how they are loaded |
| `presenter/lmstudio.py` | Finds, loads and unloads models with `lms`; chat requests; strips thinking text; parses JSON replies |
| `presenter/render.py` | Stage 1 |
| `presenter/describe.py` | Stage 2 |
| `presenter/docs.py` | Stage 3: document readers and chunking |
| `presenter/index.py` | Stage 3: embeddings, slide tagging, LanceDB, `Retriever` |
| `presenter/scripts.py` | Stage 4 |
| `presenter/live_prompt.py` | Live prompts for both flows, answer style and navigation phrases |
| `webapp/server/`, `webapp/client/` | The web app: Express with its database tables and tests, and the React pages |
| `webapp/presenter/` | `link.py` connects the laptop, `transfer.py` moves uploads, `voice.py` speaks in a recorded voice |
| `webapp/deploy/` | Scripts and nginx sites for a server |
| `setup/` | `setup_env.sh` and `check_env.py`: environment setup and checks |
| `bench/` | Benchmarks: `tool_calling.py` (slide tools), `whisper_speed.py` (`--device cuda` for the GPU), `slide_choice.py` (slide choice on a question set with known answers) |

## Extending

- **A new document type:** add its extension to the right set in `presenter/docs.py`. If markitdown reads it, nothing else is needed. Otherwise add a reader that returns blocks of `{text, page, heading}` and register it in `_reader()`.
- **A different language model:** set `llm_model_key` (or `vl_model_key`). The fast flow needs a model that uses Qwen's chat format; for others, set `live_flow = "tools"`, which needs tool calling.
- **A different embedding model:** set `embed_model` and rebuild the index. The live loop must use the same model and query instruction as the index.

## Known limitations

- Slide choice is about 90% right (168 of 186 test requests). The misses are close calls between related slides, for example the demo app slide and the live demo slide.
- A vague question about the talk, like "Who built this project?", can be too loose a match for any slide, so it's answered without changing slide.
- Some questions only the documents answer are close enough to a slide that the presenter still moves there.
- About one opening sentence in 25 points the wrong way, for example "where we are heading next" for a feature that exists. Another one in 25 is rejected, and the answer then starts after 1.5 to 1.8 s of silence.
- Answers can still contain mistakes: on the 24 test questions, asked twice, one reader found 2 to 5 wrong or made-up claims in 48 answers from the 9B, before the current flow. The current flow's answers were read through but not scored the same way.
- The reranker improves ranking in some cases but is too slow for live use on a CPU.
- Speaker notes are read only from `.pptx` decks.
