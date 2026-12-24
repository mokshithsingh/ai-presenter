import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { api, sendFile } from '../api.js';
import { Bar } from '../parts/Bar.jsx';
import { Dialog } from '../parts/Dialog.jsx';
import { DECK_TYPES, DOCUMENT_TYPES, Drop, FileIcon, sort } from '../parts/Drop.jsx';

const nameFrom = (file) => file.name.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ').trim();

export function NewPresentation({ onClose }) {
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [deck, setDeck] = useState(null);
  const [documents, setDocuments] = useState([]);
  const [problem, setProblem] = useState(null);
  const [parts, setParts] = useState(null); // how much of each file has arrived, once uploading
  const upload = useRef(null);
  useEffect(() => () => upload.current?.abort(), []);

  const pick = (list, types, use) => {
    const { good, problem: why } = sort(list, types);
    setProblem(why);
    if (good.length) use(good);
  };

  const start = async (event) => {
    event.preventDefault();
    if (!deck) { setProblem('Choose your slides first.'); return; }
    setProblem(null);
    const files = [deck, ...documents];
    setParts(files.map(() => 0));
    upload.current = new AbortController();
    const { signal } = upload.current;
    let id;
    try {
      ({ id } = await api('/presentations', { method: 'POST', body: { name: name.trim() || nameFrom(deck) } }));
      for (const [i, file] of files.entries()) {
        const onProgress = (part) => setParts((all) => all.map((p, j) => (i === j ? part : p)));
        await sendFile(`/presentations/${id}/${i ? 'documents' : 'deck'}`, file, { onProgress, signal });
        onProgress(1);
      }
      await api(`/presentations/${id}/prepare`, { method: 'POST' });
      navigate(`/presentations/${id}`);
    } catch (err) {
      if (id) api(`/presentations/${id}`, { method: 'DELETE' }).catch(() => {});
      if (signal.aborted) return;
      setProblem(err.message);
      setParts(null);
    }
  };

  if (parts) {
    return (
      <Dialog title="Uploading" onClose={onClose}>
        <ul className="stack">
          {[deck, ...documents].map((file, i) => {
            const percent = Math.floor(parts[i] * 100);
            return (
              <li key={i} className="upload">
                <span><span className="grow">{file.name}</span><span className={percent === 100 ? 'ready' : 'quiet'}>{percent === 100 ? 'Uploaded' : `${percent}%`}</span></span>
                <Bar percent={percent} label={file.name} done={percent === 100} />
              </li>
            );
          })}
        </ul>
        <div className="actions end"><button type="button" className="btn" onClick={onClose}>Cancel</button></div>
      </Dialog>
    );
  }

  return (
    <Dialog title="New presentation" onClose={onClose}>
      <form className="stack" onSubmit={start}>
        <label>Name<input type="text" value={name} maxLength={120} placeholder={deck ? nameFrom(deck) : 'What the talk is called'} onChange={(e) => setName(e.target.value)} /></label>
        <Drop types={DECK_TYPES} button={deck ? 'Change' : 'Choose file'} onFiles={(list) => pick(list, DECK_TYPES, ([file]) => setDeck(file))}>
          <FileIcon name={deck?.name ?? '.PDF'} />
          <span className="grow">{deck ? <strong>{deck.name}</strong> : 'Drop your slides (PDF or PowerPoint)'}</span>
        </Drop>
        <Drop types={DOCUMENT_TYPES} multiple button={documents.length ? 'Add more' : 'Choose files'} onFiles={(list) => pick(list, DOCUMENT_TYPES, (good) => setDocuments((all) => [...all, ...good]))}>
          <FileIcon name=".DOCX" />
          <span className="grow">Drop documents to answer from (optional)</span>
          {documents.length > 0 && (
            <ul className="picked">
              {documents.map((file, i) => (
                <li key={i}><span className="grow">{file.name}</span><button type="button" className="link small" aria-label={`Remove ${file.name}`} onClick={() => setDocuments((all) => all.filter((_, j) => i !== j))}>Remove</button></li>
              ))}
            </ul>
          )}
        </Drop>
        <p className="quiet small">Lectern reads everything, writes the talk and records the narration. This takes several minutes. Once the upload is done, you can close the page.</p>
        {problem && <p role="alert" className="error">{problem}</p>}
        <div className="actions end">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn go">Start preparing</button>
        </div>
      </form>
    </Dialog>
  );
}
