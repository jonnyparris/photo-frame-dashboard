import { describe, expect, it } from 'vitest';
import { Playlist, Sequencer, captionFor, classifyGesture, inNight, storagePrefix } from '../src/lib.js';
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
    expect(p.prev()).toBeNull();
    const first = p.next();
    const peeked = p.peek();
    const second = p.next();
    expect(second.id).toBe(peeked.id);
    const third = p.next();
    expect(p.current().id).toBe(third.id);
    expect(p.prev().id).toBe(second.id);
    expect(p.prev().id).toBe(first.id);
    expect(p.prev()).toBeNull();
    expect(p.peek().id).toBe(second.id);
    expect(p.next().id).toBe(second.id);
    // Remove the middle item while on it: cursor stays valid and next moves forward cleanly.
    p.update(photos([first.id, third.id]));
    expect(p.current().id).toBe(first.id);
    expect(p.next().id).toBe(third.id);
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
