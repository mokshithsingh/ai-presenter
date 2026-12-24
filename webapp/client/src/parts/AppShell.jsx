import { createContext, useContext, useState } from 'react';
import { Navigate, NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import { api, useLoad } from '../api.js';
import { HomeIcon, Lights, ScreenIcon, VoiceIcon } from './Icons.jsx';
import { Problem } from './Problem.jsx';

const Person = createContext(null);
export const usePerson = () => useContext(Person);

/** The menu around every signed-in page. Sends people who are not signed in to the sign-in page. */
export function AppShell() {
  const { data, error, retry } = useLoad('/me');
  const [renamed, setRenamed] = useState(null);
  const navigate = useNavigate();
  const location = useLocation();
  const person = renamed ?? data;

  if (error?.status === 401) return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  if (error) return <div className="page-alone"><Problem error={error} retry={retry} /></div>;
  if (!person) return null;

  const signOut = async () => {
    await api('/auth/signout', { method: 'POST' }).catch(() => {});
    navigate('/login');
  };

  return (
    <Person value={person}>
      <div className="shell">
        <nav className="menu" aria-label="Main">
          <NavLink className="menu-brand" to="/home"><Lights size={10} /><span>Lectern</span></NavLink>
          <NavLink className="menu-link" to="/home"><HomeIcon />Home</NavLink>
          <NavLink className="menu-link" to="/presentations"><ScreenIcon />Presentations</NavLink>
          <NavLink className="menu-link" to="/voice"><VoiceIcon />My voice</NavLink>
          <span className="grow" />
          <div className="menu-person">
            {person.name ? <span className="menu-name">{person.name}</span> : <NameForm onSaved={setRenamed} />}
            <button type="button" className="link small" onClick={signOut}>Sign out</button>
          </div>
        </nav>
        <main className="main"><div className="main-inner"><Outlet /></div></main>
      </div>
    </Person>
  );
}

function NameForm({ onSaved }) {
  const [problem, setProblem] = useState(null);
  const save = async (event) => {
    event.preventDefault();
    try {
      onSaved(await api('/me', { method: 'PATCH', body: { name: new FormData(event.target).get('name') } }));
    } catch (err) { setProblem(err.message); }
  };
  return (
    <form className="name-form" onSubmit={save}>
      <label>Your name<input name="name" type="text" autoComplete="name" maxLength={80} required /></label>
      {problem && <p role="alert" className="error small">{problem}</p>}
      <button className="btn compact">Save name</button>
    </form>
  );
}
