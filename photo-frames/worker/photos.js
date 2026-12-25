// Photo sources. The frame never talks to Immich or Google itself:
// - Immich (Ruskin's server, through the Cloudflare Tunnel at IMMICH_HOST): the Worker lists the
//   allowlisted albums with a read-only key and serves previews through /img/i/<frame>/<id>/<sig>.
//   The key never leaves the Worker; the signature stops anyone using /img as an open proxy.
// - Google Photos (the family's albums): Google's Library API cannot read user albums since
//   2025-03-31, so the frame uses the album's public share link. The Worker reads the share
//   page and pulls out the photo URLs. Unofficial: if Google changes the page, the last good
//   list stays in KV and the frame keeps showing it. Only the first ~300 items of an album
//   are on the page.
import { sha256hex, sign } from './util.js';

const IMMICH_TTL = 15 * 60e3;
const GOOGLE_TTL = 60 * 60e3;

// Stale-while-revalidate over KV. Keeps the last good list; a failed refresh is retried
// after another ttl, not on every request, so a broken source costs one KV write per ttl.
// allowEmpty: true for structured APIs (Immich) where an emptied album is real, false for
// scraped HTML (Google) where 0 items almost always means the page shape changed.
export async function swr(env, ctx, key, ttl, fetcher, { allowEmpty = false } = {}) {
  const stored = await env.FRAMES.get(key, 'json');
  const now = Date.now();
  const lastTry = stored ? Math.max(stored.ts || 0, stored.tryAt || 0) : 0;
  if (stored && now - lastTry < ttl) return stored;
  const refresh = async () => {
    try {
      const items = await fetcher();
      if (!items.length && !allowEmpty) throw new Error('no photos found');
      const fresh = { ts: Date.now(), items };
      await env.FRAMES.put(key, JSON.stringify(fresh));
      return fresh;
    } catch (e) {
      const msg = String((e && e.message) || e).slice(0, 200);
      console.log('SOURCE ' + key + ' failed: ' + msg);
      if (!stored) throw e;
      const kept = { ...stored, tryAt: Date.now(), error: msg };
      await env.FRAMES.put(key, JSON.stringify(kept));
      return kept;
    }
  };
  if (stored) { ctx.waitUntil(refresh().catch(() => {})); return stored; }
  return refresh();
}

// ---------------------------------------------------------------- Immich
// Each frame can have its own Immich key (IMMICH_KEY_<ID>, e.g. IMMICH_KEY_MUM) so it can be
// revoked in Immich without touching other frames. Falls back to a shared IMMICH_KEY.
export function immichKeyFor(env, profileId) {
  const named = profileId ? env['IMMICH_KEY_' + profileId.toUpperCase().replace(/-/g, '_')] : '';
  const key = named || env.IMMICH_KEY;
  if (!key) throw new Error('no Immich key configured for ' + (profileId || 'default'));
  return key;
}

async function immichFetch(env, path, init = {}, profileId = '') {
  const res = await fetch(env.IMMICH_HOST.replace(/\/$/, '') + path, {
    ...init,
    headers: { 'x-api-key': immichKeyFor(env, profileId), accept: 'application/json', ...(init.headers || {}) },
  });
  if (!res.ok) throw new Error('immich ' + path.split('?')[0] + ' HTTP ' + res.status);
  return res;
}

export async function immichAlbumItems(env, albumId, profileId = '') {
  const items = [];
  for (let page = 1; page && page <= 20; ) {
    const res = await immichFetch(env, '/api/search/metadata', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ albumIds: [albumId], type: 'IMAGE', page, size: 1000 }),
    }, profileId);
    const d = await res.json();
    if (!d || !d.assets || !Array.isArray(d.assets.items)) throw new Error('immich search returned unexpected shape');
    for (const a of d.assets.items) {
      if (!a || typeof a.id !== 'string' || typeof a.type !== 'string') throw new Error('immich search returned malformed asset');
      if (a.type !== 'IMAGE' || a.isTrashed) continue;
      items.push({ id: a.id, date: (a.localDateTime || a.fileCreatedAt || '').slice(0, 10) });
    }
    page = d.assets.nextPage ? Number(d.assets.nextPage) : 0;
  }
  return items;
}

export async function immichAlbums(env, profileId = '') {
  const res = await immichFetch(env, '/api/albums', {}, profileId);
  return (await res.json()).map((a) => ({ id: a.id, name: a.albumName, count: a.assetCount }));
}

// Preview (about 1440 px, JPEG or WebP): originals can be 12 MP HEIC, which the frame's
// WebView cannot decode and its 1 GB of RAM should not hold.
export async function immichPreview(env, assetId, profileId = '') {
  return immichFetch(env, '/api/assets/' + assetId + '/thumbnail?size=preview', { headers: { accept: 'image/*' } }, profileId);
}

// ---------------------------------------------------------------- Google Photos
// Each photo on a share page sits in the page data as
//   ["<mediaKey>",["https://lh3.googleusercontent.com/pw/<id>",<width>,<height>,...],<taken ms>,...
// The album cover also matches the URL but has no media key in front, so it is skipped.
const GOOGLE_ITEM = /\["(AF1Qip[\w-]+)",\["(https:\/\/lh3\.googleusercontent\.com\/pw\/[\w-]+)",(\d+),(\d+)/g;

export function parseGoogleAlbum(html) {
  const seen = new Set();
  const items = [];
  for (const m of html.matchAll(GOOGLE_ITEM)) {
    if (seen.has(m[1])) continue;
    seen.add(m[1]);
    // Stay inside this record: cut at the next media item so a missing date can never bleed over.
    const start = m.index + m[0].length;
    const nextRec = html.indexOf('["AF1Qip', start);
    const end = nextRec > 0 ? Math.min(nextRec, start + 400) : start + 400;
    const after = html.slice(start, end);
    // The taken-at timestamp (12-13 digits ms since 1970, incl. pre-2001/pre-1970) follows the inner array.
    const ts = /\]\],?(-?\d{12,13}),|\],(-?\d{12,13}),"/.exec(after);
    const ms = ts ? Number(ts[1] || ts[2]) : null;
    const date = ms != null && Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : '';
    items.push({ id: m[1], url: m[2], w: Number(m[3]), h: Number(m[4]), date });
  }
  return items;
}

export async function googleAlbumItems(shareUrl) {
  const res = await fetch(shareUrl, {
    redirect: 'follow',
    headers: {
      'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
      'accept-language': 'en-GB,en;q=0.8',
    },
  });
  if (!res.ok) throw new Error('google album HTTP ' + res.status);
  return parseGoogleAlbum(await res.text());
}

// ---------------------------------------------------------------- the frame's playlist
export async function framePhotos(env, ctx, profile) {
  const jobs = [];
  for (const id of profile.photos.immichAlbums) {
    jobs.push({ kind: 'immich', ref: id, run: () => swr(env, ctx, 'src:immich:' + profile.id + ':' + id, IMMICH_TTL, () => immichAlbumItems(env, id, profile.id), { allowEmpty: true }) });
  }
  for (const url of profile.photos.googleAlbums) {
    jobs.push({ kind: 'google', ref: url, run: async () => swr(env, ctx, 'src:google:' + (await sha256hex(url)).slice(0, 32), GOOGLE_TTL, () => googleAlbumItems(url)) });
  }
  const results = await Promise.allSettled(jobs.map((j) => j.run()));
  const photos = [];
  const sources = [];
  for (let i = 0; i < jobs.length; i++) {
    const j = jobs[i], r = results[i];
    if (r.status === 'rejected') {
      sources.push({ kind: j.kind, count: 0, error: String((r.reason && r.reason.message) || r.reason).slice(0, 200) });
      continue;
    }
    const { items, ts, error } = r.value;
    sources.push({ kind: j.kind, count: items.length, age: Math.round((Date.now() - ts) / 60e3), error: error || undefined });
    for (const it of items) {
      if (j.kind === 'immich') {
        photos.push({ id: 'i' + it.id, src: '/img/i/' + profile.id + '/' + it.id + '/' + (await sign(env.SIGNING_KEY, 'i:' + profile.id + ':' + it.id)), date: it.date, from: 'immich' });
      } else {
        // =w..-h.. fits inside the box; -no hides the play badge on video posters.
        photos.push({ id: 'g' + it.id, src: it.url + '=w1600-h1600-no', date: it.date, from: 'google' });
      }
    }
  }
  return { photos, sources };
}
