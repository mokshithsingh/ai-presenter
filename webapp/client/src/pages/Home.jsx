import { Link } from 'react-router';
import { useLoad } from '../api.js';
import { capital, clock, describe, plural, progressOf, when, whilePreparing } from '../format.js';
import { useNarration, useTitle } from '../hooks.js';
import { usePerson } from '../parts/AppShell.jsx';
import { PreparingBar } from '../parts/Bar.jsx';
import { PauseIcon, PlayIcon } from '../parts/Icons.jsx';
import { Problem } from '../parts/Problem.jsx';
import { SlidePicture } from '../parts/SlidePicture.jsx';

const COLOURS = { ready: '#0e7a4c', attention: '#e5484d' };

function greeting() {
  const hour = new Date().getHours();
  if (hour >= 5 && hour < 12) return 'Good morning';
  return hour >= 12 && hour < 17 ? 'Good afternoon' : 'Good evening';
}

function summary(presentations) {
  const ready = presentations.filter((p) => p.status === 'ready').length;
  const attention = presentations.filter((p) => p.status === 'attention').length;
  const parts = [];
  if (ready) parts.push(ready === 1 ? 'One talk is ready to present' : `${ready} talks are ready to present`);
  const preparing = presentations.filter((p) => p.status === 'preparing').length;
  if (preparing) parts.push(preparing === 1 ? 'one is getting ready' : `${preparing} are getting ready`);
  if (attention) parts.push(attention === 1 ? 'one needs attention' : `${attention} need attention`);
  return parts.length ? `${capital(new Intl.ListFormat('en-GB').format(parts))}.` : 'You have no presentations yet.';
}

export function Home() {
  useTitle('Home');
  const { name } = usePerson();
  const { data, error, retry } = useLoad('/home', (d) => whilePreparing(d.presentations));
  if (error) return <Problem error={error} retry={retry} />;
  if (!data) return null;
  const ready = data.presentations.find((p) => p.status === 'ready');
  const preparing = data.presentations.filter((p) => p.status === 'preparing');

  return (
    <>
      <div className="page-head">
        <div className="grow">
          <h1>{greeting()}{name && `, ${name}`}</h1>
          <p>{summary(data.presentations)}</p>
        </div>
        <Link className="btn" to="/presentations">All presentations</Link>
      </div>
      <div className="two-up">
        {ready && <ReadyCard deck={ready} />}
        {preparing.length > 0 && <PreparingCard decks={preparing} />}
        <section className="panel" aria-labelledby="activity">
          <h2 id="activity">Recent activity</h2>
          {data.activity.length === 0 && <p className="quiet">Nothing has happened yet.</p>}
          <ul className="activity">
            {data.activity.map((a) => (
              <li key={a.id}>
                <span className="dot" style={{ background: COLOURS[a.kind] }} />
                <span className="grow">{a.message}</span>
                <span className="quiet small">{capital(when(a.at))}</span>
              </li>
            ))}
          </ul>
        </section>
        <section className="panel" aria-labelledby="last">
          <h2 id="last">From your last talk</h2>
          <LastTalk talk={data.lastTalk} />
        </section>
      </div>
    </>
  );
}

function PreparingCard({ decks }) {
  return (
    <section className="panel" aria-labelledby="preparing">
      <h2 id="preparing" className="status preparing"><span className="dot" />Getting ready</h2>
      {decks.map((deck) => {
        const { label, percent } = progressOf(deck.progress);
        return (
          <div key={deck.id} className="upload">
            <Link className="deck-name" to={`/presentations/${deck.id}`}>{deck.name}</Link>
            <span><span className="grow">{label}</span>{percent !== undefined && <span className="quiet">{percent}%</span>}</span>
            <PreparingBar progress={deck.progress} />
          </div>
        );
      })}
    </section>
  );
}

function LastTalk({ talk }) {
  if (!talk) return <p className="quiet">No talks yet. After your first one, the questions people asked will show here.</p>;
  const { name, startedAt, questions, moved, firstSeconds, asked } = talk;
  const facts = [plural(questions, 'question')];
  if (questions) facts.push(`${moved} answered on another slide`);
  if (firstSeconds) facts.push(`first sound after ${firstSeconds.toFixed(1)} s`);
  return (
    <>
      <p className="quiet">{name}, {when(startedAt)}. {capital(facts.join(', '))}.</p>
      <ul className="activity">
        {asked.map((q) => (
          <li key={q.id}>
            <span className="grow">“{q.question}”</span>
            <span className="quiet small">{q.asker ?? 'You'}, slide {q.slide}</span>
          </li>
        ))}
      </ul>
    </>
  );
}

function ReadyCard({ deck }) {
  const { slide, time, length, part, problem, toggle } = useNarration(deck.id);
  const playing = slide === 1;
  const total = length || deck.firstSeconds;
  return (
    <section className="panel" aria-labelledby="ready">
      <h2 id="ready" className="status ready"><span className="dot" />Ready to present</h2>
      <div className="ready-deck">
        <SlidePicture id={deck.id} />
        <div>
          <Link className="deck-name" to={`/presentations/${deck.id}`}>{deck.name}</Link>
          <p>{describe(deck)}</p>
        </div>
      </div>
      <div className="player">
        <button type="button" className="btn round go" onClick={() => toggle(1)} aria-label={playing ? 'Stop the narration preview' : 'Play the narration of slide 1'}>
          {playing ? <PauseIcon /> : <PlayIcon />}
        </button>
        <span className="bars" aria-hidden="true">
          {(deck.peaks ?? []).map((level, i, all) => (
            <span key={i} style={{ height: `${10 + level * 90}%`, background: playing && i / all.length <= part ? '#18a36b' : '#b7c0d4' }} />
          ))}
        </span>
        <span className="quiet small player-time">{playing ? `${clock(time)} / ${clock(total)}` : 'Slide 1'}</span>
      </div>
      {problem && <p role="alert" className="error">{problem}</p>}
      <Link className="btn go big" to={`/presentations/${deck.id}`}>Open the presentation</Link>
    </section>
  );
}
