import { Link } from 'react-router';
import { useClock, useTitle } from '../hooks.js';
import { Brand } from '../parts/Icons.jsx';
import { LiveDemo } from '../parts/LiveDemo.jsx';
import { SampleSlide } from '../parts/SampleSlide.jsx';

// Medians from the tests of 23 December 2026, on the laptop, counted from the end of the question.
const MARKS = [
  { at: 0.08, label: 'Question heard and written down', color: '#6e56cf', ring: 'rgba(110,86,207,.3)' },
  { at: 0.65, label: 'Lectern starts to speak', color: '#b77400', ring: 'rgba(183,116,0,.3)' },
  { at: 1.54, label: 'First words of the answer', color: '#18a36b', ring: 'rgba(24,163,107,.3)' },
];
const SHOWN_SECONDS = 2;
const QUESTIONS = ['How long does preparing a talk take?', 'Can it answer from our own documents?', 'What happens if two people ask at once?', 'Does it work with PowerPoint files?', 'Can I hear the narration before the talk?'];
const ASKERS = [7, 15, 2, 20, 11];
const FACES = ['#c7d0ff', '#d9cffb', '#bfe8d4', '#f6d9b8', '#c9dcf2', '#f3c9d4'];
const clamp = (v) => Math.max(0, Math.min(1, v));

export function Landing() {
  useTitle('');
  return (
    <div className="landing">
      <header className="wrap landing-head">
        <LandingBrand />
        <nav aria-label="Sections"><a href="#how">How it works</a><a href="#live">Live questions</a><a href="#private">Your data</a></nav>
        <Link to="/login">Sign in</Link>
        <Link className="btn go" to="/register">Get started</Link>
      </header>
      <main>
        <section className="wrap hero">
          <div className="hero-words">
            <h1>Upload your slides. Lectern gives the talk.</h1>
            <p>It writes the script, narrates every slide, and takes questions from everyone watching, answering out loud from your documents.</p>
            <div className="actions"><Link className="btn go big" to="/register">Prepare your first talk</Link><a className="btn big" href="#how">See how it works</a></div>
            <p className="quiet small">The demo is how viewers see it. It loops every 18 seconds.</p>
          </div>
          <div className="hero-demo"><LiveDemo timeline /></div>
        </section>
        <Speed />
        <Steps />
        <Audience />
        <Private />
        <section className="wrap"><div className="closing"><h2>Your next talk can give itself.</h2><Link className="btn big" to="/register">Prepare your first talk</Link></div></section>
      </main>
      <footer className="wrap landing-foot"><span className="grow">Lectern</span><Link to="/login">Sign in</Link><Link to="/register">Create an account</Link></footer>
    </div>
  );
}

function LandingBrand() {
  const t = useClock(6);
  return <Link className="brand" to="/"><Brand bright={Math.floor(t / 1.2) % 3} /></Link>;
}

function Speed() {
  const t = useClock(6);
  const now = Math.min(SHOWN_SECONDS, (t % 8) / 3);
  const reached = MARKS.filter((m) => now >= m.at).at(-1);
  const color = reached?.color ?? '#4f5b73';
  return (
    <div className="band">
      <section className="wrap split">
        <div>
          <h2>An answer starts before the silence gets awkward.</h2>
          <p>Typical times from our tests, counted from the moment someone stops asking.</p>
        </div>
        <div className="speed">
          <div className="speed-clock"><span style={{ color }}>{now.toFixed(2)}</span> seconds after the question</div>
          <div className="speed-bar"><span style={{ width: `${(now / SHOWN_SECONDS) * 100}%`, background: color }} /></div>
          <ol>
            {MARKS.map((m) => (
              <li key={m.at} style={{ opacity: now >= m.at ? 1 : 0.6 }}>
                <span className="speed-dot" style={{ background: m.color, boxShadow: now >= m.at ? `0 0 0 5px ${m.ring}` : 'none' }} />
                <strong>{m.at.toFixed(2)} s</strong><span>{m.label}</span>
              </li>
            ))}
          </ol>
        </div>
      </section>
    </div>
  );
}

function Steps() {
  const t = useClock(6);
  const files = [['PDF', '#d6336c', 0], ['DOCX', '#6e56cf', 0.4], ['XLSX', '#0e7a4c', 0.8]].map(([label, color, delay], i) => {
    const drop = 1 - (1 - clamp(((t % 4) - delay) / 0.7)) ** 3;
    return <span key={label} className="step-file" style={{ left: 12 + i * 66, top: -90 + drop * 125, background: color, transform: `rotate(${(i - 1) * 8}deg)` }}>{label}</span>;
  });
  const lines = [92, 78, 86, 60, 72].map((w, i) => <span key={w} style={{ width: `${clamp((t % 5) * 1.6 - i * 0.7) * w}%` }} />);
  const wave = Array.from({ length: 24 }, (_, i) => <span key={i} style={{ height: `${14 + Math.abs(Math.sin(t * 5 + i * 0.55) * Math.sin(t * 2.3 + i * 0.21)) * 86}%` }} />);
  const steps = [
    [<div className="step-art">{files}</div>, 'Upload the deck and your documents', 'PDF or PowerPoint, plus any reports, notes, spreadsheets or scans you want questions answered from.'],
    [<div className="step-art centre"><div className="step-scan"><SampleSlide kind="bars" /><span style={{ top: `${(Math.sin(t * 1.6) * 0.5 + 0.5) * 100}%` }} /></div></div>, 'It reads every slide, charts included', 'A vision model describes each slide, so diagrams and numbers without text still make it into the talk.'],
    [<div className="step-art lines">{lines}</div>, 'It writes the talk, slide by slide', 'A spoken script for each slide, grounded in your documents, in plain sentences made to be heard.'],
    [<div className="step-art wave">{wave}</div>, 'It records the narration', 'Every slide, and every live answer, in one natural voice.'],
  ];
  return (
    <section id="how" className="wrap how">
      <div className="how-head"><h2>Four steps, all done before you go live.</h2><p>You upload. Lectern does the rest while you get on with your day.</p></div>
      <ol>
        {steps.map(([art, title, text], i) => (
          <li key={title}><div aria-hidden="true">{art}</div><span className="quiet small">Step {i + 1}</span><h3>{title}</h3><p>{text}</p></li>
        ))}
      </ol>
    </section>
  );
}

function Audience() {
  const t = useClock(6);
  const turn = Math.floor(t / 3.2) % 5;
  const holding = (t % 3.2) / 3.2 < 0.25;
  return (
    <div className="band" id="live">
      <section className="wrap split">
        <div className="faces" aria-hidden="true">
          {Array.from({ length: 24 }, (_, i) => (
            <span key={i} className={i === ASKERS[turn] ? 'asking' : undefined}><i style={{ background: i === ASKERS[turn] ? '#c9184a' : FACES[i % 6] }} /></span>
          ))}
        </div>
        <div>
          <h2>Everyone watching can ask.</h2>
          <p>Each viewer gets their own hold-to-ask button, or just holds Space. One person speaks at a time. Everyone else sees who’s asking, and their buttons come back as soon as the answer ends.</p>
          <div className="asked" aria-hidden="true"><span className="quiet small">{holding ? 'A viewer is holding Space…' : 'A viewer asked'}</span><strong>{holding ? '…' : `“${QUESTIONS[turn]}”`}</strong></div>
        </div>
      </section>
    </div>
  );
}

function Private() {
  const t = useClock(6);
  return (
    <section id="private" className="wrap split">
      <div>
        <h2>Open-source models. Your data stays with us.</h2>
        <p>Lectern runs open-source models for speech, language and voice on its own machines. Your slides and documents are never sent to an outside AI company.</p>
      </div>
      <div className="flow" aria-hidden="true">
        <div className="flow-box">
          <strong>Lectern’s machines</strong>
          {[['#e5484d', 'Hears questions'], ['#b77400', 'Thinks of answers'], ['#18a36b', 'Speaks them aloud'], ['#6e56cf', 'Keeps your files private']].map(([c, label]) => <span key={label}><i className="dot" style={{ background: c }} />{label}</span>)}
        </div>
        <div className="flow-line">{['#e5484d', '#b77400', '#18a36b'].map((c, i) => <i key={c} style={{ background: c, left: `${((t * 0.35 + i * 0.33) % 1) * 100}%` }} />)}</div>
        <div className="flow-viewers"><i /><i /><i /><i /><span className="quiet small">Viewers</span></div>
      </div>
    </section>
  );
}
