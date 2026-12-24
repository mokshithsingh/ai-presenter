import { useEffect, useRef, useState } from 'react';
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from 'react-router';
import { api, useLoad } from '../api.js';
import { useTitle } from '../hooks.js';
import { Brand, GoogleIcon, MailIcon } from '../parts/Icons.jsx';
import { LiveDemo } from '../parts/LiveDemo.jsx';

export const GOOGLE_PROBLEMS = {
  not_invited: 'That Google account isn’t on the invite list. Ask the person who runs Lectern to add you.',
  google_unverified: 'Google hasn’t confirmed that email address, so it can’t be used here.',
  google_mismatch: 'This email is already linked to a different Google account.',
  google_off: 'Google sign-in isn’t set up yet.',
  google: 'Google sign-in didn’t finish. Try again.',
};

export function SignIn({ isNew = false }) {
  useTitle(isNew ? 'Create an account' : 'Sign in');
  const [params] = useSearchParams();
  const me = useLoad('/me');
  const options = useLoad('/auth/options');
  const [asked, setAsked] = useState(null);
  const navigate = useNavigate();
  const from = useLocation().state?.from ?? '/home';
  if (me.data) return <Navigate to={from} replace />;

  return (
    <div className="signin">
      <section className="signin-side">
        <Link className="brand" to="/"><Brand /></Link>
        <div className="signin-pitch">
          <LiveDemo />
          <h2>Upload your slides. Lectern gives the talk.</h2>
          <p>It narrates every slide and answers your audience’s questions live, from your own documents.</p>
        </div>
        <p className="quiet small">Red: listening. Amber: thinking. Green: answering.</p>
      </section>
      <main className="signin-main">
        {asked
          ? <CodeStep asked={asked} setAsked={setAsked} emailMode={options.data?.email} onDone={() => navigate(from, { replace: true })} />
          : <EmailStep isNew={isNew} options={options} onAsked={setAsked} problem={GOOGLE_PROBLEMS[params.get('problem')]} />}
      </main>
    </div>
  );
}

/** `watch` is a viewer's link. With it, people sign in only to watch that talk. */
export function EmailStep({ isNew, watch, options, onAsked, problem }) {
  const [error, setError] = useState(problem);
  const [busy, setBusy] = useState(false);
  const google = options.data?.google;
  const email = options.data?.email;
  const emailWorks = email === 'ready' || email === 'log';

  const submit = async (event) => {
    event.preventDefault();
    const form = Object.fromEntries(new FormData(event.target));
    setBusy(true);
    setError(null);
    try {
      const { resendSeconds } = await api(watch ? `/watch/${watch}/code` : '/auth/code', { method: 'POST', body: form });
      onAsked({ ...form, wait: resendSeconds });
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };

  return (
    <form className="signin-form" onSubmit={submit}>
      <h1>{watch ? 'Sign in to watch' : isNew ? 'Create your account' : 'Sign in'}</h1>
      <p className="quiet">{watch ? 'The presenter asks viewers to sign in. They will see your name and email address, and this opens nothing except the talk.' : isNew ? 'Lectern is invite-only for now. Use the email address you were invited with.' : 'Welcome back. Your presentations are where you left them.'}</p>
      {(error || options.error) && <p role="alert" className="error">{error ?? options.error.message}</p>}
      {google
        ? <a className="btn big google" href={`/api/auth/google/start${watch ? `?watch=${watch}` : ''}`}><GoogleIcon />{isNew ? 'Sign up with Google' : 'Sign in with Google'}</a>
        : <button type="button" className="btn big google" disabled><GoogleIcon />{options.data ? 'Google sign-in isn’t set up yet' : 'Sign in with Google'}</button>}
      <div className="or" aria-hidden="true">or use your email</div>
      {(isNew || watch) && <label>Name<input name="name" type="text" autoComplete="name" maxLength={watch ? 40 : 80} required placeholder={watch ? 'Shown when you ask a question' : 'Shown to your audience as the presenter'} /></label>}
      <label>Email<input name="email" type="email" autoComplete="email" required placeholder="you@example.com" /></label>
      <button className="btn go big" disabled={busy || !emailWorks}>{busy ? 'Sending…' : 'Email me a code'}</button>
      <p className="quiet small">
        {options.data && !emailWorks
          ? 'Lectern can’t send emails right now, so codes are off.'
          : `No password needed. We’ll email you a 6-digit code to ${isNew ? 'confirm your email' : 'sign in'}.`}
      </p>
      {!watch && <p className="quiet">{isNew ? <>Already have an account? <Link to="/login">Sign in</Link></> : <>New here? <Link to="/register">Create an account</Link></>}</p>}
    </form>
  );
}

export function CodeStep({ asked, setAsked, emailMode, watch, onDone }) {
  const input = useRef(null);
  const [code, setCode] = useState('');
  const [state, setState] = useState({ kind: 'typing' });
  const [wait, setWait] = useState(asked.wait);

  useEffect(() => {
    const until = Date.now() + asked.wait * 1000;
    const timer = setInterval(() => setWait(Math.max(0, Math.ceil((until - Date.now()) / 1000))), 500);
    return () => clearInterval(timer);
  }, [asked]);

  const type = async (value) => {
    if (state.kind === 'checking') return;
    const digits = value.replace(/\D/g, '').slice(0, 6);
    setCode(digits);
    if (digits.length < 6) { setState({ kind: 'typing' }); return; }
    setState({ kind: 'checking' });
    try {
      await api(watch ? `/watch/${watch}/verify` : '/auth/verify', { method: 'POST', body: { code: digits } });
      onDone();
    } catch (err) {
      setState({ kind: 'wrong', message: err.message });
      setCode('');
      input.current?.focus();
    }
  };

  const resend = async () => {
    try {
      const { resendSeconds } = await api(watch ? `/watch/${watch}/code` : '/auth/code', { method: 'POST', body: { email: asked.email, name: asked.name } });
      setCode('');
      setState({ kind: 'typing' });
      setAsked({ ...asked, wait: resendSeconds });
    } catch (err) {
      setState({ kind: 'wrong', message: err.message });
      if (err.details.wait) setAsked({ ...asked, wait: err.details.wait });
    }
  };

  return (
    <div className="signin-form">
      <button type="button" className="link" onClick={() => setAsked(null)}>← Use a different email</button>
      <span className="mail"><MailIcon /></span>
      <h1>{emailMode === 'log' ? 'Check the server log' : 'Check your email'}</h1>
      <p className="quiet">
        {emailMode === 'log'
          ? <>Email isn’t set up yet, so {watch ? 'the code' : <>if <strong>{asked.email}</strong> is invited, its code</>} is in Lectern’s log. It works for 10 minutes.</>
          : <>{watch ? <>A 6-digit code is on its way to <strong>{asked.email}</strong>.</> : <>If <strong>{asked.email}</strong> is invited, a 6-digit code is on its way.</>} It works for 10 minutes.</>}
      </p>
      <div className={`code ${state.kind}`} key={state.message}>
        <input ref={input} aria-label="6-digit code" inputMode="numeric" autoComplete="one-time-code" autoFocus value={code} onChange={(e) => type(e.target.value)} aria-invalid={state.kind === 'wrong'} aria-describedby="code-message" />
        {Array.from({ length: 6 }, (_, i) => (
          <span key={i} aria-hidden="true" className={i === code.length ? 'next' : i < code.length ? 'filled' : undefined}>{code[i]}</span>
        ))}
      </div>
      <p id="code-message" role="alert" className="error code-message">{state.message}</p>
      <p className="quiet">
        {emailMode !== 'log' && 'Didn’t get it? Check your spam folder. '}
        {wait > 0 ? `You can ask for a new code in ${wait} s.` : <button type="button" className="link" onClick={resend}>Send a new code</button>}
      </p>
    </div>
  );
}
