import { useRef, useState } from 'react';

export const DECK_TYPES = '.pdf,.pptx,.ppt,.odp,.key';
export const DOCUMENT_TYPES = '.pdf,.docx,.doc,.odt,.rtf,.pptx,.ppt,.odp,.xlsx,.xls,.ods,.csv,.tsv,.json,.jsonl,.xml,.yaml,.yml,.html,.htm,.epub,.ipynb,.md,.markdown,.txt,.rst,.text,.png,.jpg,.jpeg,.webp,.gif,.bmp,.tif,.tiff';
const MAX_MB = 250;

/** Splits files into the ones Lectern takes and a sentence about the others. */
export function sort(list, types) {
  const allowed = types.split(',');
  const good = []; const bad = [];
  for (const file of list) {
    const type = `.${file.name.split('.').pop().toLowerCase()}`;
    if (!allowed.includes(type)) bad.push(`${file.name} is a kind of file that can’t be used here.`);
    else if (file.size > MAX_MB * 1024 * 1024) bad.push(`${file.name} is larger than ${MAX_MB} MB.`);
    else if (!file.size) bad.push(`${file.name} is empty.`);
    else good.push(file);
  }
  return { good, problem: bad.join(' ') || null };
}

/** A place to drop files, with a button that opens the file picker. */
export function Drop({ types, multiple, onFiles, button, disabled, children }) {
  const input = useRef(null);
  const [over, setOver] = useState(false);
  const take = (list) => { if (list.length && !disabled) onFiles([...list].slice(0, multiple ? undefined : 1)); };
  return (
    <div
      className={over ? 'drop over' : 'drop'}
      onDragOver={(e) => { e.preventDefault(); setOver(true); }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setOver(false); }}
      onDrop={(e) => { e.preventDefault(); setOver(false); take(e.dataTransfer.files); }}
    >
      {children}
      <input ref={input} type="file" hidden accept={types} multiple={multiple} onChange={(e) => { take(e.target.files); e.target.value = ''; }} />
      <button type="button" className="btn" disabled={disabled} onClick={() => input.current.click()}>{button}</button>
    </div>
  );
}

const KINDS = { PDF: '#d6336c', DOCX: '#6e56cf', PPTX: '#b77400', XLSX: '#0e7a4c' };

export function FileIcon({ name }) {
  const kind = name.includes('.') ? name.split('.').pop().toUpperCase() : 'FILE';
  return <span className="file" style={{ background: KINDS[kind] ?? '#4f5b73' }} aria-hidden="true">{kind.slice(0, 4)}</span>;
}
