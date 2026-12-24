import { useEffect, useRef } from 'react';
import { ArrowIcon } from '../parts/Icons.jsx';
import { SlidePicture } from '../parts/SlidePicture.jsx';

const LAMPS = { listening: 'Listening', thinking: 'Thinking', answering: 'Answering', questions: 'Your turn' };

/** The slide with everything drawn over it. The presenter and the viewers see the same. */
export function Screen({ base, slides, state, isMine = false }) {
  const { phase, slide, part, caption, question, sign, notice, asker } = state;
  const asking = phase === 'thinking' || phase === 'answering';
  const lamp = phase === 'listening' && asker && !isMine ? `${asker} is asking` : LAMPS[phase];
  return (
    <>
      <SlidePicture key={slide} base={base} n={slide} title={`Slide ${slide}: ${slides[slide - 1].title}`} />
      {(phase === 'presenting' || phase === 'paused') && <div className="talk-progress"><span style={{ width: `${part * 100}%` }} /></div>}
      {phase === 'paused' && <div className="talk-sign dark">Paused</div>}
      {sign && phase !== 'paused' && <div className={`talk-sign ${sign.kind}`} role="status"><ArrowIcon />{sign.text}</div>}
      <div className={`talk-words ${lamp ? 'beside-lamp' : ''}`}>
        {asking && question && <p className="talk-question">{(isMine ? 'You' : asker) ?? 'Question'}: “{question}”</p>}
        {caption && <p className="talk-caption">{caption}</p>}
        {notice && <p className="talk-notice" role="status">{notice}</p>}
        {phase === 'questions' && !notice && <p className="talk-question">Any more questions? Hold Space to ask, or say “no” and the talk carries on.</p>}
      </div>
      {lamp && (
        <div className={`talk-lamp ${phase}`} role="status">
          <span className="talk-light" />
          <span className="talk-wave" aria-hidden="true">{Array.from({ length: 12 }, (_, i) => <i key={i} style={{ animationDelay: `${-((i * 0.37) % 0.9)}s` }} />)}</span>
          <span className="talk-lamp-name">{lamp}</span>
        </div>
      )}
    </>
  );
}

export function AskButton({ talk, on, disabled, children }) {
  const hold = (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId); // so that letting go anywhere counts
    talk.holdStart();
  };
  return (
    <button type="button" className={`talk-ask ${on ? 'on' : ''}`} disabled={disabled} onPointerDown={hold} onPointerUp={() => talk.holdEnd()} onPointerCancel={() => talk.holdEnd()} onContextMenu={(e) => e.preventDefault()}>
      <span className="talk-light" />{children}
    </button>
  );
}

/** Space asks while it is held, wherever the focus is. `keys` are other keys and what they do. */
export function useHoldToAsk(talk, active, keys) {
  const actions = useRef(keys);
  useEffect(() => { actions.current = keys; });
  useEffect(() => {
    if (!active) return undefined;
    const typing = (event) => event.target.matches('input:not([type=checkbox])');
    const down = (event) => {
      if (typing(event) || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.code === 'Space') { event.preventDefault(); if (!event.repeat) talk.holdStart(); return; }
      if (!event.repeat) actions.current[event.key.length === 1 ? event.key.toLowerCase() : event.key]?.();
    };
    const up = (event) => {
      if (event.code !== 'Space' || typing(event)) return;
      event.preventDefault(); // or it would also press the button that has the focus
      talk.holdEnd();
    };
    const away = () => talk.holdEnd();
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    window.addEventListener('blur', away);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', away);
    };
  }, [talk, active]);
}
