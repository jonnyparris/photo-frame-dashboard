import { describe, expect, it } from 'vitest';
import { Playlist, Sequencer, captionFor, inNight, storagePrefix } from '../src/lib.js';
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
