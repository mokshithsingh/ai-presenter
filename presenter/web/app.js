// Live presenter page: shows slides, plays the pre-recorded narration, records push-to-talk
// questions and plays the spoken answers. All the thinking happens in present.py.
"use strict";

const $ = (id) => document.getElementById(id);
const el = {
  app: $("app"), img: $("slide"), caption: $("caption"), start: $("start"), startBtn: $("start-btn"),
  startInfo: $("start-info"), title: $("deck-title"), conn: $("conn"), slideNo: $("slide-no"),
  slideTitle: $("slide-title"), state: $("state"), status: $("status"), log: $("log"),
  prev: $("prev"), next: $("next"), play: $("play"), resume: $("resume"), ptt: $("ptt"),
  askForm: $("ask-form"), askText: $("ask-text"), fill: $("progress-fill"), fs: $("fs"), panelBtn: $("panel-btn"),
};

let ws = null;
let deck = null;              // {title, slides: [{n, title, image, audio, seconds}]}
let current = 1;
let state = "waiting";        // waiting, presenting, paused, listening, thinking, answering, questions, done
let interrupted = null;       // {slide, time}: where the narration stopped for a question
const narration = new Audio();
let noAudioTimer = null;
let talkOver = false;         // the last slide's narration has finished
// Spoken answers arrive as a stream of small audio pieces (16-bit, 24 kHz) and are played back to back.
let actx = null;              // AudioContext for the answers
let playHead = 0;             // when the last queued piece ends, in actx time
let sources = [];             // pieces queued or playing
let captionTimers = [];
let answerDone = true;        // the server has sent all the audio for the current question
let activeQid = 0;            // the question whose answer is wanted; audio for any other is dropped
let qidSeq = 0;

// ---------------------------------------------------------------- connection
function connect() {
  ws = new WebSocket(`ws://${location.host}/ws`);
  ws.binaryType = "arraybuffer";
  ws.onopen = () => { setConn(true); send({ type: "hello" }); };
  ws.onclose = () => { setConn(false); setTimeout(connect, 1500); };
  ws.onmessage = (e) => (e.data instanceof ArrayBuffer ? answerPiece(e.data) : handle(JSON.parse(e.data)));
}
function send(obj) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); }
function setConn(on) {
  el.conn.textContent = on ? "connected" : "offline";
  el.conn.classList.toggle("on", on);
}

function handle(m) {
  switch (m.type) {
    case "deck":
      deck = m;
      el.title.textContent = m.title || "Presentation";
      const mins = m.slides.reduce((t, s) => t + (s.seconds || 0), 0) / 60;
      el.startInfo.textContent = `${m.slides.length} slides · ${mins ? mins.toFixed(0) + " min of narration" : "no narration recorded"} · speech recognition on the ${m.stt === "cuda" ? "GPU" : "CPU"}`;
      el.startBtn.disabled = false;
      show(current);
      break;
    case "status":
      setStatus(m.text);
      if (state === "thinking" && /Didn't|Couldn't|Still/.test(m.text)) afterAnswer();
      break;
    case "error":
      setStatus(m.text);
      afterAnswer();
      break;
    case "transcript":
      setStatus(`Heard: “${m.text}”`);
      break;
    case "slide":
      if (m.action === "next_slide" || m.action === "previous_slide") {
        interrupted = null;          // they asked to move on: continue the talk from there
        stopAnswer();
        el.resume.disabled = true;
        playNarration(m.n);
      } else if (m.n !== current) {
        show(m.n);
      }
      if (m.action === "stay" || m.action === "go_to_slide") setStatus(m.note ? `Staying on this slide: ${m.note}` : "Answering…");
      break;
    case "resume":
      if (talkOver && !interrupted) {   // "no more questions" after the last slide: the talk is over
        stopAnswer();
        el.caption.hidden = true;
        setState("done");
        setStatus("End of the talk. Thank you!");
      } else {
        resumeTalk();
      }
      break;
    case "say":                          // a new piece of speech starts: show it as the caption when it plays
      if (m.qid !== activeQid || state === "presenting") break;
      captionAt(m.text);
      break;
    case "answer_end":
      if (m.qid !== activeQid) break;
      answerDone = true;
      checkDrained();
      break;
    case "turn":
      addLog(m);
      break;
  }
}

// ---------------------------------------------------------------- slides and narration
function slideInfo(n) { return deck && deck.slides[n - 1]; }

function show(n) {
  if (!deck) return;
  n = Math.max(1, Math.min(deck.slides.length, n));
  current = n;
  const s = slideInfo(n);
  if (!el.img.src.endsWith(s.image)) {
    el.img.classList.add("fading");
    el.img.onload = () => el.img.classList.remove("fading");
    el.img.src = s.image;
  }
  el.slideNo.textContent = `${n} / ${deck.slides.length}`;
  el.slideTitle.textContent = s.title;
  el.fill.style.width = "0%";
}

function playNarration(n, from = 0) {
  clearTimeout(noAudioTimer);
  talkOver = false;
  show(n);
  const s = slideInfo(current);
  setState("presenting");
  el.caption.hidden = true;
  if (!s.audio) {               // no recording: show the slide for a few seconds
    noAudioTimer = setTimeout(narrationEnded, 6000);
    return;
  }
  narration.src = s.audio;
  narration.currentTime = from;
  narration.play().catch(() => setState("paused"));
}

function narrationEnded() {
  if (state !== "presenting") return;
  el.caption.hidden = true;
  if (current < deck.slides.length) playNarration(current + 1);
  else { talkOver = true; setState("done"); setStatus("End of the talk. Questions are still welcome."); }
}
narration.onended = narrationEnded;
narration.ontimeupdate = () => {
  if (narration.duration) el.fill.style.width = `${(100 * narration.currentTime) / narration.duration}%`;
  narrationCaption();
};

// The sentence being narrated right now (timings saved by prepare.py narrate), as the caption.
function narrationCaption() {
  if (state !== "presenting" && state !== "paused") return;
  const caps = (slideInfo(current) || {}).captions || [];
  let text = "";
  for (const [t, s] of caps) { if (t <= narration.currentTime + 0.05) text = s; else break; }
  if (!text) { el.caption.hidden = true; return; }
  if (el.caption.textContent !== text) el.caption.textContent = text;
  el.caption.hidden = false;
}

function togglePlay() {
  if (state === "presenting") { narration.pause(); clearTimeout(noAudioTimer); setState("paused"); }
  else if (state === "paused") { setState("presenting"); narration.play(); }
  else if (state === "questions" || state === "done" || state === "waiting") resumeTalk();
}

function step(d) {
  stopAnswer();
  interrupted = null;
  const n = Math.max(1, Math.min(deck.slides.length, current + d));
  if (state === "presenting" || state === "paused") playNarration(n);
  else show(n);
}

function resumeTalk() {
  stopAnswer();
  setStatus("");
  el.resume.disabled = true;
  if (interrupted) {
    const { slide, time } = interrupted;
    interrupted = null;
    playNarration(slide, Math.max(0, time - 1.5));   // back up a little to pick up the thread
  } else {
    playNarration(state === "done" ? 1 : current);
  }
}

// ---------------------------------------------------------------- answers
function audioCtx() {
  if (!actx) actx = new AudioContext({ sampleRate: 24000 });
  if (actx.state === "suspended") actx.resume();
  return actx;
}

// A new question: from now on only its audio is played.
function newQuestion() {
  stopAnswer();
  audioCtx();                         // created/resumed inside the key press or click, so it may play
  activeQid = ++qidSeq;
  answerDone = false;
  return activeQid;
}

// One binary message: 4-byte question id, then 16-bit samples. Queued right after the previous piece.
function answerPiece(buf) {
  const qid = new DataView(buf).getUint32(0, true);
  if (qid !== activeQid || state === "presenting") return;   // an old answer, or the talk moved on
  if (state === "thinking" || state === "questions") setState("answering");
  const pcm = new Int16Array(buf, 4);
  if (!pcm.length) return;
  const ctx = audioCtx();
  const audio = ctx.createBuffer(1, pcm.length, 24000);
  const ch = audio.getChannelData(0);
  for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] / 32768;
  const src = ctx.createBufferSource();
  src.buffer = audio;
  src.connect(ctx.destination);
  const at = Math.max(playHead, ctx.currentTime + 0.03);
  src.start(at);
  playHead = at + audio.duration;
  sources.push(src);
  src.onended = () => { sources = sources.filter((s) => s !== src); checkDrained(); };
}

function captionAt(text) {
  const ctx = audioCtx();
  const wait = Math.max(0, playHead - ctx.currentTime) * 1000;
  captionTimers.push(setTimeout(() => { el.caption.textContent = text; el.caption.hidden = false; }, wait));
}

function checkDrained() {
  if (answerDone && !sources.length && (state === "thinking" || state === "answering")) afterAnswer();
}

function stopAnswer() {
  activeQid = 0;
  answerDone = true;
  for (const s of sources) { s.onended = null; try { s.stop(); } catch (e) { /* not started yet */ } }
  sources = [];
  playHead = 0;
  captionTimers.forEach(clearTimeout);
  captionTimers = [];
  el.caption.hidden = true;
}

function afterAnswer() {
  el.caption.hidden = true;
  setState("questions");
  el.resume.disabled = false;
  setStatus("Any more questions? Hold Space to ask, or say “no” / press R to continue.");
}

// ---------------------------------------------------------------- push to talk
let mic = null;   // {ctx, stream, node}
let recording = false;

async function ensureMic() {
  if (mic) return mic;
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  const ctx = new AudioContext();
  const src = ctx.createMediaStreamSource(stream);
  const node = ctx.createScriptProcessor(4096, 1, 1);
  node.onaudioprocess = (e) => {
    if (!recording) return;
    const pcm = downsample(e.inputBuffer.getChannelData(0), ctx.sampleRate, 16000);
    if (ws && ws.readyState === 1) ws.send(pcm.buffer);
  };
  src.connect(node);
  node.connect(ctx.destination);   // needed for the node to run; it outputs silence
  mic = { ctx, stream, node };
  return mic;
}

function downsample(input, from, to) {
  if (from === to) return new Float32Array(input);
  const ratio = from / to, n = Math.floor(input.length / ratio), out = new Float32Array(n);
  for (let i = 0; i < n; i++) {        // average the samples that fall into each output sample
    const a = Math.floor(i * ratio), b = Math.min(input.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = a; j < b; j++) sum += input[j];
    out[i] = sum / Math.max(1, b - a);
  }
  return out;
}

async function pttStart() {
  if (recording || !deck) return;
  try { await ensureMic(); } catch (err) { setStatus(`Microphone not available: ${err.message}`); return; }
  if (mic.ctx.state === "suspended") await mic.ctx.resume();
  stopAnswer();
  audioCtx();                       // unlock answer playback while we have the key press
  if (state === "presenting" || state === "paused") {
    interrupted = { slide: current, time: narration.currentTime || 0 };
    narration.pause();
    clearTimeout(noAudioTimer);
  }
  el.start.hidden = true;
  send({ type: "ptt_start", slide: current });
  recording = true;
  el.ptt.classList.add("rec");
  el.ptt.textContent = "● Listening… release to send";
  setState("listening");
  setStatus("");
}

function pttEnd() {
  if (!recording) return;
  setTimeout(() => {                 // keep the last 150 ms so the end of the question isn't cut
    recording = false;
    el.ptt.classList.remove("rec");
    el.ptt.textContent = "🎤 Hold to ask";
    setState("thinking");
    send({ type: "ptt_end", slide: current, qid: newQuestion() });
  }, 150);
}

function askText(text) {
  if (!text.trim() || !deck) return;
  const qid = newQuestion();
  if (state === "presenting" || state === "paused") {
    interrupted = { slide: current, time: narration.currentTime || 0 };
    narration.pause();
  }
  el.start.hidden = true;
  setState("thinking");
  send({ type: "ask_text", text, slide: current, qid });
}

// ---------------------------------------------------------------- presenter panel
function setState(s) {
  state = s;
  el.state.textContent = {
    waiting: "ready", presenting: "presenting", paused: "paused", listening: "listening…",
    thinking: "thinking…", answering: "answering", questions: "taking questions", done: "finished",
  }[s] || s;
  el.play.textContent = s === "presenting" ? "❚❚ Pause" : "▶ Play";
}
function setStatus(t) { el.status.textContent = t || ""; }

function addLog(m) {
  const li = document.createElement("li");
  const t = m.timings || {};
  let move;
  if (m.action === "resume_presentation") move = `<div class="move go">↩ continue the talk</div>`;
  else if (m.slide !== m.from) move = `<div class="move go">→ slide ${m.slide} (${m.action.replace(/_/g, " ")})</div>`;
  else move = `<div class="move stay">stayed on slide ${m.slide}${m.note ? ": " + esc(m.note) : ""}</div>`;
  const parts = [];
  if (t.stt_s !== undefined) parts.push(`speech→text ${fmt(t.stt_s)}`);
  if (t.search_s !== undefined) parts.push(`search ${fmt(t.search_s)}`);
  if (t.tool_s !== undefined) parts.push(`slide ${fmt(t.tool_s)}`);
  else if (t.step1_s !== undefined) parts.push(`slide + opening ${fmt(t.step1_s)}`);
  if (t.answer_s !== undefined) parts.push(`answer ${fmt(t.answer_s)}`);
  if (t.first_speech_s !== undefined) parts.push(`<b>first word ${fmt(t.first_speech_s)}</b>`);
  li.innerHTML = `<div class="q">${esc(m.question)}</div>${move}<div class="a">${esc(m.answer || "")}</div>` +
                 `<div class="t">${parts.join(" · ")}</div>`;
  el.log.prepend(li);
}
const fmt = (s) => `${Number(s).toFixed(2)}s`;
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

// ---------------------------------------------------------------- controls
el.startBtn.onclick = () => { el.start.hidden = true; playNarration(1); };
el.play.onclick = togglePlay;
el.prev.onclick = () => step(-1);
el.next.onclick = () => step(1);
el.resume.onclick = resumeTalk;
el.fs.onclick = toggleFullscreen;
el.panelBtn.onclick = () => el.app.classList.toggle("no-panel");
el.ptt.addEventListener("pointerdown", (e) => { e.preventDefault(); pttStart(); });
el.ptt.addEventListener("pointerup", pttEnd);
el.ptt.addEventListener("pointerleave", pttEnd);
el.askForm.onsubmit = (e) => { e.preventDefault(); askText(el.askText.value); el.askText.value = ""; el.askText.blur(); };

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen();
}

document.addEventListener("keydown", (e) => {
  if (e.target === el.askText) return;
  if (e.code === "Space") { e.preventDefault(); if (!e.repeat) pttStart(); }
  else if (e.code === "ArrowRight") step(1);
  else if (e.code === "ArrowLeft") step(-1);
  else if (e.key === "p" || e.key === "P") togglePlay();
  else if (e.key === "r" || e.key === "R") resumeTalk();
  else if (e.key === "f" || e.key === "F") toggleFullscreen();
  else if (e.code === "Tab") { e.preventDefault(); el.app.classList.toggle("no-panel"); }
});
document.addEventListener("keyup", (e) => {
  if (e.code === "Space" && e.target !== el.askText) { e.preventDefault(); pttEnd(); }
});

connect();
