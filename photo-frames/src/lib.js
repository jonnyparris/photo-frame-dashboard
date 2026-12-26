// Pure helpers for the frame page, kept apart so the tests can run them without a DOM.

export function shuffle(a, rand = Math.random) {
  const b = a.slice();
  for (let i = b.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [b[i], b[j]] = [b[j], b[i]];
  }
  return b;
}

// The play order. Walks a shuffled copy of the list and reshuffles at the end, keeping a
// short history so the viewer can swipe or tap back through recent photos. When the list
// is refreshed, photos that were not there before go to the front of the queue, so a photo
// someone just added shows up within a few slides; removed photos drop out.
export class Playlist {
  constructor(rand = Math.random, maxHistory = 50) {
    this.rand = rand;
    this.maxHistory = maxHistory;
    this.byId = new Map();
    this.queue = [];
    this.known = null;
    this.history = [];
    this.cursor = -1;
    this.detached = false;
  }

  update(photos) {
    const next = new Map(photos.map((p) => [p.id, p]));
    const fresh = this.known ? [...next.keys()].filter((id) => !this.known.has(id)) : [];
    this.byId = next;
    this.queue = this.queue.filter((id) => next.has(id) && !fresh.includes(id));
    this.queue = shuffle(fresh, this.rand).concat(this.queue);
    if (!this.known) this.queue = shuffle([...next.keys()], this.rand);
    this.known = new Set(next.keys());

    const curId = this.cursor >= 0 && !this.detached ? this.history[this.cursor] : null;
    const curRemoved = curId != null && !next.has(curId);
    let removedAtOrBefore = 0;
    const kept = [];
    for (let i = 0; i < this.history.length; i++) {
      if (next.has(this.history[i])) kept.push(this.history[i]);
      else if (i <= this.cursor) removedAtOrBefore++;
    }
    this.history = kept;
    this.cursor = Math.min(this.history.length - 1, this.cursor - removedAtOrBefore);
    if (curRemoved) this.detached = true;
    if (!this.history.length) this.detached = false;
    // Newly added photos should appear next instead of waiting behind stale forward history.
    if (fresh.length && this.cursor < this.history.length - 1) {
      this.history.length = Math.max(0, this.cursor + 1);
    }
  }

  get size() { return this.byId.size; }

  current() {
    if (this.detached || this.cursor < 0 || this.cursor >= this.history.length) return null;
    return this.byId.get(this.history[this.cursor]) || null;
  }

  canPrev() { return this.detached ? this.cursor >= 0 : this.cursor > 0; }

  _ensureQueue(minLen = 1) {
    if (!this.byId.size) return;
    while (this.queue.length < minLen) {
      const round = shuffle([...this.byId.keys()], this.rand);
      const prevId = this.queue.length ? this.queue[this.queue.length - 1] : this.history[this.cursor];
      if (round.length > 1 && round[0] === prevId) round.push(round.shift());
      this.queue.push(...round);
    }
  }

  peekNext(skip = 0) {
    if (!this.byId.size) return null;
    const redo = this.history.length - 1 - this.cursor;
    if (skip < redo) return this.byId.get(this.history[this.cursor + 1 + skip]) || null;
    const qIdx = skip - redo;
    this._ensureQueue(qIdx + 1);
    return this.byId.get(this.queue[qIdx]) || null;
  }

  // Record a photo by id only after it actually loads (safe across playlist refreshes during load).
  commitId(id, dir = 'next') {
    if (!this.byId.has(id)) return false;
    if (dir === 'prev') {
      const start = this.detached ? this.cursor : this.cursor - 1;
      for (let i = start; i >= 0; i--) {
        if (this.history[i] === id) {
          this.cursor = i;
          this.detached = false;
          return true;
        }
      }
      return false;
    }
    const nextIdx = this.cursor + 1;
    if (nextIdx < this.history.length && this.history[nextIdx] === id) {
      this.cursor = nextIdx;
      this.detached = false;
      return true;
    }
    const qIdx = this.queue.indexOf(id);
    if (qIdx >= 0) this.queue.splice(qIdx, 1);
    this.history.length = Math.max(0, this.cursor + 1);
    this.history.push(id);
    if (this.history.length > this.maxHistory) this.history.shift();
    this.cursor = this.history.length - 1;
    this.detached = false;
    return true;
  }

  // Drop a broken candidate from the current forward queue / redo tail without adding it to history,
  // so 6 consecutive broken images never stall subsequent retries forever.
  skipFailed(id, dir = 'next') {
    if (dir !== 'next') return;
    const nextIdx = this.cursor + 1;
    if (nextIdx < this.history.length && this.history[nextIdx] === id) {
      this.history.splice(nextIdx, 1);
      return;
    }
    const qIdx = this.queue.indexOf(id);
    if (qIdx >= 0) this.queue.splice(qIdx, 1);
  }

  peekPrev(skip = 0) {
    const idx = (this.detached ? this.cursor : this.cursor - 1) - skip;
    if (idx < 0 || idx >= this.history.length) return null;
    return this.byId.get(this.history[idx]) || null;
  }

  peekPrevExcluding(tried) {
    const start = this.detached ? this.cursor : this.cursor - 1;
    for (let i = start; i >= 0; i--) {
      const id = this.history[i];
      if (!tried.has(id)) return this.byId.get(id) || null;
    }
    return null;
  }

  next() {
    const p = this.peekNext(0);
    return p && this.commitId(p.id, 'next') ? p : null;
  }
  prev() {
    const p = this.peekPrev(0);
    return p && this.commitId(p.id, 'prev') ? p : null;
  }
  peek() { return this.peekNext(0); }
}

export function resolveNavStep(dir, onCard, playlist) {
  if (dir === 'prev' && onCard) {
    return playlist.current() ? 'current' : playlist.canPrev() ? 'prev' : 'next';
  }
  return dir;
}

// Pick and load a photo for `step` ('next' | 'prev' | 'current'), committing to `playlist`
// only after the load resolves and `isStale()` is still false.
export async function loadNextPhoto({ playlist, step: initialStep, fromCard = false, loadImage, isStale = () => false, onExhausted = () => {} }) {
  let step = initialStep;
  const triedPrev = new Set();
  let failures = 0, invalidations = 0;
  while (failures < 6 && invalidations < 6) {
    let p = null;
    if (step === 'current') {
      p = playlist.current();
      if (!p) {
        step = fromCard && playlist.canPrev() ? 'prev' : 'next';
        p = step === 'prev' ? playlist.peekPrevExcluding(triedPrev) : playlist.peekNext(0);
      }
    } else if (step === 'prev') {
      p = playlist.peekPrevExcluding(triedPrev);
      if (!p && fromCard) {
        step = 'next';
        p = playlist.peekNext(0);
      }
    } else {
      p = playlist.peekNext(0);
    }
    if (!p) return null;
    try {
      const img = await loadImage(p.src);
      if (isStale()) return null;
      if (step === 'current') {
        if (playlist.current()?.id === p.id) return { p, img };
        invalidations++;
        step = fromCard ? resolveNavStep('prev', true, playlist) : 'next';
        continue;
      }
      if (playlist.commitId(p.id, step)) return { p, img };
      invalidations++;
      if (step === 'prev') {
        triedPrev.add(p.id);
        if (fromCard && !playlist.canPrev()) step = 'next';
      }
    } catch (e) {
      if (isStale()) return null;
      if (!playlist.byId.has(p.id)) {
        invalidations++;
        if (step === 'current') step = fromCard ? resolveNavStep('prev', true, playlist) : 'next';
        else if (step === 'prev') {
          triedPrev.add(p.id);
          if (fromCard && !playlist.canPrev()) step = 'next';
        }
        continue;
      }
      failures++;
      if (step === 'prev') triedPrev.add(p.id);
      else if (step === 'next') playlist.skipFailed(p.id, 'next');
      else {
        triedPrev.add(p.id);
        step = fromCard && playlist.canPrev() ? 'prev' : 'next';
      }
      if (failures === 6) onExhausted(e);
    }
  }
  return null;
}

export const CARD_HOLD_MS = 25000;

export function shouldClearPreload(preloaded, promise) {
  return !!(preloaded && preloaded.promise === promise);
}

export function isNightAsleep(hhmm, night, nowMs, wakeUntilMs) {
  return inNight(hhmm, night) && nowMs >= wakeUntilMs;
}

// Classify a touch or mouse gesture into 'next', 'prev', or null.
// Multi-touch is always ignored so the kiosk's 2-finger settings hold stays untouched.
export function classifyGesture({ dx, dy, dt, x, width, multiTouch = false }) {
  if (multiTouch) return null;
  const ax = Math.abs(dx), ay = Math.abs(dy);
  if (ax >= 40 && ax > ay * 1.2 && dt < 1200) return dx < 0 ? 'next' : 'prev';
  if (ax < 25 && ay < 25 && dt < 550) return x < width * 0.35 ? 'prev' : 'next';
  return null;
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
