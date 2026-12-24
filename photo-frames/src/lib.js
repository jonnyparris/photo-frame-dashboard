// Pure helpers for the frame page, kept apart so the tests can run them without a DOM.

export function shuffle(a, rand = Math.random) {
  const b = a.slice();
  for (let i = b.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [b[i], b[j]] = [b[j], b[i]];
  }
  return b;
}

// The play order. Walks a shuffled copy of the list and reshuffles at the end. When the list
// is refreshed, photos that were not there before go to the front of the queue, so a photo
// someone just added shows up within a few slides; removed photos drop out.
export class Playlist {
  constructor(rand = Math.random) { this.rand = rand; this.byId = new Map(); this.queue = []; this.known = null; }

  update(photos) {
    const next = new Map(photos.map((p) => [p.id, p]));
    const fresh = this.known ? [...next.keys()].filter((id) => !this.known.has(id)) : [];
    this.byId = next;
    this.queue = this.queue.filter((id) => next.has(id) && !fresh.includes(id));
    this.queue = shuffle(fresh, this.rand).concat(this.queue);
    if (!this.known) this.queue = shuffle([...next.keys()], this.rand);
    this.known = new Set(next.keys());
  }

  get size() { return this.byId.size; }

  next() {
    if (!this.byId.size) return null;
    if (!this.queue.length) this.queue = shuffle([...this.byId.keys()], this.rand);
    return this.byId.get(this.queue.shift()) || this.next();
  }
}

// Which slide comes next: photos, with a card after every `every` photos for each enabled
// card type. Cards that fall due together are spaced out by one photo each.
export class Sequencer {
  constructor(cards) { this.cards = cards.filter((c) => c.every > 1); this.count = 0; this.pending = []; }

  next() {
    if (this.pending.length && this.sinceCard > 0) { this.sinceCard = 0; return this.pending.shift(); }
    this.count++;
    this.sinceCard = (this.sinceCard || 0) + 1;
    for (const c of this.cards) if (this.count % c.every === 0 && !this.pending.includes(c.type)) this.pending.push(c.type);
    return 'photo';
  }
}

export function inNight(hhmm, night) {
  if (!night) return false;
  const { from, to } = night;
  return from <= to ? hhmm >= from && hhmm < to : hhmm >= from || hhmm < to;
}

// "June 2019", or "On this day · 2019" when the month and day match today.
export function captionFor(date, todayYmd) {
  if (!date || date.length < 10) return '';
  const [y, m] = date.split('-').map(Number);
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  if (todayYmd && date.slice(5) === todayYmd.slice(5) && date.slice(0, 4) !== todayYmd.slice(0, 4)) return 'On this day · ' + y;
  return months[m - 1] + ' ' + y;
}

// Short non-cryptographic tag for scoping localStorage per frame key on the same origin.
export function storagePrefix(key) {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619);
  return 'pf:' + (h >>> 0).toString(36) + ':';
}

// WMO weather code to one of the icons in frame.js.
export function wmoIcon(code, day = true) {
  if (code === 0 || code === 1) return day ? 'sun' : 'moon';
  if (code === 2) return day ? 'partly' : 'cloud';
  if (code === 3) return 'cloud';
  if (code === 45 || code === 48) return 'fog';
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return 'snow';
  if (code >= 95) return 'storm';
  if (code >= 51) return 'rain';
  return 'cloud';
}
