import { randomInt, randomUUID } from 'node:crypto';

const BUSY = ['listening', 'thinking', 'answering'];
const PROBLEM = /^(Didn't|Couldn't|Still)/;
const MAX_VIEWERS = 200;
const MAX_BEHIND = 8 * 1024 * 1024; // a viewer this far behind is dropped, so that it can't fill the memory
const MAX_PIECE = 64 * 1024;
const LISTEN_MS = 35_000; // a little longer than the 30 seconds present.py keeps
const OFFER_MS = 20_000;
const AWAY_MS = 8_000; // somebody who is back sooner, after a reload or a bad connection, never left
const MAX_MEMBERS = 1000;
const MAX_ACTIONS = 30; // what one viewer can do in 10 seconds; each one is told to everybody
const ACTIONS_MS = 10_000;
const GUEST_QIDS = 2 ** 31; // the talk page numbers its own questions below this

/**
 * The people watching one talk, and whose turn it is to ask.
 *
 * The talk page decides what happens: it sends a `view` of what it shows, and viewers follow. The floor
 * is the question being asked or answered now, and only one person has it. Everybody else waits in line,
 * except the presenter, who can always take over.
 */
export function createRoom({ toHost, ask, listenMs = LISTEN_MS, offerMs = OFFER_MS, awayMs = AWAY_MS }) {
  const viewers = new Map(); // id -> { id, socket, name, email, member }
  let members = []; // everybody who joined: { id, key, name, email, joinedAt, leftAt, open, timer }
  let view = { phase: 'waiting', slide: 1 };
  let viewAt = Date.now();
  let ready = false;
  let hosted = false;
  let floor = null; // { viewer (null for the presenter), stage: offered, listening or thinking, qid, timer }
  let line = []; // { viewer, text }
  let nextQid = GUEST_QIDS + randomInt(2 ** 30);

  const isBusy = () => BUSY.includes(view.phase);
  const publicFace = ({ id, name }) => ({ id, name });
  // Only the presenter sees the address.
  const face = (viewer) => ({ ...publicFace(viewer), email: viewer.email });
  const send = (viewer, message) => {
    if (viewer.socket.readyState !== 1) return;
    if (viewer.socket.bufferedAmount > MAX_BEHIND) { viewer.socket.terminate(); return; }
    viewer.socket.send(Buffer.isBuffer(message) ? message : JSON.stringify(message));
  };
  const toAll = (message) => viewers.forEach((viewer) => send(viewer, message));

  const currentView = () => {
    const playing = view.phase === 'presenting' && Number.isFinite(view.time);
    return { type: 'view', ...view, time: playing ? view.time + (Date.now() - viewAt) / 1000 : view.time };
  };

  /** Tells everybody who is here, who has the floor, and who is waiting. */
  function announce() {
    const asking = floor?.viewer ? { ...publicFace(floor.viewer), stage: floor.stage } : null;
    for (const viewer of viewers.values()) {
      send(viewer, { type: 'room', watching: viewers.size, ready, hosted, asking, place: line.findIndex((e) => e.viewer === viewer) + 1 });
    }
    toHost({
      type: 'people',
      viewers: [...viewers.values()].map(face),
      asking,
      line: line.map((e) => e.viewer.id),
      members: members.map(({ id, name, email, joinedAt, leftAt }) => ({ id, name, email, joinedAt, leftAt })),
    });
  }

  /**
   * The person behind a connection. An address says who somebody is on any device. A guest is known by
   * a random key that their browser tab keeps, which nobody else is told.
   */
  function enter({ key, name, email }) {
    let member = members.find((m) => (email ? m.email === email : !m.email && m.key === key));
    // A guest who has signed in since is still the same person.
    const guest = email && members.find((m) => !m.email && m.key === key && !m.open);
    if (guest && member) members = members.filter((m) => m !== guest);
    member ??= guest || null;
    if (!member) {
      member = { id: randomUUID(), joinedAt: new Date(), open: 0 };
      if (members.length >= MAX_MEMBERS) members.splice(Math.max(0, members.findIndex((m) => m.leftAt)), 1);
      members.push(member);
    }
    clearTimeout(member.timer);
    member.open += 1;
    return Object.assign(member, { key, name, email, leftAt: null });
  }

  function exit(member) {
    member.open -= 1;
    if (member.open) return;
    const leftAt = new Date();
    member.timer = setTimeout(() => { member.leftAt = leftAt; announce(); }, awayMs);
  }

  function clearFloor() {
    clearTimeout(floor?.timer);
    floor = null;
  }

  function begin(viewer, text) {
    clearFloor();
    if (text === undefined) {
      floor = { viewer, stage: 'listening' };
      floor.timer = setTimeout(() => finish(viewer), listenMs);
      toHost({ type: 'guest', stage: 'listening', asker: face(viewer) });
      ask({ type: 'ptt_start', slide: view.slide });
    } else {
      think(viewer, text);
    }
    announce();
  }

  function think(viewer, text) {
    clearFloor();
    const qid = nextQid;
    nextQid += 1;
    floor = { viewer, stage: 'thinking', qid };
    toHost({ type: 'guest', stage: 'thinking', qid, text, asker: face(viewer) });
    ask({ type: text === undefined ? 'ptt_end' : 'ask_text', slide: view.slide, qid, text }, viewer);
  }

  function finish(viewer) {
    if (floor?.viewer !== viewer || floor.stage !== 'listening') return;
    think(viewer);
    announce();
  }

  /** Gives the floor to the next person in line, if it is free. */
  function advance() {
    if (floor || isBusy() || !ready || !hosted || !line.length) return;
    const { viewer, text } = line.shift();
    if (text !== undefined) { begin(viewer, text); return; }
    floor = { viewer, stage: 'offered' };
    floor.timer = setTimeout(() => {
      clearFloor();
      send(viewer, { type: 'notice', text: 'Your turn passed. Hold the button to ask again.' });
      advance();
      announce();
    }, offerMs);
  }

  function wants(viewer, text) {
    if (!ready || !hosted || view.phase === 'waiting') return;
    if (floor?.viewer === viewer && floor.stage !== 'offered') return;
    if (floor?.viewer === viewer || (!floor && !isBusy())) {
      line = line.filter((e) => e.viewer !== viewer);
      begin(viewer, text);
      return;
    }
    const waiting = line.find((e) => e.viewer === viewer);
    if (waiting) waiting.text = text ?? waiting.text;
    else line.push({ viewer, text });
    announce();
  }

  /** Takes the floor away from a viewer who is speaking or about to. */
  function dismiss(text) {
    if (!floor?.viewer) return;
    if (floor.stage === 'listening') send(floor.viewer, { type: 'notice', text });
    clearFloor();
  }

  function leave(viewer) {
    if (!viewers.delete(viewer.id)) return;
    exit(viewer.member);
    line = line.filter((e) => e.viewer !== viewer);
    if (floor?.viewer === viewer && floor.stage !== 'thinking') {
      if (floor.stage === 'listening') toHost({ type: 'guest', stage: 'cancelled' });
      clearFloor();
      advance();
    }
    announce();
  }

  return {
    get isFull() { return viewers.size >= MAX_VIEWERS; },

    /** An email address means that the person signed in. Without one, they typed the name themselves. */
    join(socket, { name, email = null, key = randomUUID() }) {
      const viewer = { id: randomUUID(), socket, name, email, member: enter({ key, name, email }), since: 0, actions: 0 };
      viewers.set(viewer.id, viewer);
      send(viewer, { type: 'joined', id: viewer.id });
      send(viewer, currentView());
      announce();
      return {
        leave: () => leave(viewer),
        sound(data) {
          if (floor?.viewer === viewer && floor.stage === 'listening' && data.length % 4 === 0 && data.length <= MAX_PIECE) ask(data);
        },
        message({ type, text }) {
          const now = Date.now();
          if (now - viewer.since > ACTIONS_MS) Object.assign(viewer, { since: now, actions: 0 });
          viewer.actions += 1;
          if (viewer.actions > MAX_ACTIONS) return;
          if (type === 'ask_start') wants(viewer);
          else if (type === 'ask_end') finish(viewer);
          else if (type === 'ask_text') {
            const words = String(text ?? '').trim().slice(0, 1000);
            if (words) wants(viewer, words);
          } else if (type === 'leave_line') {
            line = line.filter((e) => e.viewer !== viewer);
            if (floor?.viewer === viewer && floor.stage === 'offered') { clearFloor(); advance(); }
            announce();
          }
        },
      };
    },

    /** Sends away everybody who hasn't signed in. Their pages ask them to. */
    keepSignedIn() {
      for (const viewer of [...viewers.values()]) {
        if (viewer.email) continue;
        viewer.socket.close(1000, 'signin');
        leave(viewer);
      }
    },

    // ---- The talk page ----

    setView(next) {
      const busyBefore = isBusy();
      view = next;
      viewAt = Date.now();
      toAll(currentView());
      if (!isBusy() && floor) {
        // Until the talk page has seen a viewer's question, what it shows says nothing about it.
        const over = floor.viewer ? floor.stage === 'thinking' && view.qid === floor.qid : true;
        if (over) { clearFloor(); advance(); announce(); return; }
      }
      if (busyBefore && !isBusy()) { advance(); announce(); }
    },
    setHosted(value) {
      hosted = value;
      if (!hosted) {
        dismiss('The presenter lost the connection. Ask again in a moment.');
        clearFloor();
      }
      announce();
    },
    setReady(value) {
      if (ready === value) return;
      ready = value;
      if (!ready) {
        dismiss('The connection to the presenter was lost. Ask again in a moment.');
        clearFloor();
      }
      advance();
      announce();
    },
    /** The presenter starts a question, whoever has the floor. */
    hostAsks() {
      dismiss('The presenter has taken over. You can ask again in a moment.');
      clearFloor();
      floor = { viewer: null, stage: 'listening' };
      announce();
    },
    /** The presenter carries on instead of listening to a viewer. */
    hostReleases() {
      dismiss('The presenter carried on with the talk. You can ask again in a moment.');
      advance();
      announce();
    },

    // ---- What present.py says ----

    hear(event) {
      if (Buffer.isBuffer(event) || event.type === 'say') { toAll(event); return; }
      const failed = event.type === 'error' || (event.type === 'status' && PROBLEM.test(event.text));
      if (failed && floor?.viewer && floor.qid === event.qid) send(floor.viewer, { type: 'notice', text: event.text });
    },

    close() {
      clearFloor();
      line = [];
      members.forEach((member) => clearTimeout(member.timer));
      viewers.forEach(({ socket }) => socket.close(1000, 'ended'));
      viewers.clear();
    },
  };
}
