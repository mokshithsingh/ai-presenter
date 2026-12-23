# Benchmarks

Measured in December 2026 on one laptop, plugged in, with the `performance` power profile:

- **CPU:** Intel i7-13620H (6 performance cores, 4 efficiency cores). Speech, embeddings and search are pinned to the performance cores with `taskset`.
- **GPU:** RTX 4060 Laptop, 8 GB, held at 80 W by the laptop's firmware.
- **Software:** LM Studio with Qwen3.5-9B Q4_K_M (current main model), Qwen3-8B Q4_K_M (until December 23) and Qwen3-VL-8B, Python 3.12, CPU-only PyTorch, faster-whisper 1.2.1, Kokoro 0.9.4, Pocket TTS, Qwen3-Embedding-0.6B.

Running on battery made the language model 35–45% slower and Whisper about 10% slower, so plug in before a talk.

## Current setup: Qwen3.5-9B with its own opening sentence (December 23)

24 spoken questions, each asked twice, through the real `present.py` question code with everything loaded. Timed from the end of the question. Medians, with the 90th percentile in brackets.

| | Qwen3-8B, plain (old default) | Qwen3.5-9B, human style, old flow | **Qwen3.5-9B, human style, fast flow (current)** |
|---|---|---|---|
| First sound | 0.08 s (0.09), a fixed "Sure." | 0.08 s (0.09), a fixed "Sure." | 0.65 s (0.72), its own sentence |
| Slide decided | 1.36 s (1.85) | 1.45 s (1.65) | 1.29 s (1.41) |
| **Real answer starts** | 2.12 s (2.73) | 2.21 s (2.58) | **1.54 s (1.75)** |
| Silence between opening and answer | 0.31 s (0.85) | 0.66 s (1.04) | **0 s (0)** |
| Words per answer | 32 | 27.5 | 23.5 |
| Peak GPU memory, of 8,188 MiB | 5,824 | 5,830 | 5,862 |

- In 2 of the 48 questions the opening was rejected by the check in code, and the answer came first after 1.5 to 1.8 s.
- 2 of the 48 openings pointed the wrong way, for example "where we are heading next" for a feature that exists.
- The fixed part of the prompt is loaded at startup, so the first question is as quick as the rest: its opening came after 0.69 and 0.72 s in two fresh starts, against 1.1 and 1.3 s before that was added. The answer took 1.5 s in one start and 2.8 s in the other.

### Slide choice

| | 44 requests (3 runs) | 18 held-out (3 runs) |
|---|---|---|
| Qwen3-8B | 123/132 | 45/54 |
| Qwen3.5-9B, old flow | 120/132 | 47/54 |
| **Qwen3.5-9B, fast flow** | **126/132** (deck 87/93, documentation-only 27/27, navigation 12/12) | **42/54** (deck 30/36, documentation-only 6/12, navigation 6/6) |

In total 168, 167 and 168 of 186: the three are level.

### Model and answer style, before the fast flow

The same 24 questions, twice each. Wrong or made-up claims were counted by one reader who knew which model wrote each answer, so treat them as a rough guide.

| | 8B plain | 8B human | 9B plain | 9B human |
|---|---|---|---|---|
| Real answer starts, median (p90) | 2.11 s (2.60) | 2.02 s (2.42) | 2.14 s (2.51) | 2.23 s (2.53) |
| Words per answer | 32 | 22 | 39.5 | 27 |
| Wrong or made-up claims in 48 answers | 10 | 6 | 2 | 5 |
| Peak GPU memory | 5,824 MiB | 5,824 MiB | 5,862 MiB | 5,860 MiB |

### Prompt cache

In the old flow the cache was only partly used: about 2,200 of 3,400 tokens were reused between questions, but the 9B read about 500 more than needed at each step, and questions that stayed on the same slide read up to 3,000 again. Time to the first token of a new question, with the fast flow's prompt:

| | Time |
|---|---|
| Nothing cached | 1.16 s |
| Cached by the previous question | 0.30 s |
| **Fixed part loaded in advance (current)** | **0.095 s** |

Larger read batches (1,024 and 2,048 tokens instead of 512) were no faster and used up to 312 MiB more GPU memory, so they were dropped.

### Other checks with Qwen3.5-9B

- **Tool calling** (`bench/tool_calling.py --repeat 2`): 19 of 20 right, tool call complete in 0.68 s (median).
- **Slide scripts:** 14 scripts in about 1 minute with thinking off, 3 to 5 s each. With thinking on, no script was finished after 10 minutes.

The sections below were measured earlier, with Qwen3-8B.

## Reply delay, end to end (estimate, replaced by the measurements above)

From the moment the person stops talking to the presenter's first spoken word, adding up the measured stages below:

| Stage | Time |
|---|---|
| Whisper small.en on the GPU, last 3 s chunk | 0.07 s (0.72 s on the CPU) |
| Embed the question | 0.07–0.14 s |
| Search the index, no reranker | ~0.03 s |
| Qwen3-8B changes the slide (tool call complete) | 0.56 s |
| Qwen3-8B first answer token | 0.15 s |
| Kokoro speaks the first sentence (not yet measured end to end) | ~0.55 s |
| **Total** | **about 1.45 s** (2.1 s with Whisper on the CPU) |

This assumes the answer is spoken sentence by sentence while it's generated. With Whisper on the GPU, the slide change and the first spoken sentence are now the largest pieces.

## Reply delay, measured end to end (December 19)

20 spoken questions (Kokoro am_michael voice, 64 s of audio in all), each run through the whole Q&A path with everything loaded at once: Whisper small.en on the GPU, search, Qwen3-8B at 8K context, and both voices. Timed from the end of the question audio. Medians, with the 90th percentile in brackets.

| Stage | Time |
|---|---|
| Whisper, whole question | 0.08 s (0.09) |
| Whisper + search + slide change + first full answer sentence (11–17 words) | 2.34 s (2.75) |
| Kokoro, first sentence (made whole, not streamed) | 0.86 s (1.29) |
| Pocket TTS, cloned voice, first sentence to first sound (streamed) | **0.08 s** (0.09) |
| **First sound with Kokoro** | **3.2 s** |
| **First sound with Pocket TTS** | **2.4 s** |

- Pocket TTS (Kyutai, 100M parameters, CC-BY-4.0 weights) runs on the CPU on one thread and uses about 1 GB of RAM and no GPU memory. It speaks about 5 times faster than real time, and the 8B's answers were no slower while it ran.
- Peak memory during the run: GPU 5.8 of 8 GB, system RAM 8.9 of 15 GB.
- Whisper heard 16 of 20 questions word for word. The other 4 were harmless: "it's" for "it", "their" for "there", "fault line", and "issue's endpoint".
- The earlier estimate of about 1.45 s assumed speech starts at the first answer token. In practice the presenter waits for the first whole sentence, so that step is the largest part of the delay.

### Opener and shorter first piece (December 19)

The presenter now plays a short opener ("Sure.", "Okay." or "Right.", made at startup) as soon as the question is heard, except for requests like "next slide". The first piece of the answer is also cut sooner: at a comma after 4 words, or before a joining word such as "and" or "with" after 6 words. Same 20 questions, through the real presenter code:

| | Before | After |
|---|---|---|
| First sound (the opener) | 2.4 s (Pocket) / 3.2 s (Kokoro) | **0.09 s** |
| Words in the first answer piece | 11.5 | 7.5 |
| First answer words, Pocket TTS | 2.4 s | 2.5 s |
| First answer words, Kokoro | 3.2 s | 3.2 s |

The shorter first piece didn't help, because writing it isn't the slow part. Breakdown of the 2.2 s before the first answer piece is ready (medians): search 0.10 s, slide tool call 1.21 s (the model reads a prompt of about 3,050 tokens and writes about 25), second call to its first word 0.66 s, the first piece itself about 0.25 s. Reading the long prompt, twice, is the bottleneck.

### Reusing what the model already read (December 19)

LM Studio keeps what the model read for the last request (one slot, `--parallel 1`) and skips any part of the next prompt that starts the same way. Reuse already worked between questions: the instructions and tool list (about 2,050 tokens) were read once, and each question only cost its own ~1,000 tokens (about 0.55 s, against 1.45 s for all 3,050 read from scratch). But the answer call asked for `tool_choice: "none"`, which makes LM Studio leave the tool list out of the prompt. Its prompt then no longer matched the slide call's, so the model read about 1,000 tokens again. The answer call now uses `"auto"` (the prompt stays identical); if it calls a tool instead of answering, the empty-answer retry asks again with tools off. In 20 questions that never happened, and every question went to the same slide as before.

| Same 20 spoken questions | Before | After |
|---|---|---|
| Answer call, time to first word | 0.66 s | **0.19 s** |
| First answer piece ready | 2.39 s | **1.67 s** |
| First answer words, Pocket TTS | 2.46 s | **1.73 s** |
| First answer words, Kokoro | 3.17 s | 2.45 s |

### Pocket TTS built into the presenter (December 19)

The presenter now speaks with Pocket TTS and streams each answer to the page in 80 ms pieces (16-bit, 24 kHz, over the websocket), played back to back with the Web Audio API. Same 20 spoken questions, through the real `present.py` question code with everything loaded (Qwen3-8B at 8K, Whisper on the GPU), timed from the end of the question:

| | Median |
|---|---|
| Opener audio sent | 0.08 s |
| First audio of the real answer | **1.75 s** |
| Whole answer written and spoken audio sent | 4.6 s |
| Speech per answer, including "Any more questions?" | 21.4 s |

"Any more questions?" followed all 20 answers. Peak memory: GPU 5.8 of 8 GB, system RAM 8.7 of 15 GB. The narration (11.7 minutes, 14 slides) was re-recorded in the cloned voice in about 1.7 minutes.

### Voice cloning models compared (same reference voice, next to Qwen3-8B)

| Model | Licence | GPU memory | First sound | Fits with Qwen3-8B 8K + Whisper on the GPU |
|---|---|---|---|---|
| **Pocket TTS** | CC-BY-4.0 | 0 (CPU) | **0.08 s** | **yes** |
| F5-TTS, 16 steps | CC-BY-NC (weights) | ~2 GB | 1.1 s | only at 4K context |
| CosyVoice 2, half precision | Apache 2.0 | 2.7 GB peak | 0.8 s | only at 4K with Whisper on the CPU |
| Chatterbox Turbo | MIT | 3.1 GB | 1.1 s | no |
| Chatterbox | MIT | 3.5 GB | 2.2 s | no |

## Qwen3-8B: slide tool calling

`bench/tool_calling.py --repeat 3`: a made-up 10-slide deck with slide 5 showing, 10 audience questions, 4 tools. Full GPU offload, 8K context, thinking off.

| Metric | Median | p90 |
|---|---|---|
| Time to first token | 0.31 s | 0.32 s |
| Tool call complete (when the slide can change) | 0.51 s | 0.56 s |
| Question to full answer, 18 runs | 1.30 s | 1.69 s |

- **Accuracy on the made-up deck:** 24 of 30 calls right (80%) with the first prompt. The misses were questions about a slide next to the current one, where the model called `previous_slide` instead of `go_to_slide`. The live prompt now requires `go_to_slide` for every content question; see the next section for how it does on a real deck.
- Answers ran at about 54 tokens per second, close to the GPU's memory-bandwidth limit, so more GPU power wouldn't make them faster.
- VRAM with Qwen3-8B loaded: 5.9 GB of 8.

## Picking the slide for a question

`bench/slide_choice.py` on a real 14-slide deck with its 14-page documentation: 44 audience requests, each made while a different slide was showing. 31 are about slide content, 9 are answered only in the documentation, and 4 ask to move on or go back. Each LLM mode ran every question 3 times (2 for hybrid).

| Method | Deck questions | Documentation-only | Median time |
|---|---|---|---|
| Search only (top hit's slide) | 21/31 (68%) | 0/9 | 0.09 s |
| Search only, with reranker | 25/31 (81%) | 0/9 | 9.4 s |
| **Qwen3-8B with the live prompt** | **87/93 (94%)** | 3/27 (11%) | 0.61 s |
| Hybrid: search suggests a slide, Qwen3-8B confirms | 57/62 (92%) | 2/18 (11%) | 0.66 s |
| Live prompt + "no close slide" note from search | 90/93 (97%) | 3/27 (11%) | 0.61 s |
| Stay on the slide when no slide is a close match | 84/93 (90%) | 15/27 (56%) | 0.61 s |
| **Live design: the above, and only move to a slide that matches the question** | **84/93 (90%)** | **18/27 (67%)** | 0.61 s |

All methods followed all 12 navigation requests ("next slide, please", "carry on"). Search alone can't: it followed 1 of 4.

- The live prompt fixed the neighbouring-slide mistakes: 94% on a real deck, up from 80% on the made-up one.
- The hybrid wasn't more accurate than Qwen3-8B alone, so the slide is picked by Qwen3-8B.
- **Questions answered only in the documentation:** Qwen3-8B on its own always moves to some slide (for example the title slide for "How are user passwords stored?"), even when told to stay put. The live design decides in code instead: if no slide is a close search match (similarity under `stay_below_sim`, 0.40) and the request isn't to move on, the slide stays and Qwen3-8B answers from the documents without tools. That happens for 5 of the 9 documentation-only questions, and all 5 got correct answers. These answers also skip the tool call.
- **Checking the target slide:** when Qwen3-8B does pick a slide, the move only happens if that slide's own records (its Qwen3-VL summary, key points and text) are at least `move_min_sim` (0.35) similar to the question. Otherwise the tool call is refused, the slide stays, and Qwen3-8B answers from the passages. For example, "How are project API keys stored on the server?" used to jump to the title slide (similarity 0.24) and now stays. This cost no slide questions: every correct move in the test was to a slide at least 0.36 similar to the question.
- The cost of both rules: "Who built this project?" is a loose match for the title slide (0.29), so it's answered correctly but without showing slide 1. 3 documentation-only questions still move to a plausible but wrong slide (similarity 0.36–0.58), for example to the fingerprint mechanics slide for "Can a developer set their own fingerprint?".

### Prompt variants

Tried on the 44 requests (3 runs each), then confirmed on 18 new held-out questions written afterwards. All with both stay rules.

| Prompt | 44 requests | 18 held-out |
|---|---|---|
| Live prompt as before | 112/132 (85%) | 42/54 (78%) |
| Slide list with each slide's key points, not a one-line summary | 115/132 (87%) | 45/54 (83%) |
| **Document passages without their guessed slide tags (adopted)** | **114/132 (86%)** | **45/54 (83%)** |
| An `answer_here` tool to stay on the slide | 108/132 (82%) | not run |
| Key points + `answer_here` + no tags | 114/132 (86%) | not run |

The gains are small, about one question in each set, so prompt wording isn't where the remaining errors come from. Dropping the slide tags was adopted because it's simpler and adds no prompt tokens; the richer slide list did as well but adds about 550 tokens per question. The extra "stay" tool made things worse: Qwen3-8B used it for questions a slide did answer.

### Rebuilt from the PowerPoint file (December 19)

After the talk was re-prepared from the .pptx instead of a PDF export, the live design scored 110/132 on the 44 requests. Two changes, both kept:

| Change | 44 requests (3 runs) | 18 held-out (3 runs) |
|---|---|---|
| Fresh build from the .pptx | 110/132 (83%) | 45/54 (83%) |
| + each slide's spoken script is also a search record | 114/132 (86%) | 45/54 (83%) |
| **+ the prompt's slide list shows each slide's key points** | **120/132 (91%)** | **45/54 (83%)** |

Slide questions went from 83% to 97% on the 44 requests. Documentation-only questions dropped from 78% to 67%: with a richer slide list, Qwen3-8B more often moves to the slide whose topic is closest (for example the dashboard slide for "What port does the web dashboard run on?"). The slide list costs about 550 extra prompt tokens; the median time went from 0.61 s to 0.64 s.

### Search quality, with and without the reranker

| | Right slide's text is the top hit | In the top 5 passages | Time |
|---|---|---|---|
| Vector search | 21/31 | 29/31 | 0.09 s |
| With bge-reranker-v2-m3 | 28/31 | 30/31 | 9.4 s |

The reranker puts the best passage first far more often, but Qwen3-8B reads all 5 passages, and they already contain the right one 29 times out of 31. The live loop runs without the reranker.

## Speech to text: Whisper on the GPU

`bench/whisper_speed.py --device cuda`, int8_float16, with Qwen3-8B loaded in LM Studio at the same time:

| Model | 2 s chunk | 3 s chunk | VRAM | Word error rate |
|---|---|---|---|---|
| **small.en** | **0.07 s** | **0.07 s** | 0.4 GB | 0% |
| distil-large-v3 | 0.20 s | 0.20 s | 0.9 GB | 0% |
| large-v3-turbo | 0.21 s | 0.21 s | 1.0 GB | 0% |

- With small.en loaded too, the GPU holds 5.7 of 8 GB.
- Qwen3-8B's tool call took 0.577 s alone and 0.573 s with Whisper transcribing on the same GPU between calls, so sharing the GPU costs nothing measurable.
- Whisper therefore runs on the GPU: 10 times faster than on the CPU. The larger models stay an option if real voices need more accuracy.

## Speech to text: Whisper on the CPU (for comparison)

`bench/whisper_speed.py`, int8, 6 threads, beam size 1, 3 synthetic questions spoken by Kokoro (15 s of audio).

| Model | Load | 2 s chunk | 3 s chunk | Word error rate |
|---|---|---|---|---|
| **small.en** | 0.85 s | **0.70 s** | **0.72 s** | 0% |
| distil-large-v3 | 1.49 s | 2.98 s | 2.98 s | 0% |

small.en is the choice: distil-large-v3 is about 4 times slower and was no more accurate here. A 2 s chunk costs almost as much as a 3 s one, because Whisper always processes a 30-second window, so shorter chunks don't help much. Synthetic speech is easier than a real voice; a test with real voices is still to do.

## Text to speech: Kokoro

| Metric | Result |
|---|---|
| Real-time factor (time to synthesize ÷ audio length) | 0.27–0.30 |
| Load, cached | 1.2–1.5 s |

## Preparation pipeline

A 14-slide deck with one 14-page source document:

| Stage | Result | Time |
|---|---|---|
| Render | 14 slide images | 1.5 s |
| Describe (Qwen3-VL-8B, GPU) | 8–10 s per slide; VRAM peak 7.55 GB of 8 | ~2.5 min |
| Index (CPU) | 51 records, 25 of 26 document chunks matched to a slide | 37.8 s |
| Scripts (Qwen3.5-9B, thinking off, 16K context) | 3–5 s per slide | ~1 min |
| Scripts before December 23 (Qwen3-8B, thinking on) | 11–18 s per slide, ~9.5 minutes of talk | 3.8 min |

Reading source documents: a text PDF, Word, Excel, CSV and HTML file each take well under a second. A scanned page or image read by Qwen3-VL takes about 4 s for a sparse page and 13 s for a dense one.

### Embedding: number format

Qwen3-Embedding-0.6B first loaded in bfloat16, which this CPU has no fast path for. Loading it as float32 fixed that:

| Setup | 16 records | One question |
|---|---|---|
| **float32, 6 threads (used)** | **11.6 s** | **72 ms** |
| float32, 12 threads | 11.8 s | 76 ms |
| bfloat16, 6 threads | 58.6 s | 241 ms |

12 threads were no faster than 6.

### Search: reranker cost

Median time per question over 4 questions:

| Setup | Time |
|---|---|
| **No reranker** | **97 ms** |
| bge-reranker-base, 8 passages | 1.5 s |
| bge-reranker-v2-m3, 15 passages | 9.5 s |

Every reranker setup is too slow for a live answer on this CPU, so the live loop searches without one.
