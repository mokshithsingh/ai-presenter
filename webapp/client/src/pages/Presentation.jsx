import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { api, sendFile, useLoad } from '../api.js';
import { plural, progressOf, whilePreparing } from '../format.js';
import { useNarration, useTitle } from '../hooks.js';
import { Bar, PreparingBar } from '../parts/Bar.jsx';
import { Dialog } from '../parts/Dialog.jsx';
import { DOCUMENT_TYPES, Drop, FileIcon, sort } from '../parts/Drop.jsx';
import { PauseIcon, PlayIcon } from '../parts/Icons.jsx';
import { Problem } from '../parts/Problem.jsx';
import { SlidePicture } from '../parts/SlidePicture.jsx';

const TABS = [['slides', 'Slides'], ['documents', 'Documents'], ['try', 'Try a question']];
const STATUS = { ready: 'Ready to present', preparing: 'Getting ready', attention: 'Needs attention' };

const COMMAND = window.location.hostname === 'localhost' ? 'bash presenter.sh' : 'bash presenter.sh on';

export function Presentation() {
  const { id } = useParams();
  const { data: deck, error, retry, reload } = useLoad(`/presentations/${id}`, whilePreparing);
  const navigate = useNavigate();
  const narration = useNarration(id);
  const [tab, setTab] = useState('slides');
  const [asking, setAsking] = useState(false);
  const act = useAction(reload);
  useTitle(deck?.name);
  if (error) return <><Back /><Problem error={error.status === 404 ? { message: 'This presentation doesn’t exist, or it isn’t yours.' } : error} retry={error.status === 404 ? null : retry} /></>;
  if (!deck) return null;
  const ready = deck.status === 'ready';
  const at = `/presentations/${id}`;
  const unread = deck.documents.some((d) => d.state === 'new');

  const moveTab = (event) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
    if (!step) return;
    const next = TABS[(TABS.findIndex(([key]) => key === tab) + step + TABS.length) % TABS.length][0];
    setTab(next);
    document.getElementById(`tab-${next}`).focus();
  };

  return (
    <>
      <Back />
      <div className="deck-head">
        <div className="deck-cover">
          <SlidePicture id={id} n={narration.slide || 1} empty={!deck.slideCount} />
          {narration.slide > 0 && <span className="now-playing"><span className="dot" />Slide {narration.slide}</span>}
        </div>
        <div className="deck-facts">
          <span className={`status ${deck.status}`}><span className="dot" />{STATUS[deck.status]}</span>
          <h1 className="deck-title">{deck.name}</h1>
          {deck.statusNote && <p className="deck-note">{deck.statusNote}</p>}
          {deck.status === 'preparing' && <Preparing progress={deck.progress} />}
          <div className="facts">
            {deck.slideCount > 0 && (
              <>
                <span><strong>{deck.slideCount}</strong> {deck.slideCount === 1 ? 'slide' : 'slides'}</span>
                <span><strong>{(deck.seconds / 60).toFixed(1)}</strong> min of narration</span>
              </>
            )}
            <span><strong>{deck.documentCount}</strong> {deck.documentCount === 1 ? 'document' : 'documents'}</span>
          </div>
          <div className="actions">
            {ready && <Link className="btn go big" to={`/presentations/${id}/talk`}>Start the talk</Link>}
            {deck.own && deck.status === 'attention' && <button type="button" className="btn go big" disabled={act.busy} onClick={() => act.run(() => api(`${at}/prepare`, { method: 'POST' }))}>Try again</button>}
            {deck.own && <button type="button" className="btn big danger" onClick={() => setAsking(true)}>Delete</button>}
          </div>
          {act.problem && <p role="alert" className="error">{act.problem}</p>}
          {deck.recordingVoice && <p role="status" className="small"><Link to="/voice">Recording it in your voice</Link>. Until that is done, it speaks in another one.</p>}
          {ready && <p className="quiet small">The next page has a link for viewers. Each talk gets its own.</p>}
        </div>
      </div>

      <div role="tablist" aria-label="Presentation sections" className="tabs" onKeyDown={moveTab}>
        {TABS.map(([key, label]) => (
          <button key={key} id={`tab-${key}`} type="button" role="tab" aria-selected={tab === key} aria-controls="tab-panel" tabIndex={tab === key ? 0 : -1} onClick={() => setTab(key)}>{label}</button>
        ))}
      </div>
      <div id="tab-panel" role="tabpanel" aria-labelledby={`tab-${tab}`}>
        {narration.problem && <p role="alert" className="error">{narration.problem}</p>}
        {tab === 'slides' && (deck.slideCount ? <Slides deck={deck} narration={narration} /> : <p className="quiet">The slides show here once the presentation is ready.</p>)}
        {tab === 'documents' && <Documents deck={deck} unread={unread} act={act} reload={reload} />}
        {tab === 'try' && <p className="quiet">For now, start the talk and type your question in the box beside the slides.</p>}
      </div>
      {asking && (
        <Confirm title={`Delete ${deck.name}?`} yes="Delete presentation" onClose={() => setAsking(false)}
          onYes={async () => { await api(at, { method: 'DELETE' }); navigate('/presentations', { replace: true }); }}>
          Its slides, narration, documents and the log of its talks are removed for good.
        </Confirm>
      )}
    </>
  );
}

/** Runs one thing at a time, then loads the page's data again. */
function useAction(after) {
  const [state, setState] = useState({ busy: false, problem: null });
  const run = async (work) => {
    setState({ busy: true, problem: null });
    try {
      await work();
      setState({ busy: false, problem: null });
    } catch (err) { setState({ busy: false, problem: err.message }); }
    after();
  };
  return { ...state, run };
}

function Confirm({ title, yes, onYes, onClose, children }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState(null);
  const go = async () => {
    setBusy(true);
    try { await onYes(); } catch (err) { setProblem(err.message); setBusy(false); }
  };
  return (
    <Dialog small title={title} onClose={() => busy || onClose()}>
      <p>{children}</p>
      {problem && <p role="alert" className="error">{problem}</p>}
      <div className="actions end">
        <button type="button" className="btn" disabled={busy} onClick={onClose}>Keep it</button>
        <button type="button" className="btn stop" disabled={busy} onClick={go}>{busy ? 'Deleting…' : yes}</button>
      </div>
    </Dialog>
  );
}

function Preparing({ progress }) {
  const { label, percent } = progressOf(progress);
  return (
    <div className="upload">
      <span aria-live="polite"><span className="grow">{label}</span>{percent !== undefined && <span className="quiet">{percent}%</span>}</span>
      <PreparingBar progress={progress} />
      {progress.waitingFor === 'laptop' && <p className="quiet small">The laptop that runs the presenter has to be on and awake. If it is, run <code>{COMMAND}</code> there in the webapp folder. It starts by itself then.</p>}
    </div>
  );
}

const Back = () => <Link className="back" to="/presentations">All presentations</Link>;

function Slides({ deck, narration }) {
  return (
    <ol className="slides">
      {deck.slides.map(({ n, title, seconds }) => {
        const playing = narration.slide === n;
        return (
          <li key={n} className={playing ? 'playing' : undefined}>
            <div className="slide-frame">
              <SlidePicture id={deck.id} n={n} title={`Slide ${n}: ${title}`} />
              <span className="slide-progress" style={{ width: playing ? `${narration.part * 100}%` : 0 }} />
            </div>
            <div className="slide-row">
              <button type="button" className="btn round small-round" disabled={!seconds} onClick={() => narration.toggle(n)} aria-label={`${playing ? 'Stop' : 'Play'} the narration of slide ${n}`}>
                {playing ? <PauseIcon size={13} /> : <PlayIcon size={13} />}
              </button>
              <span className="slide-title" title={title}><strong>{n}</strong> {title}</span>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

const NOTES = { new: 'Not read yet', empty: 'Nothing could be read from this file' };

function Documents({ deck, unread, act, reload }) {
  const [deleting, setDeleting] = useState(null);
  const [sending, setSending] = useState(null);
  const at = `/presentations/${deck.id}`;
  const canChange = deck.own && deck.status !== 'preparing' && !act.busy;

  const add = (list) => {
    const { good, problem } = sort(list, DOCUMENT_TYPES);
    act.run(async () => {
      try {
        for (const file of good) {
          setSending({ name: file.name, percent: 0 });
          await sendFile(`${at}/documents`, file, { onProgress: (part) => setSending({ name: file.name, percent: Math.floor(part * 100) }) });
        }
      } finally { setSending(null); }
      if (good.length) await api(`${at}/prepare`, { method: 'POST' });
      if (problem) throw new Error(problem);
    });
  };

  return (
    <div className="stack">
      {deck.documents.length === 0 && <p className="quiet">This presentation has no documents. It answers from its slides only.</p>}
      {deck.documents.length > 0 && (
        <ul className="documents">
          {deck.documents.map((d) => (
            <li key={d.id}>
              <FileIcon name={d.filename} />
              <span className="grow document-name"><strong>{d.filename}</strong><span className={`small ${d.state === 'empty' ? 'error' : 'quiet'}`}>{NOTES[d.state] ?? (d.pages && plural(d.pages, 'page'))}</span></span>
              <a className="btn" href={`/api${at}/documents/${d.id}`} target="_blank" rel="noreferrer">Open</a>
              {deck.own && <button type="button" className="btn danger" disabled={!canChange} aria-label={`Delete ${d.filename}`} onClick={() => setDeleting(d)}>Delete</button>}
            </li>
          ))}
        </ul>
      )}
      {sending && <div className="upload"><span><span className="grow">{sending.name}</span><span className="quiet">{sending.percent}%</span></span><Bar percent={sending.percent} label={sending.name} /></div>}
      {!deck.own && <p className="quiet small">Lectern answers questions from these. This deck was prepared on the laptop, so its documents are changed there too.</p>}
      {deck.own && (
        <>
          <Drop types={DOCUMENT_TYPES} multiple button="Upload documents" disabled={!canChange} onFiles={add}><span className="grow">Drop more documents here</span></Drop>
          {unread && canChange && <button type="button" className="btn" onClick={() => act.run(() => api(`${at}/prepare`, { method: 'POST' }))}>Read the new documents</button>}
          <p className="quiet small">Lectern answers questions from these. After a change it reads them again on the presenter’s laptop. The slides and the narration stay the same.</p>
        </>
      )}
      {deleting && (
        <Confirm title={`Delete ${deleting.filename}?`} yes="Delete document" onClose={() => setDeleting(null)}
          onYes={async () => { await api(`${at}/documents/${deleting.id}`, { method: 'DELETE' }); setDeleting(null); reload(); }}>
          Lectern stops answering from it. This can’t be undone, but you can upload it again later.
        </Confirm>
      )}
    </div>
  );
}
