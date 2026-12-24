import { useState } from 'react';
import { Link } from 'react-router';
import { useLoad } from '../api.js';
import { describe, plural, progressOf, when, whilePreparing } from '../format.js';
import { useTitle } from '../hooks.js';
import { PreparingBar } from '../parts/Bar.jsx';
import { PlusIcon } from '../parts/Icons.jsx';
import { Problem } from '../parts/Problem.jsx';
import { SlidePicture } from '../parts/SlidePicture.jsx';
import { NewPresentation } from './NewPresentation.jsx';

const FILTERS = [['all', 'All'], ['ready', 'Ready'], ['preparing', 'Getting ready'], ['attention', 'Needs attention']];
const STATUS = { ready: 'Ready', preparing: 'Getting ready', attention: 'Needs attention' };

export function Presentations() {
  useTitle('Presentations');
  const { data, error, retry } = useLoad('/presentations', whilePreparing);
  const [filter, setFilter] = useState('all');
  const [search, setSearch] = useState('');
  const [adding, setAdding] = useState(false);
  if (error) return <Problem error={error} retry={retry} />;
  if (!data) return null;
  const words = search.trim().toLowerCase();
  const shown = data.filter((p) => (filter === 'all' || p.status === filter) && p.name.toLowerCase().includes(words));

  return (
    <>
      <div className="page-head">
        <h1 className="grow">Presentations</h1>
        <input className="search" type="search" placeholder="Search by name" aria-label="Search presentations" value={search} onChange={(e) => setSearch(e.target.value)} />
        <button type="button" className="btn go" onClick={() => setAdding(true)}>New presentation</button>
      </div>
      <div className="chips" role="group" aria-label="Filter">
        {FILTERS.map(([key, label]) => (
          <button key={key} type="button" className="chip" aria-pressed={filter === key} onClick={() => setFilter(key)}>{label}</button>
        ))}
      </div>
      <div className="cards">
        {shown.map((p) => (
          <Link key={p.id} className="card" to={`/presentations/${p.id}`}>
            <SlidePicture id={p.id} empty={!p.slideCount} />
            <span className="card-body">
              <span className={`pill ${p.status}`}><span className="dot" />{STATUS[p.status]}</span>
              <span className="card-name">{p.name}</span>
              {p.status === 'preparing' ? <Preparing deck={p} /> : (
                <>
                  <span className="card-note">{p.statusNote ?? describe(p)}</span>
                  <span className="quiet small">Updated {when(p.updatedAt)}</span>
                </>
              )}
            </span>
          </Link>
        ))}
        <button type="button" className="card-empty" onClick={() => setAdding(true)}>
          {shown.length === 0 && <span>{data.length ? 'Nothing matches.' : 'No presentations yet.'}</span>}
          <span className="plus"><PlusIcon /></span>
          New presentation
        </button>
      </div>
      {adding && <NewPresentation onClose={() => setAdding(false)} />}
    </>
  );
}

function Preparing({ deck }) {
  const { label, percent } = progressOf(deck.progress);
  return (
    <>
      <span>{label}{percent !== undefined && `, ${percent}%`}</span>
      <PreparingBar progress={deck.progress} />
      <span className="quiet small">{plural(deck.documentCount, 'document')}</span>
    </>
  );
}
