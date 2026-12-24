# AI Presenter (Lectern): UI design brief

> **Written before the web app.** This brief describes the local page of `present.py`. The design that came out of it is built in [webapp/](../webapp/README.md).

> **Update, 23 December 2026: the design is chosen.** The product is named **Lectern**. The design is "Daylight" for the app and landing page, and "Velvet" for the viewer page and the operator window, so the audience and the operator each get their own window. It is built in `webapp/`; the local page of `present.py` is still the one described below. Sections 1 to 8 are kept up to date with that page. Section 9 is the original list of questions.

**For:** the UI designer of this project
**Written from:** the code of 19 December 2026, updated for the changes of 23 December (`present.py`, `presenter/web/index.html`, `app.js`, `style.css`, `presenter/qa.py`) and the project docs (`docs/PROJECT.md`, `docs/benchmarks.md`, `README.md`).
**What we want from you:** a redesign of the single web page the presenter runs in. Everything below describes what exists today, so you know exactly which states, messages and controls you have to work with. Section 9 lists the open questions we'd like you to answer.

---

## 1. The product in one paragraph

The AI Presenter is an AI that **gives a slide talk out loud and answers the audience's spoken questions**, running entirely on one laptop with no cloud services. Before the talk, a preparation step reads the slide deck and its source documents, writes a spoken script for each slide, and records the narration in a cloned human voice. During the talk, a local web page shows the slides fullscreen (usually on a projector) and plays the narration. Anyone can hold **Space** and ask a question; the AI transcribes it, decides which slide best answers it (and jumps there if needed), and speaks a short answer in the same voice. Then it asks "Any more questions?" and either takes another one or carries on with the talk from where it stopped.

The example talk used for testing is **"Faultline"**: 14 slides, about 11.7 minutes of narration, plus a 14-page project documentation PDF the AI can answer from.

### Who uses the page

| Person | What they see / do |
|---|---|
| **Audience** | Sees the slide (projector), hears narration and answers, reads the caption of the answer being spoken. Asks questions out loud, usually by having someone hold Space (or by holding it themselves at the laptop). |
| **Operator** (the human running the talk, often the person whose voice was cloned) | Starts the talk, holds Space for questions, pauses, skips, resumes, watches the presenter panel for what was heard, which slide was chosen and how long it took. |

Today both of these are served by **one page in one browser window**. There is no separate presenter window (see open questions).

---

## 2. Main user flows

### 2.1 Start the talk
1. Operator runs `./present.sh --out prepared/faultline`. Models load (about 15 s), then the browser opens `http://localhost:8765` by itself.
2. The page shows a **start overlay** over the first slide: deck title, "14 slides · 12 min of narration · speech recognition on the GPU", a **Start the talk** button (disabled until the server has sent the deck) and the hint "Hold Space to ask a question at any time".
3. Click **Start the talk** → the overlay disappears, slide 1 shows, narration starts.

### 2.2 Narration with slide changes
- Each slide has one pre-recorded audio file. When it ends, the next slide appears and its audio starts. A thin **progress bar** in the bottom bar shows how far into the current slide's narration we are.
- Slide images crossfade briefly (opacity dips to 0.2 for ~150 ms) when they change.
- If a slide has no recording, it stays up for 6 seconds and then moves on.
- Narration is captioned, one sentence at a time, when the recording has sentence timings (`captions` in the `deck` message).
- After the last slide: state becomes **finished**, status says "End of the talk. Questions are still welcome."

### 2.3 Ask a question by voice (hold Space)
1. Hold **Space** (or press and hold the 🎤 button). The narration pauses, and the page remembers the slide and the second it stopped at.
2. The 🎤 button turns red and pulses: "● Listening… release to send". State: **listening…**
3. Release. The page keeps recording 150 ms longer so the last word isn't cut, then sends. State: **thinking…**, status "Transcribing …".
4. Server transcribes (≈0.08 s) and sends back the text. Status: `Heard: "What port does the dashboard run on?"`.
5. Status "Thinking …". About **0.65 s** after the question ends the AI says an **opening sentence** it wrote for that question, for example "Let me check how often that dashboard refreshes for you." This covers the thinking time. In about 1 question in 25 there is none, and the answer comes first.
6. The AI decides the slide. If it chose another slide, the slide changes **before** the answer is spoken.
7. The answer streams in, sentence by sentence. The first real answer words are ready about **1.54 s** after the question ended, and normally follow the opening sentence without a gap. Each sentence appears as a **caption** at the bottom of the slide exactly when its audio starts. State: **answering**.
8. After the answer, the AI says **"Any more questions?"** (also captioned).
9. When all audio has played: caption hides, state **taking questions**, the **↩ Resume talk** button becomes active, status: "Any more questions? Hold Space to ask, or say "no" / press R to continue."

Edge cases the page handles today (all shown only as status text in the panel):
- Held Space for less than 0.4 s → "Didn't hear anything. Hold Space while you talk."
- Nothing understandable → "Couldn't make out a question."
- Asked while still answering → "Still answering the last question." (the server ignores it)
- Server or model error → "Couldn't answer: …" and the page goes back to taking questions.
- Microphone blocked → "Microphone not available: …"
- Questions longer than 30 s are cut.

### 2.4 The "Any more questions?" loop
After every answer the page is in **taking questions**. The next thing the audience says decides what happens:

| They say | What happens | Does the AI think about it? |
|---|---|---|
| A new question | Full flow 2.3 again | yes |
| A short "yes" ("yes", "yeah", "I have one", "one more") | AI says **"Go ahead."** and waits for the question | no, recognised instantly |
| A short "no" ("no", "no thanks", "that's all", "we're good", "you can continue", "thank you", "ok") | Talk **resumes** from 1.5 s before where it stopped | no, recognised instantly |
| "No" when the talk had already finished | Talk **ends**: status "End of the talk. Thank you!", state finished | no |
| Press **R** / click **↩ Resume talk** | Same as "no" | — |

### 2.5 Typed questions
There is a text box in the bottom bar: "…or type a question". Pressing Enter sends it; it behaves exactly like a spoken question minus the listening and transcribing steps (the opener, slide change, spoken answer and "Any more questions?" all still happen). Keyboard shortcuts are disabled while the box has focus.

### 2.6 Navigation commands (by voice or typed)
Phrases like "next slide", "go back", "previous slide", "skip ahead", "carry on", "keep going", "resume", "that's all", "no more questions":
- **No opening sentence** is spoken for these.
- "Next/previous slide" → the slide changes and **narration starts on that slide** from the beginning; the remembered interruption point is forgotten. No answer is spoken.
- "Carry on / resume" → back to where the talk stopped.

### 2.7 How the AI chooses the slide (so you can design for it)
For each question, one of three things happens, and the panel already logs which:
1. **Moved** to slide *n* because it answers the question ("→ slide 7 (go to slide)"). The slide may also be the current one.
2. **Stayed**, because no slide covers the question; it answers from the documents ("stayed on slide 4: no slide covers it (closest 0.32 < 0.4)").
3. **Stayed**, because the slide it wanted didn't really match ("slide 2 doesn't match the question (0.24 < 0.35)").

Accuracy today: 117 of 129 right on questions about slide content, 33 of 39 on questions only the documents answer, and every request to move.

### 2.8 Manual controls (operator)
| Key | Button | Action |
|---|---|---|
| hold **Space** | 🎤 Hold to ask | push to talk |
| **P** | ▶ Play / ❚❚ Pause | play/pause narration; when taking questions or finished it resumes the talk; when finished with no interruption it **restarts from slide 1** |
| **←** / **→** | ◀ / ▶ | previous / next slide; stops any answer; plays narration of that slide if presenting or paused, otherwise just shows it |
| **R** | ↩ Resume talk | back to the interruption point and carry on |
| **F** | ⛶ | fullscreen |
| **Tab** | ☰ | show/hide the presenter panel |

### 2.9 End of talk
Two ways it finishes: the last narration ends (state **finished**, "Questions are still welcome."), and then someone says "no" to "Any more questions?" ("End of the talk. Thank you!"). There is no closing screen today; the last slide stays up.

---

## 3. The page today: layout and elements

One dark page (`#0f1115` background, system UI font, 15 px base) on a CSS grid:

```
┌───────────────────────────────────────────────┬──────────────────┐
│                                               │ Presenter view   │
│                STAGE (black)                  │  [connected]     │
│           slide image, contain-fit            │ Slide 3/14 Title │
│                                               │ State answering  │
│        ┌───────────────────────────┐          │ status (amber)   │
│        │   caption of answer       │          │ QUESTIONS        │
│        └───────────────────────────┘          │  newest first …  │
│                                               │ key hints        │
├───────────────────────────────────────────────┴──────────────────┤
│ ◀  ▶Play  ▶  ↩Resume  ═══progress═══  🎤Hold to ask  [type…]  ☰ ⛶ │
└──────────────────────────────────────────────────────────────────┘
          stage: 1fr                                 panel: 360 px
```

### 3.1 Stage
- **Slide image**: rendered PNG, 1920 px wide, fit inside the stage, black letterbox.
- **Caption**: centred near the bottom (4% up), max 80% wide, black at 78% opacity, rounded, 1.25 rem. Hidden except during narration and while an answer, opening sentence, "Go ahead." or "Any more questions?" is playing. Shows one sentence at a time.
- **Start overlay**: full-stage dark scrim (92%) with deck title (2 rem), info line (muted), blue **Start the talk** button, Space hint. Before the server answers it says "Loading…" / "Connecting to the presenter…". Hidden once the talk starts or a question is asked.

### 3.2 Presenter panel (right, 360 px, toggled with Tab or ☰)
- Header "Presenter view" + connection pill: red-ish "offline" or green "connected". The page reconnects every 1.5 s by itself.
- **Now box**: Slide "3 / 14" + slide title; State (one of the labels in section 4); status line in amber (all the messages from section 2).
- **Questions log**, newest on top. Each entry:
  - the question (bold),
  - the slide decision: green "→ slide 7 (go to slide)", green "↩ continue the talk", or amber "stayed on slide 4: *reason*",
  - the answer text,
  - timings, small and muted: "speech→text 0.08s · search 0.16s · slide + opening 0.56s · answer 1.52s · **first word 1.71s**".
- Key hints at the bottom.

### 3.3 Bottom bar
◀ previous · ▶ Play / ❚❚ Pause · ▶ next · ↩ Resume talk (disabled unless there is something to resume) · narration progress bar (blue fill) · 🎤 Hold to ask (purple-ish; red and pulsing while recording) · question text box · ☰ panel · ⛶ fullscreen.
In fullscreen the bar is invisible until hovered. The panel stays visible in fullscreen unless hidden with Tab.

### 3.4 Current palette
`--bg #0f1115`, `--panel #171a21`, `--line #2a2f3a`, `--text #e8eaf0`, `--muted #9aa3b2`, `--accent #5b9dff` (blue), `--rec #ff4d5e` (recording red), `--ok #3ecf8e` (green), `--warn #f5b942` (amber). Dark only.

---

## 4. Page states

The page holds one `state`. These are the exact states and their panel labels:

| State | Label | Meaning | What's on screen / audible |
|---|---|---|---|
| `waiting` | ready | deck loaded, talk not started | start overlay |
| `presenting` | presenting | narration playing | slide, progress bar moving, Pause button |
| `paused` | paused | narration paused by P (or browser blocked autoplay) | slide, Play button |
| `listening` | listening… | Space held, recording | red pulsing 🎤 button; narration paused |
| `thinking` | thinking… | question sent, no answer audio yet | status "Transcribing …" → "Heard: …" → "Thinking …"; opener plays |
| `answering` | answering | answer audio playing | captions, possibly a new slide |
| `questions` | taking questions | answer finished, waiting for more | Resume enabled, "Any more questions?…" status |
| `done` | finished | narration of the last slide ended, or the audience said no at the end | final status message |

Other flags that change behaviour but have no visible state today: whether the talk was **interrupted** (and where), whether the **talk is over**, and connection **online/offline**.

```
waiting ──Start──► presenting ◄──P──► paused
   │                 │  ▲   (last slide ends) ──► done
   │       Space/type│  │ "no", R, carry on
   ▼                 ▼  │
listening ──release──► thinking ──audio──► answering ──end──► questions
                         ▲                                        │
                         └────────────── new question ◄───────────┘
```

---

## 5. What the server sends the page

One WebSocket at `ws://localhost:8765/ws`, plus plain HTTP for files. **Text messages are JSON; binary messages are audio.**

### 5.1 HTTP
| Path | What |
|---|---|
| `/` , `/app.js`, `/style.css` | the page |
| `/slides/{n}.png` | slide image, 1920 px wide |
| `/narration/{n}.wav` | pre-recorded narration for slide *n* |

### 5.2 Page → server
| Message | When |
|---|---|
| `{"type":"hello"}` | on connect |
| `{"type":"ptt_start","slide":n}` | Space pressed |
| binary: float32, 16 kHz mono mic audio | while Space is held |
| `{"type":"ptt_end","slide":n,"qid":q}` | Space released |
| `{"type":"ask_text","text":"…","slide":n,"qid":q}` | typed question |

`qid` is a counter the page increments per question; audio for any older question is dropped, so a new question or a slide change cancels the old answer instantly.

### 5.3 Server → page
| Message | Fields | Use |
|---|---|---|
| `deck` | `title`, `slides[] {n, title, image, audio, seconds, captions}`, `stt` ("cuda"/"cpu"), `voice` ("Pocket TTS"/"Kokoro") | sent once after hello. `seconds` is each slide's narration length, so total talk length and per-slide timing are available. `voice` is sent but not shown today |
| `status` | `text` | short human-readable progress or problem ("Transcribing …", "Thinking …", "Didn't hear anything…", "Still answering…") |
| `transcript` | `text`, `stt_s` | what Whisper heard |
| `slide` | `n`, `action` (`go_to_slide`, `next_slide`, `previous_slide`, `resume_presentation`, `stay`), `note` (reason when staying), `from` | the slide decision, sent before the answer is spoken |
| `resume` | — | go back to the talk (or end it if it was already over) |
| `say` | `qid`, `text` | a piece of speech is about to arrive: show it as the caption when its audio starts |
| binary | 4-byte little-endian `qid`, then 16-bit 24 kHz mono PCM | answer audio, in ~80 ms pieces, played back to back |
| `answer_end` | `qid`, `spoken` (number of sentences) | all audio for this question has been sent |
| `turn` | `question`, `opener`, `answer`, `action`, `slide`, `from`, `note`, `timings{audio_s, stt_s, opener_s, step1_s, search_s, slide_sim, answer_ttft_s, answer_s, first_speech_s, tts_first_s, total_s}` | full record of the question, for the log |
| `error` | `text` | the turn failed |

The order for a normal spoken question is: `status` "Transcribing" → `transcript` → `status` "Thinking" → `say` opening sentence + audio → `slide` → (`say` + audio) × sentences → `say` "Any more questions?" + audio → `answer_end` → `turn`.

Anything new the design needs (e.g. sources the answer used, a "thinking" progress signal) can be added to the server; ask for it. The data already exists for: each slide's **spoken script**, each slide's title, one-line summary and key points, and the **sources** of each answer (document name, page, similarity), which the server computes but doesn't send yet.

---

## 6. Constraints

- **Runs on one laptop, offline.** Intel i7-13620H, RTX 4060 Laptop GPU with **8 GB**, 15 GB RAM, Ubuntu. The page is served on `localhost` only; browsers only allow the microphone on localhost, so audience devices can't easily be used as microphones.
- **Memory is tight.** During a talk the GPU holds 5.8 of 8 GB (Qwen3.5-9B + Whisper) and RAM peaks at about 8.7–8.9 of 15 GB. The page must stay light: no heavy frameworks, video backgrounds or WebGL effects; it runs in the same laptop's browser next to the models. Plain HTML/CSS/JS today, no build step. Keep it that way if possible.
- **Projector.** The stage will usually be on a projector in a lit room: high contrast, large type, captions readable from the back. Slides are 16:9.
- **Latency (measured medians, from the end of the question):**
  - opening sentence heard: **0.65 s**
  - transcript ready: 0.08 s
  - slide decision: ~1.3 s
  - first words of the real answer: **1.54 s** (they wait for the opening sentence to finish)
  - So there are about 0.65 s of silence after the question, and normally none between the opening sentence and the answer. When an opening is missing, the silence is 1.5 to 1.8 s.
- **Answers are short**: 2–4 spoken sentences, plain English, no lists or markdown.
- **Voice**: the narration and answers use one cloned voice (Pocket TTS). Audio arrives as a stream; the caption has to follow it, not lead it.
- **One question at a time.** No queue.
- **Keyboard first.** The operator uses Space, P, arrows, R, F, Tab. Space must keep working as push-to-talk anywhere except inside the text box. A clicker / presentation remote usually sends arrow keys or PageUp/PageDown.

---

## 7. Known rough edges in today's UI

- The audience and operator views share one window; the panel shows technical text ("closest 0.32 < 0.4") that is fine for the operator but shouldn't reach a projector.
- Status messages appear only in the panel. With the panel hidden (fullscreen on a projector), the operator gets no feedback that a question was heard, except the opener audio.
- No visual sign on the stage that the AI is listening or thinking.
- No indication of the "Any more questions?" waiting state on the stage itself.
- No end screen.
- When a question moves to another slide and the talk later resumes, it jumps back without any visual cue.
- Error and offline states are a small pill and amber text only.
- The 🎤 button and text box are in the bottom bar, which hides in fullscreen.
- The voice in use (`voice`) and slide list are sent but not shown; there's no slide overview / jump-to-slide.

---

## 8. Glossary

- **Narration**: the pre-recorded spoken script for one slide.
- **Push-to-talk (PTT)**: hold Space while speaking a question.
- **Opening sentence** (opener): a sentence the AI writes for each question and says first, to cover thinking time.
- **Follow-up**: "Any more questions?", spoken after every answer.
- **Interruption point**: the slide and second where narration paused for a question; resume goes back 1.5 s before it.
- **Stay**: the AI answered without changing slide.

---

## 9. Open design questions

1. **One window or two?** Should the operator get a separate presenter window (laptop screen) while the audience window (projector) shows only slide + caption + minimal status? Or keep one window with a hideable panel?
2. **Listening / thinking / answering on the stage.** How should the audience see that the AI heard them and is working on an answer, especially before the opening sentence starts? A small indicator, an animated voice orb, the transcript on screen?
3. **Show the transcript to the audience?** Showing "You asked: …" builds trust and catches misheard questions, but can be noisy.
4. **Captions.** Narration and answers both have them today. Style, size, position, how many lines, word-by-word vs sentence-by-sentence?
5. **Slide jumps during Q&A.** When the AI moves to another slide to answer, should it be signposted ("Showing slide 7: Fingerprint mechanics") and should the return to the talk be signposted too ("Back to slide 4")?
6. **"Any more questions?" state.** What should the stage show while waiting: a prompt like "Hold Space to ask, or say no to continue", a countdown, nothing?
7. **Sources.** Should answers show where they came from (document and page) for the audience, the operator, or nobody?
8. **Presenter identity.** Should the AI presenter have a visible persona (name, avatar, waveform) or stay invisible behind the slides?
9. **Start and end screens.** What should the title/start screen and an end-of-talk screen look like?
10. **Operator panel content.** Which of the timings and slide-decision details are useful live, and which belong in a collapsible debug area?
11. **Errors and offline.** How loud should "model stopped", "mic blocked", "offline" be, given the audience might see them?
12. **Navigation aids.** Slide thumbnails / overview to jump to, time remaining in the talk (narration lengths are known), a slide counter on the stage?
13. **Light theme or projector mode?** Today is dark only. Projectors in bright rooms may favour a different treatment.
14. **Branding.** Is the UI branded per talk (the deck's colours) or one neutral AI Presenter look?

### Deliverables we'd like from you
- Layouts for: start screen, presenting, listening, thinking, answering (with caption), taking questions, slide jump during an answer, end of talk, error/offline. For the audience view and the operator view.
- Component specs (colours, type sizes, spacing) that can be built in plain HTML/CSS without a framework.
- Answers or recommendations for the open questions above, including any new server messages the design needs.
