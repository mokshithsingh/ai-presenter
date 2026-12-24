# Local AI presenter

An AI that presents a slide deck out loud and answers the audience's questions, running entirely on one laptop. No cloud APIs: the language and vision models run in [LM Studio](https://lmstudio.ai) on the GPU, speech recognition shares the GPU, and embeddings, search and text-to-speech run on the CPU.

**Two ways to use it.** From a terminal, everything stays on the laptop: `./prepare.sh` makes a talk and `./present.sh` gives it. Or use **Lectern**, the web app in [webapp/](webapp/README.md): upload slides, get them prepared, give the talk from the browser, share a link with viewers, and have it narrated in your own voice. Lectern can run on a server, while the models stay on the laptop.

What it does today:

- Reads a deck (PDF, PPTX or slide images) and describes every slide with **Qwen3-VL-8B**: title, summary, key points, charts and figures.
- Reads the talk's source documents (Word, PDF, Excel, HTML, Markdown, scans, images and more) and builds a **LanceDB** search index with **Qwen3-Embedding-0.6B**, tagging each passage with the slides it belongs to.
- Writes a spoken script for every slide with **Qwen3.5-9B**, for you to review and edit.
- Answers live questions with the same model, in a relaxed spoken style. The model opens each answer with its own sentence, written for that question, while it looks up the answer.
- Picks the slide that fits each question, or stays put when only the documents answer it.
- Records the narration ahead of time with **Pocket TTS**, in a voice cloned from a short recording (or with **Kokoro**'s built-in voices).
- Presents in your browser (`present.py`): slides, narration, push-to-talk questions transcribed by **Whisper** on the GPU, answers streamed to the page as they are spoken, while the rest is still being written. Narration and answers are captioned, and after each answer it asks "Any more questions?".
- Answers test questions without audio (`prepare.py ask`): it picks the slide, stays put when only the documents answer, and replies in short spoken sentences.
- Benchmarks the live pieces: slide choice, the language model's tool calling, Whisper speech-to-text and text-to-speech.

How it's built: see [docs/PROJECT.md](docs/PROJECT.md). Measured speeds: see [docs/benchmarks.md](docs/benchmarks.md).

## Requirements

- Linux (tested on Ubuntu with an Intel i7-13620H and an RTX 4060 Laptop GPU, 8 GB).
- An NVIDIA GPU with 8 GB of VRAM. Only one model is on the GPU at a time.
- Python 3.10–3.12 (Kokoro doesn't support 3.13 or later yet).
- LM Studio with the `lms` command.
- System packages: `espeak-ng` and `portaudio19-dev`. LibreOffice is optional, for PowerPoint decks and old Office files.

## Project layout

```
prepare.sh              prepare a talk in one command (starts and stops LM Studio)
present.sh              present a prepared talk in one command (starts and stops LM Studio)
prepare.py              the preparation pipeline: render, describe, index, scripts, export, narrate
present.py              the live presenter: a local web page with slides, narration and voice Q&A
presenter/              the code: render, describe, docs, index, scripts, live_prompt, qa, speech, lmstudio, config
  web/                  the presenter page (HTML, CSS, JavaScript)
webapp/                 Lectern, the web app: React, Node, Express and Postgres in Docker, with its own README
  presenter/            connects this presenter to the web app (link.py), moves uploads, records voices
prep.example.toml       settings; copy it to prep.toml
requirements.txt        Python packages for the live parts
requirements-prep.txt   extra packages for the preparation pipeline
setup/
  setup_env.sh          creates .venv with CPU-only PyTorch and every package, then runs check_env.py
  check_env.py          checks packages, CPU-only torch, audio, P-cores, VRAM and the LM Studio server
bench/
  tool_calling.py       does the language model call the right slide tool, and how fast
  whisper_speed.py      Whisper models on the GPU or CPU, plus Kokoro speed
  slide_choice.py       how often the right slide is chosen, on questions you write for your deck
docs/
  PROJECT.md            how it's built
  benchmarks.md         measured speeds and accuracy
```

Your own files stay out of git: decks and documents in `sources/`, pipeline output in `prepared/`, uploads made in the web app in `data/`, benchmark output in `results/`, and your `prep.toml`.

## Quick start

Two scripts do everything, after the one-time install below:

```bash
./prepare.sh --deck <slides.pptx|.pdf> --docs <doc1.pdf> <doc2.docx> --out prepared/<talk_name>   # once per talk
./present.sh --out prepared/<talk_name>                                                            # on the day
```

Each one starts LM Studio's server, runs its part, then unloads the models and stops the server when it finishes or when you press Ctrl+C, so the GPU is free afterwards. `prepare.sh` skips steps that are already done. Both pass extra options through to `prepare.py all` and `present.py`; add `-h` to see them. They pin work to CPU cores 0-11 (the performance cores on the test laptop); set `CPU_CORES=""` to turn that off, or e.g. `CPU_CORES=0-7`.

## 1. Install

```bash
bash setup/setup_env.sh                 # or: PYTHON=python3.12 bash setup/setup_env.sh
source .venv/bin/activate
pip install -r requirements-prep.txt -c .torch-constraint.txt
cp prep.example.toml prep.toml          # set presenter_name, audience, words_per_slide
```

`setup/setup_env.sh` checks the Python version, installs `espeak-ng` and `portaudio19-dev` with apt if they're missing, installs **CPU-only torch** and pins it so no other package can pull in a CUDA build, then runs `check_env.py`. Run `python setup/check_env.py` again at any time. It prints OK, WARN or FAIL for each check, and the exact `taskset -c ...` line for your CPU's performance cores.

Optional LibreOffice parts, for these file types:

```bash
sudo apt install libreoffice-impress    # .pptx/.odp/.ppt decks and documents
sudo apt install libreoffice-writer     # .doc, .odt, .rtf documents
sudo apt install libreoffice-calc       # .ods spreadsheets
```

The first run downloads model weights from Hugging Face into `~/.cache/huggingface`: Qwen3-Embedding-0.6B (~1.2 GB), Whisper, Pocket TTS, Kokoro and, if you use it, the reranker.

### The presenter's voice

Pocket TTS clones the voice in `voices/presenter.wav`: a clean 5–20 second WAV recording of one person speaking. Only use a voice with its owner's permission. Its voice-cloning weights are gated on Hugging Face, so once:

1. Accept the terms at https://huggingface.co/kyutai/pocket-tts (free account, approved at once).
2. Create a "Read" token at https://huggingface.co/settings/tokens and run `hf auth login` inside the venv.

To use one of Pocket's built-in voices instead, set `VOICE_SAMPLE` in `presenter/speech.py` to a name such as `"michael"` or `"alba"`, or set the environment variable `PRESENTER_VOICE` for a single run. To go back to Kokoro, set `ENGINE = "kokoro"` there. After any voice change, re-record the narration with `python prepare.py narrate --out prepared/<deck>` (it redoes slides recorded in another voice).

## 2. LM Studio

1. Install LM Studio, open it once, then run `~/.lmstudio/bin/lms bootstrap` and open a new terminal so `lms` is on your PATH.
2. Download the models:
   ```bash
   lms get https://huggingface.co/lmstudio-community/Qwen3.5-9B-GGUF@Q4_K_M   # scripts and live answers, 5.6 GB
   lms get qwen/qwen3-vl-8b --gguf                                            # reads slide images
   lms get qwen/qwen3-8b@q4_k_m --gguf                                        # optional: the earlier main model
   lms ls
   ```
3. In the app's **Developer** tab, turn **off** "Just-in-Time model loading", so a request can't load a second model mid-talk.
4. In each model's settings, turn **Flash Attention on** and set the **K and V cache to Q8_0**. `lms load` uses these saved defaults, and they halve the cache's VRAM.
5. Start the server: `lms server start` (port 1234).

`prepare.py` loads and unloads the models itself with `lms`, one at a time. If it picks the wrong file, put the exact keys from `lms ls` in `prep.toml` as `vl_model_key` and `llm_model_key`. To load models yourself, add `--no-manage-models`.

The main model is **Qwen3.5-9B Q4_K_M** with thinking off, for scripts and live answers. To go back to Qwen3-8B, use the commented lines in `prep.example.toml`: they also bring back the plain answer style and the fixed "Sure." opener.

## 3. Prepare a talk

Put the deck and its source documents anywhere:

```
talks/q3/
  q3_review.pdf        (or .pptx, or a folder of slide_01.png ...)
  sources/             reports, notes, papers, spreadsheets, scans
```

```bash
taskset -c 0-11 python prepare.py all --deck talks/q3/q3_review.pdf --docs talks/q3/sources
```

Use the `taskset` line `check_env.py` printed for your CPU. Output goes to `prepared/q3_review/` (change it with `--out`). Reading the slides takes the longest, about 10 seconds each; a script takes about 4 seconds.

You can stop it at any point and rerun the same command. Unchanged slides aren't redone, the index is rebuilt only when slides, documents or settings change, and existing scripts are kept.

### Source documents

`--docs` takes files, folders, or both. Files of other types in a folder are listed as `[skip]`.

| Type | Read by |
|---|---|
| Word `.docx`, PowerPoint `.pptx`, Excel `.xlsx` `.xls`, `.csv` `.tsv`, `.json` `.jsonl` `.xml` `.yaml`, `.html`, `.epub`, `.ipynb`, Markdown, `.txt` `.rst` | markitdown |
| `.pdf` | pypdfium2, page by page, so answers can cite the page. Pages with no text layer (scans) are read by Qwen3-VL |
| Images `.png` `.jpg` `.webp` `.gif` `.bmp` `.tiff` | Qwen3-VL transcribes the text and describes charts and diagrams |
| Old or OpenDocument files `.doc` `.odt` `.rtf`, `.ppt` `.odp`, `.ods` | LibreOffice converts them first, then markitdown |

Tables are split by row, with the header row repeated in every chunk.

### Review and edit

Open `prepared/q3_review/review.md`, which shows every slide image, description and script on one page.

- **Scripts:** edit `scripts/slide_001.txt` and the rest directly. They're read aloud word for word, so write numbers and abbreviations the way they should sound.
- **Regenerate some:** `python prepare.py scripts --out prepared/q3_review --redo 3,7` (or `--redo all`). Edited files are kept unless you add `--overwrite-edits`.
- **A wrong slide description:** fix it in `slides.json`, then rerun `all`.
- **After any edit:** `python prepare.py export --out prepared/q3_review`, then `python prepare.py narrate --out prepared/q3_review` to re-record the changed scripts.

### Check retrieval and Q&A (no audio)

```bash
python prepare.py query --out prepared/q3_review "What was the churn rate?"              # what the index returns
python prepare.py query --out prepared/q3_review --no-rerank "What was the churn rate?"  # without the reranker
python prepare.py ask --out prepared/q3_review --slide 5 "What was the churn rate?"     # one full live Q&A turn
```

`ask` loads the language model with the live settings, retrieves passages, picks the slide and answers, printing the timings. Other commands: `status`, and `render`, `describe`, `index`, `scripts`, `export` to run one stage. Add `-h` to any command for its options.

### What's in the output folder

```
prepared/q3_review/
  slides/slide_001.png ...   rendered slides (1920 px wide)
  slides.json                everything per slide: text, notes, description, script
  scripts/slide_001.txt ...  spoken scripts, edit these
  index/                     LanceDB database, table "chunks"
  chunks.jsonl               the same records as text, with slide tags and scores
  review.md                  everything on one page
  live/system_prompt.txt     live Q&A system prompt: rules + slide list
  live/tools.json            go_to_slide, next_slide, previous_slide, resume_presentation
  live/deck.json             slide list, scripts, image paths and index settings for the live loop
  audio/slide_001.wav ...    recorded narration, one file per slide
  manifest.json              settings used, deck hash, index stats
```

## 4. Present

```bash
python present.py --out prepared/q3_review
```

It loads Qwen3.5-9B in LM Studio, Whisper, the voice and the search index (about 15 s), then opens http://localhost:8765. Click **Start the talk**; the narration plays slide by slide.

| Key | What it does |
|---|---|
| hold **Space** | ask a question out loud, release when done (or hold the 🎤 button) |
| **P** | play or pause the narration |
| **←** / **→** | previous or next slide |
| **R** | go back to where the talk stopped and carry on |
| **F** | fullscreen |
| **Tab** | show or hide the presenter panel (slide, state, every question with its timings) |

You can also type a question in the box at the bottom. Saying "next slide" or "carry on" works too. The browser asks for the microphone the first time; it is only used while Space is held. The page is served to this laptop only. `--host 0.0.0.0` lets other devices on the network watch it, but browsers only allow the microphone on localhost. Use `--stt-device cpu` to keep Whisper off the GPU.

## 5. Benchmarks

Plug the laptop in and set the performance power profile first (`powerprofilesctl set performance`).

```bash
python bench/tool_calling.py --repeat 3 --json results/tools.json         # slide-tool accuracy and speed
python bench/whisper_speed.py --device cuda --json results/whisper.json        # Whisper on the GPU, next to the language model
taskset -c 0-11 python bench/whisper_speed.py --json results/whisper_cpu.json    # the same on the CPU
python bench/whisper_speed.py --device cuda --record 8                   # with your own voice
python bench/slide_choice.py --out prepared/q3_review --questions my_questions.json   # slide choice
```

`bench/tool_calling.py` asks the language model 10 audience questions about a made-up 10-slide deck and checks each tool call. `bench/whisper_speed.py` times each Whisper model on 2 s and 3 s chunks and measures the word error rate. `bench/slide_choice.py` takes questions with the slide that should answer each one (the format is in the script's help) and reports how often each method gets it right. Results from the test laptop are in [docs/benchmarks.md](docs/benchmarks.md).

## Tuning

- **Document chunks with no slide tag** (`status` shows how many): lower `tag_min_sim` in `prep.toml`, for example to 0.35, then rerun `index`.
- **Reranker too slow:** it adds seconds per question on a laptop CPU. Use `--no-rerank`, or `reranker_model = "BAAI/bge-reranker-base"`.
- **Questions answered only by the documents still change the slide** (or a vague question about the talk doesn't): `stay_below_sim` (0.40) is how close a question must be to some slide for the presenter to change slide. `move_min_sim` (0.35) is how close the question must be to the slide the model picks before it actually moves there. `prepare.py ask` prints both similarities for each question.
- **How answers sound:** `answer_style = "human"` (default) or `"plain"`. `live_flow = "tools"` brings back the earlier question flow with fixed openers.
- **Scripts too long or short:** `words_per_slide` (150 words is about a minute).
- **Fine slide text misread:** raise `vl_max_side` to 1600.

## Troubleshooting

- **`lms: command not found`:** run `~/.lmstudio/bin/lms bootstrap` and open a new terminal.
- **Scripts can't reach `localhost:1234` but curl can:** a proxy variable is set. Run with `NO_PROXY=localhost,127.0.0.1`.
- **`check_env` says torch is a CUDA build:** `pip install --force-reinstall torch --index-url https://download.pytorch.org/whl/cpu`.
- **Pocket TTS: "We could not download the weights for the model with voice cloning":** accept the terms on its Hugging Face page and run `hf auth login` (see "The presenter's voice").
- **Kokoro import error about spaCy `en_core_web_sm`:** `python -m spacy download en_core_web_sm`.
- **`Could not find a downloaded Qwen3-VL-8B`:** put the exact key from `lms ls` in `prep.toml` as `vl_model_key`.
- **`qwen3.5-9b is not loaded`** with `--no-manage-models`: run the `lms load` line it prints.
- **PPTX conversion fails:** install `libreoffice-impress`, or export the deck to PDF. Speaker notes are read only from `.pptx`.
- **Empty script for a slide:** with `script_thinking = true`, thinking can use up the token budget, and Qwen3.5-9B often does. Leave it `false`, or rerun with `python prepare.py scripts --out ... --redo <n> --no-think`.
