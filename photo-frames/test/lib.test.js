import { describe, expect, it } from 'vitest';
import { CARD_HOLD_MS, Playlist, Sequencer, captionFor, classifyGesture, inNight, isNightAsleep, loadNextPhoto, resolveNavStep, shouldClearPreload, storagePrefix } from '../src/lib.js';
import { sign, verify } from '../worker/util.js';

const photos = (ids) => ids.map((id) => ({ id }));

describe('Playlist', () => {
  it('shows every photo once per round', () => {
    const p = new Playlist();
    p.update(photos(['a', 'b', 'c', 'd']));
    const round = [p.next(), p.next(), p.next(), p.next()].map((x) => x.id).sort();
    expect(round).toEqual(['a', 'b', 'c', 'd']);
  });
  it('puts newly added photos next once even if duplicated across albums, and drops removed ones', () => {
    const p = new Playlist();
    p.update(photos(['a', 'b', 'c']));
    p.next();
    p.update(photos(['a', 'b', 'new', 'new']));
    expect(p.queue.filter((id) => id === 'new')).toEqual(['new']);
    expect(p.queue).not.toContain('c');
    expect(p.next().id).toBe('new');
  });
  it('supports stepping back and forward through history, peeking, and pruning removed items', () => {
    const p = new Playlist(() => 0);
    p.update(photos(['a', 'b', 'c']));
    expect(p.canPrev()).toBe(false);
    expect(p.prev()).toBeNull();
    const first = p.next();
    const peeked = p.peek();
    const second = p.next();
    expect(second.id).toBe(peeked.id);
    const third = p.next();
    expect(p.current().id).toBe(third.id);
    expect(p.canPrev()).toBe(true);
    expect(p.prev().id).toBe(second.id);
    expect(p.prev().id).toBe(first.id);
    expect(p.canPrev()).toBe(false);
    expect(p.prev()).toBeNull();
    expect(p.peek().id).toBe(second.id);
    expect(p.next().id).toBe(second.id);
    // Removing the displayed item detaches current() so Back lands on the previous surviving photo (first).
    p.update(photos([first.id, third.id]));
    expect(p.current()).toBeNull();
    expect(p.canPrev()).toBe(true);
    expect(p.prev().id).toBe(first.id);
    expect(p.next().id).toBe(third.id);
  });
  it('handles peek/commit by id across concurrent updates, skips failed batches without stalling, and caps history', () => {
    const p = new Playlist(() => 0, 3);
    p.update(photos(['a', 'b', 'c', 'd']));
    const a = p.next();
    const b = p.next();
    // Peek a candidate, then a refresh prepends a fresh photo before load completes.
    const cand = p.peekNext(0);
    p.update(photos(['a', 'b', 'c', 'd', 'fresh']));
    // Committing by id records the loaded photo and keeps 'fresh' at the front of queue.
    expect(p.commitId(cand.id, 'next')).toBe(true);
    expect(p.history).toEqual([a.id, b.id, cand.id]);
    expect(p.peekNext(0).id).toBe('fresh');
    // Removing a peeked candidate before commit returns false without polluting history.
    const gone = p.peekNext(0);
    p.update(photos(['a', 'b', 'c', 'd']));
    expect(p.commitId(gone.id, 'next')).toBe(false);
    expect(p.history).toEqual([a.id, b.id, cand.id]);
    // Adding one more trims history to maxHistory=3.
    const fourth = p.next();
    expect(p.history.length).toBe(3);
    expect(p.current().id).toBe(fourth.id);
    // Step back, then add a fresh photo: fresh takes priority over stale forward history.
    p.prev();
    p.prev();
    p.update(photos(['a', 'b', 'c', 'd', 'newest']));
    expect(p.next().id).toBe('newest');
  });
  it('advances past 6 consecutive broken images onto the 7th healthy image without recording failures', () => {
    const p = new Playlist(() => 0);
    const ids = ['bad1', 'bad2', 'bad3', 'bad4', 'bad5', 'bad6', 'good'];
    p.update(photos(ids));
    // Reorder queue deterministically so 6 broken items sit before 'good'.
    p.queue = ids.slice();
    for (let i = 0; i < 6; i++) {
      const cand = p.peekNext(0);
      expect(cand.id).toBe(ids[i]);
      p.skipFailed(cand.id, 'next');
    }
    const nextCand = p.peekNext(0);
    expect(nextCand.id).toBe('good');
    expect(p.commitId(nextCand.id, 'next')).toBe(true);
    expect(p.history).toEqual(['good']);
  });
  it('finds surviving predecessor via peekPrevExcluding before and after removal and resolves all nav steps', () => {
    const p = new Playlist(() => 0);
    p.update(photos(['a', 'b', 'c']));
    const a = p.next();
    const b = p.next();
    const c = p.next();
    const tried = new Set();
    expect(p.peekPrevExcluding(tried).id).toBe(b.id);
    // Excluding B returns A even while B is still in the playlist.
    tried.add(b.id);
    expect(p.peekPrevExcluding(tried).id).toBe(a.id);
    // And still returns A if B is also removed before retry.
    p.update(photos([a.id, c.id]));
    expect(p.peekPrevExcluding(tried).id).toBe(a.id);

    // Off-card navigation returns dir directly.
    expect(resolveNavStep('prev', false, p)).toBe('prev');
    expect(resolveNavStep('next', false, p)).toBe('next');
    // Card Back fallback: intact current -> 'current'; detached with predecessor -> 'prev'; detached without -> 'next'.
    expect(resolveNavStep('prev', true, p)).toBe('current');
    p.update(photos([a.id])); // removes current (c), leaves predecessor (a)
    expect(resolveNavStep('prev', true, p)).toBe('prev');
    p.update(photos(['d'])); // removes predecessor too
    expect(resolveNavStep('prev', true, p)).toBe('next');
    expect(resolveNavStep('next', true, p)).toBe('next');
  });
  it('loadNextPhoto falls back from broken current to prev, separates invalidations from failures, and ignores stale loads', async () => {
    const withSrc = (ids) => ids.map((id) => ({ id, src: '/' + id }));
    // 1. Broken current on Card Back falls through to healthy predecessor without retrying repeated broken id.
    const p1 = new Playlist(() => 0);
    p1.update(withSrc(['a', 'b']));
    const first = p1.next();
    const second = p1.next();
    // Simulate a repeated broken current id in history ahead of `first`.
    p1.history = [first.id, second.id, second.id];
    p1.cursor = 2;
    const seen1 = [];
    const got1 = await loadNextPhoto({
      playlist: p1, step: 'current', fromCard: true,
      loadImage: async (src) => {
        seen1.push(src);
        if (src === second.src) throw new Error('broken');
        return { src };
      },
    });
    expect(seen1).toEqual([second.src, first.src]);
    expect(got1.p.id).toBe(first.id);
    expect(p1.current().id).toBe(first.id);

    // 2. Five image failures + 1 mid-load removal that rejects (404) still reaches the surviving photo.
    const p2 = new Playlist(() => 0);
    const ids2 = ['bad1', 'bad2', 'bad3', 'bad4', 'bad5', 'removed', 'good'];
    p2.update(withSrc(ids2));
    p2.queue = ids2.slice();
    const got2 = await loadNextPhoto({
      playlist: p2, step: 'next',
      loadImage: async (src) => {
        if (src.startsWith('/bad')) throw new Error('fail');
        if (src === '/removed') {
          p2.update(withSrc(['good']));
          throw new Error('404');
        }
        return { src };
      },
    });
    expect(got2.p.id).toBe('good');
    expect(p2.history).toEqual(['good']);

    // 3. Stale resolve and stale reject both leave playlist untouched and do not call onExhausted.
    const p3 = new Playlist(() => 0);
    p3.update(withSrc(['a', 'b']));
    const cur3 = p3.next();
    const queueBefore = p3.queue.slice();
    let stale = false, exhausted = false;
    const got3 = await loadNextPhoto({
      playlist: p3, step: 'next',
      loadImage: async (src) => { stale = true; return { src }; },
      isStale: () => stale,
      onExhausted: () => { exhausted = true; },
    });
    expect(got3).toBeNull();
    stale = false;
    const got4 = await loadNextPhoto({
      playlist: p3, step: 'next',
      loadImage: async () => { stale = true; throw new Error('boom'); },
      isStale: () => stale,
      onExhausted: () => { exhausted = true; },
    });
    expect(got4).toBeNull();
    expect(exhausted).toBe(false);
    expect(p3.current().id).toBe(cur3.id);
    expect(p3.history).toEqual([cur3.id]);
    expect(p3.queue).toEqual(queueBefore);
  });
  it('checks preload clearing by promise identity, night wake reconciliation, and fixed 25s card hold', () => {
    const p1 = Promise.resolve();
    const p2 = Promise.resolve();
    expect(shouldClearPreload({ src: '/a', promise: p2 }, p1)).toBe(false);
    expect(shouldClearPreload({ src: '/a', promise: p2 }, p2)).toBe(true);
    expect(CARD_HOLD_MS).toBe(25000);
    const n = { from: '22:30', to: '06:30' };
    expect(isNightAsleep('23:00', n, 1000, 5000)).toBe(false);
    expect(isNightAsleep('23:00', n, 5000, 5000)).toBe(true);
    expect(isNightAsleep('12:00', n, 5000, 1000)).toBe(false);
  });
  it('keeps cursor valid when removing an item before cursor or at index 0, and matches peek across reshuffle', () => {
    const p = new Playlist(() => 0);
    p.update(photos(['a', 'b', 'c']));
    const first = p.next();
    const second = p.next();
    const third = p.next();
    // Next peek forces a reshuffle and must match next().
    const afterShuffle = p.peek();
    expect(afterShuffle.id).not.toBe(third.id);
    expect(p.next().id).toBe(afterShuffle.id);
    // Remove an item before the cursor (not current): current stays intact.
    const dropBefore = [first.id, second.id, third.id].find((id) => id !== afterShuffle.id);
    const remaining = [first.id, second.id, third.id].filter((id) => id !== dropBefore);
    p.update(photos(remaining));
    expect(p.current().id).toBe(afterShuffle.id);
    // Step back to index 0, then remove index 0 while on it.
    while (p.canPrev()) p.prev();
    const atZero = p.current().id;
    const other = remaining.find((id) => id !== atZero);
    p.update(photos([other]));
    expect(p.current()).toBeNull();
    expect(p.next().id).toBe(other);
  });
});

describe('classifyGesture', () => {
  it('classifies swipes and taps and ignores multi-touch, vertical drags, and long presses', () => {
    expect(classifyGesture({ dx: -80, dy: 5, dt: 200, x: 400, width: 1280 })).toBe('next');
    expect(classifyGesture({ dx: 80, dy: -10, dt: 200, x: 900, width: 1280 })).toBe('prev');
    expect(classifyGesture({ dx: 3, dy: -2, dt: 120, x: 900, width: 1280 })).toBe('next');
    expect(classifyGesture({ dx: -4, dy: 2, dt: 120, x: 200, width: 1280 })).toBe('prev');
    expect(classifyGesture({ dx: 5, dy: 90, dt: 200, x: 600, width: 1280 })).toBeNull();
    expect(classifyGesture({ dx: 2, dy: 2, dt: 900, x: 900, width: 1280 })).toBeNull();
    expect(classifyGesture({ dx: -80, dy: 0, dt: 150, x: 600, width: 1280, multiTouch: true })).toBeNull();
  });
});

describe('Sequencer', () => {
  it('inserts each card after its number of photos, one card at a time', () => {
    const s = new Sequencer([{ type: 'quote', every: 3 }, { type: 'nba', every: 3 }]);
    const out = Array.from({ length: 9 }, () => s.next());
    expect(out).toEqual(['photo', 'photo', 'photo', 'quote', 'photo', 'nba', 'photo', 'photo', 'quote']);
  });
});

describe('inNight', () => {
  it('handles windows across midnight', () => {
    const n = { from: '22:30', to: '06:30' };
    expect(inNight('23:00', n)).toBe(true);
    expect(inNight('03:00', n)).toBe(true);
    expect(inNight('06:30', n)).toBe(false);
    expect(inNight('12:00', n)).toBe(false);
    expect(inNight('12:00', null)).toBe(false);
  });
});

describe('captionFor', () => {
  it('names the month, or says on this day', () => {
    expect(captionFor('2019-06-02', '2026-12-24')).toBe('June 2019');
    expect(captionFor('2019-12-24', '2026-12-24')).toBe('On this day · 2019');
    expect(captionFor('', '2026-12-24')).toBe('');
  });
});

describe('image signatures', () => {
  it('verifies its own signature and rejects others', async () => {
    const s = await sign('secret', 'i:abc');
    expect(await verify('secret', 'i:abc', s)).toBe(true);
    expect(await verify('secret', 'i:abd', s)).toBe(false);
    expect(await verify('other', 'i:abc', s)).toBe(false);
    expect(await verify('secret', 'i:abc', 'short')).toBe(false);
  });
});

describe('storagePrefix', () => {
  it('isolates different frame keys on the same origin', () => {
    expect(storagePrefix('mum-key')).not.toBe(storagePrefix('bro-key'));
    expect(storagePrefix('mum-key')).toBe(storagePrefix('mum-key'));
  });
});
