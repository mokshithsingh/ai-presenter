import { Link } from 'react-router';
import { useTitle } from '../hooks.js';

export function NotFound() {
  useTitle('Page not found');
  return (
    <main className="page-alone">
      <h1>This page doesn’t exist</h1>
      <p><Link to="/home">Go to Home</Link></p>
    </main>
  );
}
