// Small helpers shared by the Worker modules. Pure functions are exported for the tests.

export function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra },
  });
}

const enc = new TextEncoder();

export async function sha256hex(s) {
  const buf = await crypto.subtle.digest('SHA-256', enc.encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function b64url(buf) {
  let s = '';
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const keyCache = new Map();
async function hmacKey(secret) {
  if (!keyCache.has(secret)) {
    keyCache.set(secret, crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']));
  }
  return keyCache.get(secret);
}

// 22 base64url characters = 132 bits of HMAC-SHA256: plenty for an image URL.
export async function sign(secret, msg) {
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(msg));
  return b64url(sig).slice(0, 22);
}

export async function verify(secret, msg, sig) {
  if (typeof sig !== 'string' || sig.length !== 22) return false;
  const want = await sign(secret, msg);
  let diff = 0;
  for (let i = 0; i < 22; i++) diff |= want.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0;
}

// Local wall-clock parts in an IANA time zone.
export function localParts(date, tz) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23',
  }).formatToParts(date);
  const get = (t) => (parts.find((p) => p.type === t) || {}).value;
  const ymd = get('year') + '-' + get('month') + '-' + get('day');
  return {
    ymd,
    // Same shape Open-Meteo uses for local times, so plain string comparison works.
    local: ymd + 'T' + get('hour') + ':' + get('minute'),
    weekday: get('weekday'), // Mon..Sun
  };
}

// Whole days since 1970-01-01 for a local calendar date.
export function dayNumber(ymd) {
  const [y, m, d] = ymd.split('-').map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / 864e5);
}

export function shiftYmd(ymd, days) {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d) + days * 864e5).toISOString().slice(0, 10);
}

// Read-through cache on the Cache API with a synthetic key. Returns parsed JSON.
export async function edgeCached(cacheKey, ttlSeconds, fn) {
  const cache = caches.default;
  const key = new Request('https://photo-frames.cache/' + cacheKey);
  const hit = await cache.match(key);
  if (hit) return hit.json();
  const data = await fn();
  await cache.put(key, new Response(JSON.stringify(data), {
    headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=' + ttlSeconds },
  }));
  return data;
}
