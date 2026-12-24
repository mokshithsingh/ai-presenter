import { useClock } from '../hooks.js';
import { SampleSlide } from './SampleSlide.jsx';

const LOOP = 18;
const PHASES = [
  { key: 'narrate', from: 0, to: 4, label: 'Presenting', lamp: 'Presenting', color: '#7ee0b5', ring: 'rgba(126,224,181,.3)', loud: 0.55 },
  { key: 'listen', from: 4, to: 6.5, label: 'Viewer asks', lamp: 'Listening', color: '#ff6b6b', ring: 'rgba(255,107,107,.3)', loud: 0.9 },
  { key: 'think', from: 6.5, to: 8, label: 'Thinking', lamp: 'Thinking', color: '#ffb547', ring: 'rgba(255,181,71,.3)', loud: 0.12 },
  { key: 'answer', from: 8, to: 13.5, label: 'Answering', lamp: 'Answering', color: '#7ee0b5', ring: 'rgba(126,224,181,.3)', loud: 0.7 },
  { key: 'more', from: 13.5, to: 15.5, label: 'Any more?', lamp: 'Your turn', color: '#f2f4fa', ring: 'rgba(238,241,245,.22)', loud: 0.35 },
  { key: 'resume', from: 15.5, to: 18, label: 'Back to the talk', lamp: 'Presenting', color: '#7ee0b5', ring: 'rgba(126,224,181,.3)', loud: 0.55 },
];
const QUESTION = 'Can it answer from our own documents?';
const CAPTIONS = {
  narrate: { text: 'First it reads every slide and document, then writes the talk and records it.', rate: 4.2, from: 0, soft: true },
  answer: { text: 'Yes. It searches your documents, picks the slide that fits, and answers out loud.', rate: 3.4, from: 0.2 },
  more: { text: 'Any more questions?', rate: 6, from: 0.1 },
  resume: { text: 'Next, here is how a talk runs live.', rate: 4, from: 0.6, soft: true },
};

/** An 18-second loop of what viewers see during a talk. */
export function LiveDemo({ timeline = false }) {
  const t = useClock(10.2) % LOOP;
  const phase = PHASES.find((p) => t < p.to) ?? PHASES[0];
  const { key } = phase;
  const into = t - phase.from;
  const onAnswerSlide = (key === 'think' && into > 0.7) || key === 'answer' || key === 'more';
  const switching = (key === 'think' && into > 0.55 && into < 0.85) || (key === 'resume' && into < 0.25);
  const signShown = (key === 'think' && into > 0.7) || (key === 'answer' && into < 2.5) || (key === 'resume' && into < 2.2);
  const questionShown = key === 'listen' || key === 'think' || (key === 'answer' && into < 1.5);
  const caption = CAPTIONS[key];
  const progress = key === 'narrate' ? 20 + into * 4 : key === 'resume' ? 22 + into * 4 : 36;

  return (
    <div className="demo" role="img" aria-label="Demo of a talk: a viewer asks a question, the slide changes, and Lectern answers and then goes back to the talk.">
      <div className="demo-screen" aria-hidden="true">
        <div className="demo-slide" style={{ opacity: switching ? 0.25 : 1 }}>
          {onAnswerSlide ? <SampleSlide kind="cards" title="Answers come from your documents" /> : <SampleSlide kind="flow" title="How Lectern prepares a talk" />}
        </div>
        {signShown && <div className="demo-sign">{key === 'resume' ? 'Back to slide 3, where we left off' : 'Jumped to slide 6 to answer'}</div>}
        {questionShown && (
          <div className="demo-question">
            <span>{key === 'listen' ? 'A viewer is asking' : 'Question'}</span>
            <strong>{key === 'listen' ? QUESTION.slice(0, Math.floor(into * 22)) : QUESTION}</strong>
          </div>
        )}
        {caption && (
          <div className="demo-caption">
            <p className={caption.soft ? 'soft' : undefined}>
              {caption.text.split(' ').map((word, i) => <span key={i} style={{ opacity: (into - caption.from) * caption.rate > i ? 1 : 0.45 }}>{word} </span>)}
            </p>
          </div>
        )}
        <div className="demo-lamp">
          <span className="demo-light" style={{ background: phase.color, boxShadow: `0 0 0 ${0.4 + Math.abs(Math.sin(t * 4)) * 0.8 * phase.loud}cqw ${phase.ring}` }} />
          <span className="demo-wave">
            {Array.from({ length: 14 }, (_, i) => {
              const level = Math.abs(Math.sin(t * 7 + i * 0.9) * 0.6 + Math.sin(t * 13 + i * 2.1) * 0.4);
              return <span key={i} style={{ height: `${18 + level * 82 * phase.loud}%`, background: phase.color }} />;
            })}
          </span>
          <span>{phase.lamp}</span>
        </div>
        <div className="demo-progress"><span style={{ width: `${progress}%` }} /></div>
      </div>
      {timeline && (
        <div className="demo-timeline" aria-hidden="true">
          <span className="demo-head" style={{ left: `${(t / LOOP) * 100}%` }} />
          {PHASES.map((p) => (
            <span key={p.key} className={p === phase ? 'on' : undefined} style={{ flex: p.to - p.from }}><i style={{ background: p.color }} />{p.label}</span>
          ))}
        </div>
      )}
    </div>
  );
}
