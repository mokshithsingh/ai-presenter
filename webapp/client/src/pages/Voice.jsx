import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { api } from '../api.js';
import { clock, when } from '../format.js';
import { useTitle } from '../hooks.js';
import { PauseIcon, PlayIcon } from '../parts/Icons.jsx';
import { Problem } from '../parts/Problem.jsx';
import { Microphone, micProblem } from '../talk/sound.js';

const RATE = 24_000;
const POLL_MS = 2000;
const SLOW_POLL_MS = 15_000;
const MIN_SECONDS = 8;
const COUNTDOWN_S = 3;
const ON_LAPTOP = window.location.hostname === 'localhost' ? 'bash presenter.sh' : 'bash presenter.sh on';

/** A person's own voice: recording it, and choosing which presentations speak with it. */
export function Voice() {
  useTitle('My voice');
  const [state, setState] = useState(null);
  const [error, setError] = useState(null);
  const [problem, setProblem] = useState(null);
  const [recording, setRecording] = useState(false);

  const load = useCallback(() => api('/voice').then((s) => { setState(s); setError(null); }, setError), []);
  useEffect(() => { load(); }, [load]);
  const busy = state?.draft?.status === 'making' || state?.decks.some((d) => d.recording);
  useEffect(() => {
    const timer = setInterval(load, busy ? POLL_MS : SLOW_POLL_MS);
    return () => clearInterval(timer);
  }, [busy, load]);

  const act = async (path, method = 'POST') => {
    setProblem(null);
    try { await api(path, { method }); } catch (err) { setProblem(err.message); }
    await load();
  };

  if (!state) return error && <Problem error={error} retry={load} />;
  const { voice, draft, decks, laptop } = state;
  const recorder = recording || (!voice && !draft);

  return (
    <>
      <div className="page-head">
        <div className="grow">
          <h1>My voice</h1>
          <p>Record yourself for a few seconds, and your presentations can speak in your voice.</p>
        </div>
      </div>
      {error && <p role="alert" className="error">{error.message}</p>}
      {problem && <p role="alert" className="error">{problem}</p>}

      {recorder && <Recorder again={Boolean(voice)} onSent={async () => { await load(); setRecording(false); }} onCancel={recording ? () => setRecording(false) : null} />}

      {!recorder && draft && (
        <section className="panel" aria-labelledby="draft">
          <h2 id="draft">{{ making: 'Making a sample', review: 'Is this your voice?', failed: 'That recording didn’t work' }[draft.status]}</h2>
          {draft.status === 'making' && <Waiting laptop={laptop}>The presenter’s laptop is making a sample from the recording. This takes about ten seconds, or a little longer when it is busy.</Waiting>}
          {draft.status === 'failed' && <p role="alert">{draft.note}</p>}
          {draft.status === 'review' && <p>Listen to the sample. It isn’t used anywhere until you accept it.</p>}
          <div className="actions">
            {draft.status === 'review' && <SamplePlayer id={draft.id} />}
            {draft.status === 'review' && <button type="button" className="btn go" onClick={() => act('/voice/accept')}>Use this voice</button>}
            <button type="button" className="btn" onClick={() => setRecording(true)}>Record again</button>
            <button type="button" className="btn" onClick={() => act('/voice/draft', 'DELETE')}>{draft.status === 'making' ? 'Cancel' : 'Throw it away'}</button>
          </div>
        </section>
      )}

      {!recorder && voice && !draft && (
        <section className="panel" aria-labelledby="voice">
          <h2 id="voice">Your voice</h2>
          <p>Recorded {when(voice.createdAt)}. Only your own presentations can use it.</p>
          <div className="actions">
            <SamplePlayer id={voice.id} />
            <button type="button" className="btn" onClick={() => setRecording(true)}>Record a new one</button>
          </div>
        </section>
      )}

      {voice && <Decks decks={decks} laptop={laptop} act={act} />}
      {(voice || draft) && !recorder && <Remove onRemove={() => act('/voice', 'DELETE')} />}
    </>
  );
}

function Waiting({ laptop, children }) {
  if (laptop === 'offline') return <p role="status">Waiting for the presenter’s laptop, which does this work. It has to be on and awake. If it is, run <code>{ON_LAPTOP}</code> there in the webapp folder.</p>;
  if (laptop === 'old') return <p role="status">The presenter’s laptop runs an older version. Run <code>{ON_LAPTOP}</code> there in the webapp folder to start the new one.</p>;
  if (laptop === 'talk') return <p role="status">Waiting for the open talk to end.</p>;
  return <p role="status"><span className="spinner" />{children}</p>;
}

/** Reads a text aloud into the microphone. Stages: ready, starting, countdown, recording and sending. */
function Recorder({ again, onSent, onCancel }) {
  const [passage, setPassage] = useState(null);
  const [mine, setMine] = useState(false);
  const [stage, setStage] = useState('ready');
  const [left, setLeft] = useState(0);
  const [seconds, setSeconds] = useState(0);
  const [level, setLevel] = useState(0);
  const [problem, setProblem] = useState(null);
  const work = useRef({ mic: null, pieces: [], samples: 0, timer: null });

  const loadPassage = useCallback(() => api('/voice/passage').then(setPassage, (err) => setProblem(err.message)), []);
  useEffect(() => { loadPassage(); }, [loadPassage]);

  const reset = useCallback(() => {
    clearInterval(work.current.timer);
    work.current.mic?.close();
    work.current = { mic: null, pieces: [], samples: 0, timer: null };
  }, []);
  useEffect(() => reset, [reset]);

  const fail = (message) => { reset(); setStage('ready'); setProblem(message); };

  const start = async () => {
    setProblem(null);
    setSeconds(0);
    setLevel(0);
    setStage('starting');
    reset();
    const now = work.current;
    now.mic = new Microphone({ rate: RATE, echoCancellation: false });
    try { await now.mic.open(); } catch (err) {
      if (work.current === now) fail(micProblem(err).replace(', or type your question.', '.').replace(' You can type your question instead.', ''));
      return;
    }
    if (work.current !== now) return;
    let count = COUNTDOWN_S;
    setLeft(count);
    setStage('countdown');
    now.timer = setInterval(async () => {
      count -= 1;
      setLeft(count);
      if (count > 0) return;
      clearInterval(now.timer);
      setStage('recording');
      await now.mic.start((sound) => {
        if (work.current !== now || now.samples >= passage.maxSeconds * RATE) return;
        now.pieces.push(sound);
        now.samples += sound.length;
        setSeconds(now.samples / RATE);
        setLevel(Math.min(1, Math.sqrt(sound.reduce((sum, v) => sum + v * v, 0) / sound.length) * 6));
        if (now.samples >= passage.maxSeconds * RATE) finish();
      });
    }, 1000);
  };

  const finish = async () => {
    const now = work.current;
    if (now.finishing) return;
    now.finishing = true;
    await now.mic.stop();
    if (work.current !== now) return;
    const all = new Int16Array(Math.min(now.samples, passage.maxSeconds * RATE));
    let at = 0;
    for (const piece of now.pieces) {
      for (let i = 0; i < piece.length && at < all.length; i += 1, at += 1) all[at] = Math.max(-1, Math.min(1, piece[i])) * 32767;
    }
    reset();
    if (all.length < MIN_SECONDS * RATE) { fail('That was too short. Read the whole text.'); return; }
    setStage('sending');
    try {
      await api(`/voice/recording?passage=${passage.token}`, { method: 'POST', body: all.buffer });
      await onSent();
    } catch (err) {
      fail(err.message);
      loadPassage();
    }
  };

  if (!passage) return <section className="panel">{problem ? <p role="alert" className="error">{problem}</p> : <p className="quiet">Loading …</p>}</section>;
  const live = stage === 'recording';
  return (
    <section className="panel" aria-labelledby="record">
      <h2 id="record">{again ? 'Record a new voice' : 'Record your voice'}</h2>
      <p>Sit in a quiet room, close to the microphone. Read this aloud the way you would speak to an audience:</p>
      <blockquote className={live ? 'read-aloud live' : 'read-aloud'}>{passage.text}</blockquote>
      {stage === 'ready' && (
        <label className="consent"><input type="checkbox" checked={mine} onChange={(e) => setMine(e.target.checked)} />This is my own voice, and Lectern may make speech with it for my presentations.</label>
      )}
      {problem && <p role="alert" className="error">{problem}</p>}
      <div className="actions">
        {stage === 'ready' && <button type="button" className="btn go" disabled={!mine} onClick={start}>Start recording</button>}
        {stage === 'ready' && <button type="button" className="btn" onClick={loadPassage}>Another text</button>}
        {stage === 'ready' && onCancel && <button type="button" className="btn" onClick={onCancel}>Cancel</button>}
        {stage === 'starting' && <p role="status">Allow the microphone when the browser asks.</p>}
        {stage === 'countdown' && <p role="status" className="countdown">Start reading in {left} …</p>}
        {live && <button type="button" className="btn go" onClick={finish}>I’ve read it all</button>}
        {live && <span className="meter" aria-hidden="true"><i style={{ width: `${level * 100}%` }} /></span>}
        {live && <span className="quiet">{clock(seconds)} of {clock(passage.maxSeconds)}</span>}
        {stage === 'sending' && <p role="status"><span className="spinner" />Sending the recording …</p>}
      </div>
    </section>
  );
}

function SamplePlayer({ id }) {
  const audio = useRef(null);
  const [playing, setPlaying] = useState(false);
  const [problem, setProblem] = useState(false);
  useEffect(() => () => audio.current?.pause(), []);
  const toggle = () => {
    if (playing) { audio.current.pause(); setPlaying(false); return; }
    setProblem(false);
    audio.current = new Audio(`/api/voice/samples/${id}`);
    audio.current.onended = () => setPlaying(false);
    setPlaying(true);
    audio.current.play().catch(() => { setPlaying(false); setProblem(true); });
  };
  return (
    <>
      <button type="button" className="btn" onClick={toggle}>{playing ? <PauseIcon size={13} /> : <PlayIcon size={13} />}{playing ? 'Stop' : 'Play the sample'}</button>
      {problem && <span role="alert" className="error">The sample couldn’t be played.</span>}
    </>
  );
}

function Decks({ decks, laptop, act }) {
  const waits = decks.some((d) => d.recording);
  return (
    <section className="panel" aria-labelledby="decks">
      <h2 id="decks">Which presentations use it</h2>
      <p className="quiet">The narration is recorded again on the presenter’s laptop, a few minutes for each presentation. New presentations use your voice by themselves. Live answers change with it. The narration you have now is kept, so you can always go back.</p>
      {waits && laptop !== 'free' && <Waiting laptop={laptop} />}
      {!decks.length && <p>You have no presentation that is ready yet.</p>}
      <ul className="activity">
        {decks.map((deck) => (
          <li key={deck.id} className="voice-deck">
            <span className="grow">
              <Link to={`/presentations/${deck.id}`}>{deck.name}</Link>
              <span className="quiet small">{speaks(deck)}</span>
              {deck.note && <span role="alert" className="error small">{deck.note}</span>}
            </span>
            <DeckButtons deck={deck} act={act} />
          </li>
        ))}
      </ul>
    </section>
  );
}

function speaks({ own, earlier, recording, total }) {
  if (recording) return recording.now ? `Recording: ${recording.done} of ${total} slides` : `Waiting to be recorded${recording.done ? `, ${recording.done} of ${total} slides are done` : ''}`;
  if (earlier) return 'Speaks in your earlier voice';
  return own ? 'Speaks in your voice' : 'Speaks in the voice it was prepared with';
}

function DeckButtons({ deck: { id, name, own, earlier, recording }, act }) {
  const path = `/presentations/${id}/voice`;
  if (recording) return <button type="button" className="btn compact" onClick={() => act(path, 'DELETE')} aria-label={`Stop recording ${name}`}>Stop</button>;
  return (
    <>
      {(!own || earlier) && <button type="button" className="btn compact" onClick={() => act(path)} aria-label={`Use my voice for ${name}`}>Use my voice</button>}
      {own && <button type="button" className="btn compact" onClick={() => act(path, 'DELETE')} aria-label={`Go back to the prepared voice for ${name}`}>Go back</button>}
    </>
  );
}

function Remove({ onRemove }) {
  const [asking, setAsking] = useState(false);
  if (!asking) return <button type="button" className="link" onClick={() => setAsking(true)}>Delete my voice</button>;
  return (
    <section className="panel" aria-labelledby="remove">
      <h2 id="remove">Delete your voice?</h2>
      <p>This deletes your recordings and every narration made with them. Those presentations go back to the voice they were prepared with. Database backups made before now still hold them until newer backups take their place.</p>
      <div className="actions">
        <button type="button" className="btn stop" onClick={() => { setAsking(false); onRemove(); }}>Delete my voice</button>
        <button type="button" className="btn" onClick={() => setAsking(false)}>Keep it</button>
      </div>
    </section>
  );
}
