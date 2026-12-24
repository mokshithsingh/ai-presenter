import { useCallback, useEffect, useRef, useState } from 'react';

export function useTitle(title) {
  useEffect(() => { document.title = title ? `${title} · Lectern` : 'Lectern'; }, [title]);
}

/** Seconds since the page opened, about 20 times a second. Holds at `still` for people who prefer no motion. */
export function useClock(still) {
  const [t, setT] = useState(still);
  useEffect(() => {
    const quiet = window.matchMedia('(prefers-reduced-motion: reduce)');
    let frame = 0;
    const run = () => {
      cancelAnimationFrame(frame);
      if (quiet.matches) { setT(still); return; }
      const start = performance.now();
      let last = 0;
      const tick = (now) => {
        if (now - last > 50) { last = now; setT(Math.max(0, now - start) / 1000); }
        frame = requestAnimationFrame(tick);
      };
      frame = requestAnimationFrame(tick);
    };
    run();
    quiet.addEventListener('change', run);
    return () => { cancelAnimationFrame(frame); quiet.removeEventListener('change', run); };
  }, [still]);
  return t;
}

/** Plays one slide's narration at a time. */
export function useNarration(presentationId) {
  const audio = useRef(null);
  const [state, setState] = useState({ slide: 0, time: 0, length: 0, problem: null });

  const stop = useCallback(() => {
    audio.current?.pause();
    audio.current = null;
    setState({ slide: 0, time: 0, length: 0, problem: null });
  }, []);
  useEffect(() => stop, [stop, presentationId]);

  // The browser reports the time only 4 times a second, so the bar asks for itself.
  const { slide } = state;
  useEffect(() => {
    if (!slide) return undefined;
    const timer = setInterval(() => {
      const a = audio.current;
      if (a) setState((s) => ({ ...s, time: a.currentTime, length: a.duration || 0 }));
    }, 80);
    return () => clearInterval(timer);
  }, [slide]);

  const toggle = useCallback((n) => {
    const wasPlaying = audio.current && slide === n;
    stop();
    if (wasPlaying) return;
    const a = new Audio(`/api/presentations/${presentationId}/slides/${n}/audio`);
    audio.current = a;
    const fail = () => {
      if (audio.current !== a) return;
      stop();
      setState((s) => ({ ...s, problem: 'The narration couldn’t be played.' }));
    };
    a.onended = () => audio.current === a && stop();
    a.onerror = fail;
    setState({ slide: n, time: 0, length: 0, problem: null });
    a.play().catch(fail);
  }, [presentationId, slide, stop]);

  return { ...state, part: state.length ? state.time / state.length : 0, toggle };
}
