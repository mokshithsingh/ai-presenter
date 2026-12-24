import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Navigate, useNavigate, useParams } from 'react-router';
import { useLoad } from '../api.js';
import { plural, timeOf } from '../format.js';
import { useTitle } from '../hooks.js';
import { ArrowIcon, PauseIcon, PlayIcon } from '../parts/Icons.jsx';
import { Problem } from '../parts/Problem.jsx';
import { AskButton, Screen, useHoldToAsk } from '../talk/Screen.jsx';
import { Talk as LiveTalk } from '../talk/talk.js';

// Run in this project's webapp folder. `on` keeps the laptop connected to a server from then on.
const COMMAND = window.location.hostname === 'localhost' ? 'bash presenter.sh' : 'bash presenter.sh on';

export function Talk() {
  const { id } = useParams();
  const { data: deck, error, retry } = useLoad(`/presentations/${id}`);
  useTitle(deck?.name);
  if (error?.status === 401) return <Navigate to="/login" replace state={{ from: `/presentations/${id}/talk` }} />;
  if (error) return <div className="page-alone"><Problem error={error.status === 404 ? { message: 'This presentation doesn’t exist, or it isn’t yours.' } : error} retry={error.status === 404 ? null : retry} /></div>;
  if (!deck) return null;
  if (deck.status !== 'ready') return <Navigate to={`/presentations/${id}`} replace />;
  return <Stage key={id} deck={deck} />;
}

function Stage({ deck }) {
  const [talk] = useState(() => new LiveTalk(deck));
  const state = useSyncExternalStore(talk.subscribe, talk.snapshot);
  const [panel, setPanel] = useState(true);
  const navigate = useNavigate();
  const root = useRef(null);
  const { phase, slide } = state;
  const running = phase !== 'waiting';

  useEffect(() => {
    talk.connect();
    return () => talk.close();
  }, [talk]);

  const fullscreen = () => (document.fullscreenElement ? document.exitFullscreen() : root.current.requestFullscreen());
  const end = async () => {
    talk.close({ end: true });
    navigate(`/presentations/${deck.id}`);
  };

  useHoldToAsk(talk, running, {
    ArrowRight: () => talk.step(1), ArrowLeft: () => talk.step(-1),
    p: () => talk.togglePlay(), r: () => talk.resume(), f: fullscreen,
  });

  return (
    <div className={`talk ${panel && running ? 'with-panel' : ''}`} ref={root}>
      <main className="talk-stage">
        <div className="talk-screen">
          <Screen base={`/api/presentations/${deck.id}`} slides={deck.slides} state={{ ...state, asker: state.asker?.name }} />
          {state.link === 'lost' && running && <div className="talk-sign dark" role="status">Connection lost. Reconnecting…</div>}
          {phase === 'waiting' && <Welcome deck={deck} talk={talk} state={state} onLeave={end} />}
          {phase === 'done' && (
            <div className="talk-cover">
              <p>{deck.name}</p>
              <h1>Thank you</h1>
              <p>Questions are still welcome. Hold Space or the button below and ask.</p>
            </div>
          )}
        </div>
      </main>
      {running && <Bar deck={deck} talk={talk} state={state} panel={panel} onPanel={() => setPanel(!panel)} onFullscreen={fullscreen} onEnd={end} />}
      {running && panel && <Panel talk={talk} state={state} />}
      {/* Fetched early, so that the next slide appears at once. */}
      {slide < deck.slideCount && <link rel="preload" as="image" href={`/api/presentations/${deck.id}/slides/${slide + 1}/image`} />}
    </div>
  );
}

/** What stands between this page and an answer, or null when questions can be asked. */
function Readiness({ talk, state }) {
  const { link, presenter } = state;
  if (link === 'taken') return <p role="status">This talk was opened in another tab or window. <button type="button" className="btn compact" onClick={() => talk.connect()}>Use it here</button></p>;
  if (link === 'busy') return <p role="status">Somebody else is giving a talk right now, and only one can run at a time. <button type="button" className="btn compact" onClick={() => talk.connect()}>Try again</button></p>;
  if (link === 'lost') return <p role="status">Can’t reach Lectern. Trying again…</p>;
  if (presenter.state === 'offline') return <p role="status">The presenter isn’t connected, so questions can’t be answered yet. Check that the laptop is on and awake. If it is, run <code>{COMMAND}</code> there in the webapp folder. This page notices by itself.</p>;
  if (presenter.state === 'loading') return <p role="status"><span className="spinner" />Loading the models. This takes about half a minute.</p>;
  if (presenter.state === 'failed') return <p role="alert">{presenter.text} <button type="button" className="btn compact" onClick={() => talk.retryPresenter()}>Try again</button></p>;
  return null;
}

function Welcome({ deck, talk, state, onLeave }) {
  const blocked = state.link === 'taken' || state.link === 'busy';
  return (
    <div className="talk-cover">
      <p>Presented by Lectern</p>
      <h1>{deck.name}</h1>
      <p>{plural(deck.slideCount, 'slide')}, about {plural(Math.max(1, Math.round(deck.seconds / 60)), 'minute')}. Questions welcome at any point.</p>
      <div className="talk-start">
        <button type="button" className="btn go big" disabled={blocked} onClick={() => talk.start()}>Start the talk</button>
        <button type="button" className="btn big" onClick={onLeave}>Back</button>
      </div>
      <div className="talk-readiness">
        {talk.canAsk ? <p role="status"><span className="dot" />The presenter is ready for questions. Your browser will ask to use your microphone.</p> : <Readiness talk={talk} state={state} />}
        {!talk.canAsk && !blocked && <p>You can start now. The slides and narration don’t need the models, and questions work as soon as they are loaded.</p>}
      </div>
      {state.token && <ViewerLink talk={talk} state={state} />}
      {state.token && <div className="talk-lobby"><Viewers state={state} /></div>}
    </div>
  );
}

const isLocal = ['localhost', '127.0.0.1'].includes(window.location.hostname);

function ViewerLink({ talk, state }) {
  const [said, setSaid] = useState('');
  const link = `${window.location.origin}/watch/${state.token}`;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
      setSaid('Copied');
    } catch { setSaid('Copy it from the box'); }
    setTimeout(() => setSaid(''), 2500);
  };
  return (
    <section className="talk-link" aria-label="Link for viewers">
      <label>Link for viewers<span><input type="text" readOnly value={link} onFocus={(e) => e.target.select()} /><button type="button" className="btn" onClick={copy}>{said || 'Copy'}</button></span></label>
      <label className="switch"><input type="checkbox" role="switch" checked={state.signedInOnly} onChange={(e) => talk.limitViewers(e.target.checked)} /><i aria-hidden="true" />Signed-in viewers only</label>
      <p>{state.signedInOnly ? 'Viewers prove their email address with Google or a code first.' : 'Viewers type a name. Anybody with the link can watch.'} The link stops working when you end the talk.{isLocal && ' For now it only opens on this computer.'}</p>
    </section>
  );
}

function Bar({ deck, talk, state, panel, onPanel, onFullscreen, onEnd }) {
  const { phase, slide, returnTo, asker } = state;
  const listening = phase === 'listening' && !asker;
  const canResume = ['questions', 'thinking', 'answering'].includes(phase) || (phase === 'listening' && asker);
  return (
    <div className="talk-bar">
      <AskButton talk={talk} on={listening}>{listening ? 'Listening, let go to send' : 'Hold to ask'}</AskButton>
      <button type="button" className="btn round" onClick={() => talk.step(-1)} disabled={listening || slide === 1} aria-label="Previous slide"><ArrowIcon back /></button>
      <button type="button" className="btn round" onClick={() => talk.togglePlay()} disabled={['listening', 'thinking', 'answering'].includes(phase)} aria-label={phase === 'presenting' ? 'Pause' : 'Play'}>{phase === 'presenting' ? <PauseIcon /> : <PlayIcon />}</button>
      <button type="button" className="btn round" onClick={() => talk.step(1)} disabled={listening || slide === deck.slideCount} aria-label="Next slide"><ArrowIcon /></button>
      <span className="talk-count">Slide <strong>{slide}</strong> of {deck.slideCount}</span>
      {canResume && <button type="button" className="btn" onClick={() => talk.resume()}>{returnTo ? `Resume talk at slide ${returnTo}` : 'Finish the talk'}</button>}
      <span className="grow" />
      <button type="button" className="btn" aria-pressed={panel} onClick={onPanel}>Questions</button>
      <button type="button" className="btn" onClick={onFullscreen}>Full screen</button>
      <button type="button" className="btn" onClick={onEnd}>End the talk</button>
    </div>
  );
}

function Panel({ talk, state }) {
  const [text, setText] = useState('');
  const send = (event) => {
    event.preventDefault();
    if (!text.trim() || !talk.ask(text.trim())) return;
    setText('');
    event.currentTarget.querySelector('input').blur(); // so that Space asks again
  };
  return (
    <aside className="talk-panel" aria-label="Questions">
      <div className="talk-readiness"><Readiness talk={talk} state={state} /></div>
      <NowAsking state={state} />
      <Viewers state={state} />
      <form onSubmit={send}>
        <label>Type a question instead<input type="text" value={text} maxLength={1000} placeholder="Press Enter to ask" autoComplete="off" onChange={(e) => setText(e.target.value)} /></label>
      </form>
      <h2>Earlier questions</h2>
      {state.log.length === 0 && <p>None yet. Hold Space anywhere on this page, ask, and let go.</p>}
      <ol>{state.log.map((turn) => <Turn key={turn.qid ?? `saved-${turn.id}`} turn={turn} />)}</ol>
      {state.token && <ViewerLink talk={talk} state={state} />}
      <p className="talk-keys"><kbd>Space</kbd> ask <kbd>P</kbd> pause <kbd>←</kbd> <kbd>→</kbd> slides <kbd>R</kbd> resume <kbd>F</kbd> full screen</p>
    </aside>
  );
}

/** Signed-in people have a proven address. Other names were typed and could be anybody's. */
const Person = ({ person }) => (
  <span className="person"><b>{person.name}</b> {person.email ? <span className="badge known" title={person.email}>{person.email}</span> : <span className="badge" title="This person typed the name and didn’t sign in">Guest</span>}</span>
);

const DOING = { offered: 'has the next turn', listening: 'is asking', thinking: 'asked this' };

function NowAsking({ state }) {
  const { asking, asker, viewers, line, phase, question } = state;
  const person = asker ?? viewers.find((v) => v.id === asking?.id);
  const waiting = line.map((id) => viewers.find((v) => v.id === id)).filter(Boolean);
  if (!person && !waiting.length) return null;
  const doing = asker ? { listening: 'is asking', thinking: 'asked', answering: 'asked' }[phase] : DOING[asking?.stage];
  return (
    <div className="talk-asking" role="status">
      {person && doing && <p><Person person={person} /> {doing}{asker && question && phase !== 'listening' && <>: “{question}”</>}</p>}
      {waiting.length > 0 && <p>Waiting: {waiting.map((v) => v.name).join(', ')}</p>}
    </div>
  );
}

/** Everybody who joined this talk, whether or not they are still here. */
function Viewers({ state: { members } }) {
  const here = members.filter((m) => !m.leftAt);
  const left = members.filter((m) => m.leftAt);
  return (
    <details className="talk-viewers" open>
      <summary><h2>Viewers</h2> {here.length} watching{left.length > 0 && `, ${left.length} left`}</summary>
      {members.length === 0 && <p>Nobody has joined yet.</p>}
      <ul>
        {[...here, ...left].map((m) => (
          <li key={m.id} className={m.leftAt ? 'gone' : undefined}>
            <Person person={m} />
            <span className="talk-here">{m.leftAt ? <>Left {timeOf(m.leftAt)}</> : <><span className="dot" />Watching</>}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

const TIMES = [['stt_s', 'speech to text'], ['search_s', 'search'], ['step1_s', 'slide and opening sentence'], ['opener_s', 'first sound'], ['first_speech_s', 'answer starts'], ['total_s', 'everything sent']];

function Turn({ turn }) {
  const { question, opener, answer, action, slide, from, note, asker, at, timings = {} } = turn;
  let move = slide === from ? `Stayed on slide ${slide}` : `Moved to slide ${slide}`;
  if (action === 'resume_presentation') move = 'Went back to the talk';
  const times = TIMES.filter(([key]) => timings[key] !== undefined).map(([key, label]) => `${label} ${timings[key].toFixed(2)} s`);
  return (
    <li>
      <span className="asked-by">{asker ? <Person person={asker} /> : <b>You</b>}<time dateTime={at}>{timeOf(at)}</time></span>
      <strong>“{question}”</strong>
      <span className={slide === from ? 'stay' : 'move'}>{move}</span>
      {answer && <p>{[opener, answer].filter(Boolean).join(' ')}</p>}
      <details><summary>Details</summary>{[note, times.join(', ')].filter(Boolean).join('. ')}</details>
    </li>
  );
}
