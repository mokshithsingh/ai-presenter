export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

export const minutes = (seconds) => `${(seconds / 60).toFixed(1)} min`;

export function clock(seconds) {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export const timeOf = (value) => new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });

export function when(value) {
  const date = new Date(value);
  const startOf = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((startOf(new Date()) - startOf(date)) / 86_400_000);
  if (days <= 0) return `today, ${timeOf(date)}`;
  if (days === 1) return 'yesterday';
  const year = date.getFullYear() === new Date().getFullYear() ? undefined : 'numeric';
  return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year });
}

export const capital = (text) => text[0].toUpperCase() + text.slice(1);

export function describe({ slideCount, seconds, documentCount }) {
  return `${plural(slideCount, 'slide')}, ${minutes(seconds)}, ${plural(documentCount, 'document')}`;
}

// How much of the whole preparation each step is, going by how long they took for a 14-slide deck.
const STEPS = {
  fetch: ['Sending the files to the laptop', 0.02],
  render: ['Turning the deck into pictures', 0.03],
  describe: ['Looking at the slides', 0.26],
  index: ['Reading the documents', 0.11],
  scripts: ['Writing the talk', 0.34],
  export: ['Writing the talk', 0.02],
  narrate: ['Recording the narration', 0.18],
  send: ['Putting it online', 0.04],
};
const WAITS = {
  laptop: 'Waiting for the presenter’s laptop',
  talk: 'Waiting for a talk to end',
  turn: 'Waiting for its turn',
};

/** What a presentation that is being prepared is doing: { label, percent }. Without a percentage it is waiting. */
export function progressOf({ step, part = 0, waitingFor } = {}) {
  if (waitingFor) return { label: WAITS[waitingFor] };
  if (!STEPS[step]) return { label: 'Starting', percent: 0 };
  let before = 0;
  for (const [key, [label, share]] of Object.entries(STEPS)) {
    if (key === step) return { label, percent: Math.floor((before + share * part) * 100) };
    before += share;
  }
  return null;
}

/** For useLoad: look again soon while something is being prepared. */
export const whilePreparing = (decks) => ([decks].flat().some((d) => d.status === 'preparing') ? 2500 : 0);
