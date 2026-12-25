// photo-frames Worker. Serves the frame page (static assets) and these routes:
//   GET  /api/frame    the frame's public profile + build id (the page reloads on a new deploy)
//   GET  /api/photos   playlist from the frame's Immich and Google albums
//   GET  /api/weather  Open-Meteo for the frame's location
//   GET  /api/quote    today's quote (Sabbath-aware when the profile asks)
//   GET  /api/nba      last night's results and tonight's games (profiles with nba)
//   GET  /api/calendar next two weeks from the profile's ICS links
//   POST /api/hello    heartbeat; `npm run frame -- status` reads it
//   GET  /img/i/<frame>/<asset>/<sig>  signed, edge-cached Immich preview (no frame key needed)
// /api/* needs the frame key (?k=...). Each frame has its own key; its profile is in KV at
// frame:<sha256(key)>, so a lost frame is revoked by deleting one KV entry.
import { framePhotos, immichPreview } from './photos.js';
import { publicProfile, validateProfile } from './profile.js';
import { json, sha256hex, verify } from './util.js';
import { calendar, nba, pickQuote, weather } from './widgets.js';

const BUILD = __BUILD_ID__;
const HELLO_EVERY = 30 * 60e3;

const profileCache = new Map(); // per isolate, 60 s
async function loadProfile(env, key) {
  if (!key || key.length < 20 || key.length > 100) return null;
  const hash = await sha256hex(key);
  const hit = profileCache.get(hash);
  if (hit && Date.now() - hit.t < 60e3) return hit.p;
  const raw = await env.FRAMES.get('frame:' + hash, 'json');
  let p = null;
  if (raw) {
    try { p = validateProfile(raw); } catch (e) { console.log('PROFILE ' + (raw.id || '?') + ' invalid: ' + e.message); }
  }
  profileCache.set(hash, { t: Date.now(), p });
  return p;
}

async function image(request, env, ctx, frameId, assetId, sig) {
  if (!/^[a-z0-9-]{1,32}$/.test(frameId) || !/^[0-9a-f-]{36}$/i.test(assetId)
    || !(await verify(env.SIGNING_KEY, 'i:' + frameId + ':' + assetId, sig))) {
    return new Response('not found', { status: 404 });
  }
  const cache = caches.default;
  const key = new Request(new URL(request.url).origin + '/img/i/' + frameId + '/' + assetId + '/' + sig);
  const hit = await cache.match(key);
  if (hit) return hit;
  let upstream;
  try { upstream = await immichPreview(env, assetId, frameId); } catch (e) {
    console.log('IMG ' + frameId + '/' + assetId + ' ' + e.message);
    return new Response('upstream error', { status: 502, headers: { 'cache-control': 'no-store' } });
  }
  const ct = upstream.headers.get('content-type') || '';
  if (!ct.toLowerCase().startsWith('image/')) {
    console.log('IMG ' + assetId + ' unexpected content-type: ' + ct);
    return new Response('upstream error', { status: 502, headers: { 'cache-control': 'no-store' } });
  }
  const res = new Response(upstream.body, {
    headers: {
      'content-type': ct,
      'cache-control': 'public, max-age=31536000, immutable',
      'access-control-allow-origin': '*',
    },
  });
  ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

async function hello(request, env, profile) {
  let body = {};
  try { body = await request.json(); } catch { /* empty heartbeat is fine */ }
  const key = 'seen:' + profile.id;
  const prev = await env.FRAMES.get(key, 'json');
  const note = String(body.note || '').slice(0, 300);
  if (note) console.log('HELLO ' + profile.id + ' ' + note);
  // At most one KV write per 30 minutes per frame, unless the frame just booted or reports a new problem.
  if (!prev || body.boot || Date.now() - prev.t > HELLO_EVERY || (note && note !== prev.note)) {
    await env.FRAMES.put(key, JSON.stringify({
      t: Date.now(), build: String(body.build || '').slice(0, 20), photos: Number(body.photos) || 0,
      screen: String(body.screen || '').slice(0, 20), ua: (request.headers.get('user-agent') || '').slice(0, 160), note,
    }));
  }
  return json({ ok: true });
}

async function api(request, env, ctx, path, profile) {
  switch (path) {
    case '/api/frame':
      return json({ build: BUILD, profile: publicProfile(profile) });
    case '/api/photos':
      return json(await framePhotos(env, ctx, profile));
    case '/api/weather':
      return json(await weather(profile));
    case '/api/quote': {
      let days = null;
      if (profile.quotes.sabbath) { try { days = (await weather(profile)).days; } catch { /* 18:00 fallback */ } }
      return json({ quote: pickQuote(profile, new Date(), days) });
    }
    case '/api/nba':
      return profile.nba ? json(await nba(profile)) : json({ error: 'not enabled' }, 404);
    case '/api/calendar':
      return profile.calendars.length ? json(await calendar(profile)) : json({ events: [] });
    case '/api/hello':
      return request.method === 'POST' ? hello(request, env, profile) : json({ error: 'POST only' }, 405);
    default:
      return json({ error: 'not found' }, 404);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const img = /^\/img\/i\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(path);
    if (img) return image(request, env, ctx, img[1], img[2], img[3]);
    if (path.startsWith('/api/')) {
      const profile = await loadProfile(env, url.searchParams.get('k'));
      if (!profile) return json({ error: 'unknown frame key' }, 401);
      try {
        return await api(request, env, ctx, path, profile);
      } catch (e) {
        console.log('API ' + profile.id + ' ' + path + ' ' + (e && e.stack || e));
        return json({ error: String((e && e.message) || e).slice(0, 200) }, 502);
      }
    }
    return new Response('not found', { status: 404 });
  },
};
