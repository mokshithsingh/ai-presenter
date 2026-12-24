import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useParams, useSearchParams } from 'react-router';
import { api, useLoad } from '../api.js';
import { plural } from '../format.js';
import { useTitle } from '../hooks.js';
import { Brand } from '../parts/Icons.jsx';
import { Problem } from '../parts/Problem.jsx';
import { AskButton, Screen, useHoldToAsk } from '../talk/Screen.jsx';
import { Viewer } from '../talk/viewer.js';
import { CodeStep, EmailStep, GOOGLE_PROBLEMS } from './SignIn.jsx';

/** What a person with the link for viewers sees. They need no account, unless the presenter asks for one. */
export function Watch() {
  const { token } = useParams();
  const { data: deck, error, retry } = useLoad(`/watch/${token}`);
  useTitle(deck?.name);
  if (error?.status === 404) return <Ended />;
  if (error) return <div className="page-alone"><Problem error={error} retry={retry} /></div>;
  if (!deck) return null;
  if (!deck.slides) return <SignInToWatch token={token} onDone={retry} />;
  return <Seat key={token} token={token} deck={deck} onSignIn={retry} />;
}

const Ended = () => (
  <main className="page-alone">
    <h1>This talk has ended</h1>
    <p>The link worked for that talk only. Ask the presenter for a new one.</p>
  </main>
);

function SignInToWatch({ token, onDone }) {
  const [params] = useSearchParams();
  const options = useLoad('/auth/options');
  const [asked, setAsked] = useState(null);
  return (
    <main className="signin-main watch-signin">
      <div>
        <span className="brand"><Brand /></span>
        {asked
          ? <CodeStep asked={asked} setAsked={setAsked} emailMode={options.data?.email} watch={token} onDone={onDone} />
          : <EmailStep watch={token} options={options} onAsked={setAsked} problem={GOOGLE_PROBLEMS[params.get('problem')]} />}
      </div>
    </main>
  );
}

function Seat({ token, deck, onSignIn }) {
  const [viewer] = useState(() => new Viewer(token, deck));
  const state = useSyncExternalStore(viewer.subscribe, viewer.snapshot);
  const root = useRef(null);
  const { link, phase, id, room } = state;
  const inside = id !== null;
  const fullscreen = () => (document.fullscreenElement ? document.exitFullscreen() : root.current.requestFullscreen());
  useEffect(() => () => viewer.close(), [viewer]);
  useEffect(() => { if (link === 'signin') onSignIn(); }, [link, onSignIn]);
  useHoldToAsk(viewer, inside && link === 'open', { f: fullscreen, m: () => viewer.toggleSound() });
  if (link === 'ended') return <Ended />;

  return (
    <div className="talk" ref={root}>
      <main className="talk-stage">
        <div className="talk-screen">
          <Screen base={viewer.path} slides={deck.slides} state={state} isMine={room.asking?.id === id} />
          {!inside && <Join deck={deck} viewer={viewer} link={link} onSignIn={onSignIn} />}
          {inside && phase === 'waiting' && (
            <div className="talk-cover"><p>Presented by {deck.presenter}</p><h1>{deck.name}</h1><p role="status">The talk hasn’t started yet. It begins here by itself.</p></div>
          )}
          {inside && phase === 'done' && (
            <div className="talk-cover"><p>{deck.name}</p><h1>Thank you</h1><p>Questions are still welcome. Hold Space or the button below and ask.</p></div>
          )}
          {inside && link === 'lost' && <div className="talk-sign dark" role="status">Connection lost. Reconnecting…</div>}
          {inside && link === 'open' && !room.hosted && <div className="talk-sign dark" role="status">Waiting for the presenter to come back…</div>}
        </div>
      </main>
      {inside && <ViewerBar viewer={viewer} state={state} onFullscreen={fullscreen} />}
    </div>
  );
}

function Join({ deck, viewer, link, onSignIn }) {
  const { me } = deck;
  const join = (event) => {
    event.preventDefault();
    viewer.join(me?.name || new FormData(event.target).get('name').trim());
  };
  const leave = async () => {
    await api('/watch/signout', { method: 'POST' }).catch(() => {});
    onSignIn();
  };
  const seconds = deck.slides.reduce((sum, s) => sum + s.seconds, 0);
  return (
    <form className="talk-cover" onSubmit={join}>
      <p>Presented by {deck.presenter}</p>
      <h1>{deck.name}</h1>
      <p>{plural(deck.slides.length, 'slide')}, about {plural(Math.max(1, Math.round(seconds / 60)), 'minute')}. Questions welcome at any point.</p>
      {!me?.name && <label className="talk-name">Your name<input name="name" type="text" autoComplete="name" maxLength={40} required pattern=".*\S.*" placeholder="Shown when you ask a question" /></label>}
      <div className="talk-start"><button className="btn go big" disabled={link === 'connecting'}>{me?.name ? `Join as ${me.name}` : 'Join the talk'}</button></div>
      <div className="talk-readiness">
        {me && <p>Signed in as {me.email}. The presenter can see this address. {deck.signedInOnly && <button type="button" className="link" onClick={leave}>Use another account</button>}</p>}
        {link === 'full' && <p role="alert">This talk is full. Try again in a while.</p>}
        {link === 'lost' && <p role="status">Can’t reach Lectern. Trying again…</p>}
      </div>
    </form>
  );
}

const ordinal = (n) => (n === 1 ? 'You’re next' : `${n - 1} ${n === 2 ? 'person is' : 'people are'} ahead of you`);

function ViewerBar({ viewer, state, onFullscreen }) {
  const [text, setText] = useState('');
  const { room, id, phase, muted, blocked } = state;
  const { turn } = viewer;
  const mine = room.asking?.id === id ? room.asking.stage : null;
  const send = (event) => {
    event.preventDefault();
    if (!text.trim() || !viewer.ask(text.trim())) return;
    setText('');
    event.currentTarget.querySelector('input').blur(); // so that Space asks again
  };

  let label = 'Hold to ask';
  let note = 'Hold Space or this button while you speak.';
  if (mine === 'listening') { label = 'Listening, let go to send'; note = 'Everyone sees that you are asking.'; }
  else if (mine === 'thinking') note = 'Your question is being answered.';
  else if (mine === 'offered') { label = 'Your turn: hold to ask'; note = 'Your turn lasts 20 seconds.'; }
  else if (room.place) { label = 'Waiting for your turn'; note = `${ordinal(room.place)}. Your turn comes when this answer is finished.`; }
  else if (turn === 'wait') { label = 'Wait in line to ask'; note = `${room.asking?.name ?? 'The presenter'} is asking. Press to be next.`; }
  else if (turn === 'off') note = phase === 'waiting' ? 'You can ask once the talk has started.' : 'Questions aren’t possible right now.';

  return (
    <div className="talk-bar">
      <AskButton talk={viewer} on={mine === 'listening'} disabled={turn === 'off' || mine === 'thinking' || room.place > 0}>{label}</AskButton>
      <p className="talk-note" role="status">{note} {room.place > 0 && <button type="button" className="link" onClick={() => viewer.leaveLine()}>Leave the line</button>}</p>
      <form onSubmit={send}><input type="text" aria-label="Type a question instead" value={text} maxLength={1000} placeholder="Or type a question" autoComplete="off" disabled={turn === 'off' || mine === 'listening' || mine === 'thinking'} onChange={(e) => setText(e.target.value)} /></form>
      <span className="talk-count">{room.watching} watching</span>
      <button type="button" className={`btn ${blocked ? 'go' : ''}`} onClick={() => viewer.toggleSound()}>{muted || blocked ? 'Turn sound on' : 'Mute'}</button>
      <button type="button" className="btn" onClick={onFullscreen}>Full screen</button>
    </div>
  );
}
