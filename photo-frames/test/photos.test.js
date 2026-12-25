import { describe, expect, it, vi } from 'vitest';
import { framePhotos, immichAlbumItems, immichKeyFor, parseGoogleAlbum, swr } from '../worker/photos.js';
import { verify } from '../worker/util.js';

// Shape copied from a real share page (ids replaced): two photos, a repeat, then the album
// cover, which has no media key in front and must be skipped.
const PAGE = `<script>AF_initDataCallback({key: 'ds:1', hash: '2', data:[null,[` +
  `["AF1QipAAAA_first",["https://lh3.googleusercontent.com/pw/AP1GczAAA-1",2304,4096,null,null,null,null,null,[null,null,1],[7763831]],1594406591598,"2TOGjweKq10",360000],` +
  `["AF1QipBBBB-second",["https://lh3.googleusercontent.com/pw/AP1GczBBB_2",1280,720,null,null,null,null,null,[null,null,1]],1594393804000,"x62b",360000],` +
  `["AF1QipAAAA_first",["https://lh3.googleusercontent.com/pw/AP1GczAAA-1",2304,4096,null,null,null,null,null,[null,null,1],[7763831]],1594406591598,"2TOGjweKq10",360000]` +
  `],[1544743642000,1594406591000],null,["https://lh3.googleusercontent.com/pw/AP1GczCOVER",1000,565,null,null,null,null,null,[1000,565,3],[16440614]]]});</script>`;

describe('parseGoogleAlbum', () => {
  it('finds each photo once with size and date, and skips the cover', () => {
    expect(parseGoogleAlbum(PAGE)).toEqual([
      { id: 'AF1QipAAAA_first', url: 'https://lh3.googleusercontent.com/pw/AP1GczAAA-1', w: 2304, h: 4096, date: '2020-07-10' },
      { id: 'AF1QipBBBB-second', url: 'https://lh3.googleusercontent.com/pw/AP1GczBBB_2', w: 1280, h: 720, date: '2020-07-10' },
    ]);
  });
  it('handles pre-2001 and pre-1970 timestamps and never bleeds the next item date across a missing one', () => {
    const html =
      `["AF1QipNO_DATE",["https://lh3.googleusercontent.com/pw/AP1GczND",800,600,null],0,"zero"],` +
      `["AF1QipOLD_1998",["https://lh3.googleusercontent.com/pw/AP1Gcz98",800,600,null],899251200000,"h"],` +
      `["AF1QipSCAN_1965",["https://lh3.googleusercontent.com/pw/AP1Gcz65",800,600,null],-157766400000,"h"]`;
    expect(parseGoogleAlbum(html)).toEqual([
      { id: 'AF1QipNO_DATE', url: 'https://lh3.googleusercontent.com/pw/AP1GczND', w: 800, h: 600, date: '' },
      { id: 'AF1QipOLD_1998', url: 'https://lh3.googleusercontent.com/pw/AP1Gcz98', w: 800, h: 600, date: '1998-07-01' },
      { id: 'AF1QipSCAN_1965', url: 'https://lh3.googleusercontent.com/pw/AP1Gcz65', w: 800, h: 600, date: '1965-01-01' },
    ]);
  });
  it('returns nothing for a page without photos', () => {
    expect(parseGoogleAlbum('<html>Sign in</html>')).toEqual([]);
  });
});

function fakeEnv(initial = {}) {
  const store = new Map(Object.entries(initial).map(([k, v]) => [k, JSON.stringify(v)]));
  const writes = [];
  return {
    writes, store,
    FRAMES: {
      async get(k, t) { const v = store.get(k); return v == null ? null : t === 'json' ? JSON.parse(v) : v; },
      async put(k, v) { writes.push(k); store.set(k, v); },
    },
  };
}
const ctx = () => { const p = []; return { p, waitUntil: (x) => p.push(x) }; };

describe('swr', () => {
  it('fetches and stores on first use', async () => {
    const env = fakeEnv();
    const r = await swr(env, ctx(), 'k', 1000, async () => [1, 2]);
    expect(r.items).toEqual([1, 2]);
    expect(env.writes).toEqual(['k']);
  });
  it('serves fresh data without fetching', async () => {
    const env = fakeEnv({ k: { ts: Date.now(), items: [9] } });
    const r = await swr(env, ctx(), 'k', 60e3, async () => { throw new Error('should not run'); });
    expect(r.items).toEqual([9]);
  });
  it('serves stale data and keeps it when the refresh fails, then backs off', async () => {
    const env = fakeEnv({ k: { ts: 0, items: [9] } });
    const c = ctx();
    const r = await swr(env, c, 'k', 60e3, async () => { throw new Error('google changed the page'); });
    expect(r.items).toEqual([9]);
    await Promise.all(c.p);
    const kept = JSON.parse(env.store.get('k'));
    expect(kept.items).toEqual([9]);
    expect(kept.error).toBe('google changed the page');
    // Within the ttl after a failed try: no new fetch, no new write.
    let ran = false;
    await swr(env, ctx(), 'k', 60e3, async () => { ran = true; return [1]; });
    expect(ran).toBe(false);
    expect(env.writes.length).toBe(1);
  });
  it('treats an empty result as a failure by default, unless allowEmpty is set', async () => {
    const env = fakeEnv({ k: { ts: 0, items: [9] } });
    const c = ctx();
    await swr(env, c, 'k', 60e3, async () => []);
    await Promise.all(c.p);
    expect(JSON.parse(env.store.get('k')).items).toEqual([9]);
    const env2 = fakeEnv({ k: { ts: 0, items: [9] } });
    const c2 = ctx();
    await swr(env2, c2, 'k', 60e3, async () => [], { allowEmpty: true });
    await Promise.all(c2.p);
    expect(JSON.parse(env2.store.get('k')).items).toEqual([]);
  });
  it('rejects malformed Immich responses so allowEmpty cannot wipe a cached album', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    try {
      await expect(immichAlbumItems({ IMMICH_HOST: 'https://p.example', IMMICH_KEY: 'k' }, 'album-1'))
        .rejects.toThrow(/unexpected shape/);
    } finally { fetchMock.mockRestore(); }
  });
});

describe('immichKeyFor and per-frame isolation', () => {
  it('picks a per-frame secret over the shared fallback and throws if none exist', () => {
    const env = { IMMICH_KEY: 'shared', IMMICH_KEY_MUM: 'mum-k', IMMICH_KEY_JR_ROOM: 'jr-k' };
    expect(immichKeyFor(env, 'mum')).toBe('mum-k');
    expect(immichKeyFor(env, 'jr-room')).toBe('jr-k');
    expect(immichKeyFor(env, 'other')).toBe('shared');
    expect(() => immichKeyFor({}, 'mum')).toThrow(/no Immich key/);
  });
  it('uses each frame key, separates KV entries, and binds preview signatures to the frame id', async () => {
    const env = { ...fakeEnv(), IMMICH_HOST: 'https://p.example', IMMICH_KEY_MUM: 'k-mum', IMMICH_KEY_JR: 'k-jr', SIGNING_KEY: 'sig-secret' };
    const seenKeys = [];
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      seenKeys.push(init.headers['x-api-key']);
      return new Response(JSON.stringify({ assets: { items: [{ id: '11111111-1111-1111-1111-111111111111', type: 'IMAGE', localDateTime: '2026-05-01T10:00:00Z' }] } }),
        { status: 200, headers: { 'content-type': 'application/json' } });
    });
    try {
      const album = '73b8d43b-b5ce-4022-b994-8117303b20cf';
      const mum = await framePhotos(env, ctx(), { id: 'mum', photos: { immichAlbums: [album], googleAlbums: [] } });
      const jr = await framePhotos(env, ctx(), { id: 'jr', photos: { immichAlbums: [album], googleAlbums: [] } });
      expect(seenKeys).toEqual(['k-mum', 'k-jr']);
      expect(env.writes).toEqual(['src:immich:mum:' + album, 'src:immich:jr:' + album]);
      const [, , , fMum, aMum, sigMum] = mum.photos[0].src.split('/');
      const [, , , fJr, aJr, sigJr] = jr.photos[0].src.split('/');
      expect(fMum).toBe('mum');
      expect(fJr).toBe('jr');
      expect(sigMum).not.toBe(sigJr);
      expect(await verify('sig-secret', 'i:mum:' + aMum, sigMum)).toBe(true);
      expect(await verify('sig-secret', 'i:jr:' + aJr, sigMum)).toBe(false);
    } finally { fetchMock.mockRestore(); }
  });
});
