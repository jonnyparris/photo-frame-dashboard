#!/usr/bin/env node
// Manage gift frames. Every command is safe to re-run.
//
//   npm run frame -- new <id>        create profiles/<id>.json (from the example) and a key
//   npm run frame -- push <id>       check the profile and upload it (also after any edit)
//   npm run frame -- url <id>        print the kiosk URL for the frame
//   npm run frame -- check <id>      ask the live Worker what the frame will show
//   npm run frame -- status          when each frame last checked in, and any problems
//   npm run frame -- albums [id]     list Immich albums with their ids
//   npm run frame -- rotate <id>     new key (old one stops working); then scripts/set-kiosk-url.sh <new url>
//   npm run frame -- revoke <id>     stop a frame (lost or given away)
//   npm run frame -- rotate-signing  rotate SIGNING_KEY only (invalidates old signed Immich URLs)
//   npm run frame -- secrets         upload IMMICH_KEY* from .dev.vars (and set SIGNING_KEY if missing)
//
// Needs CLOUDFLARE_API_TOKEN for KV. Keys live in profiles/<id>.key (gitignored); the Worker
// only stores their SHA-256.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { validateProfile } from '../worker/profile.js';

const root = new URL('..', import.meta.url).pathname;
const config = readFileSync(root + 'cloudflare.config.ts', 'utf8');
const ACCOUNT = /accountId:\s*"([0-9a-f]{32})"/.exec(config)[1];
const NAMESPACE = /FRAMES:\s*bindings\.kv\(\{\s*id:\s*"([0-9a-f]{32})"/.exec(config)[1];
const IMMICH_HOST = /IMMICH_HOST:\s*bindings\.text\("([^"]+)"\)/.exec(config)[1];
const BASE = process.env.FRAMES_URL || 'https://photo-frames.jonnyparris.workers.dev';

const [cmd, id] = process.argv.slice(2);
const die = (m) => { console.error(m); process.exit(1); };
const sha = (s) => createHash('sha256').update(s).digest('hex');
const profilePath = (i) => root + 'profiles/' + i + '.json';
const keyPath = (i) => root + 'profiles/' + i + '.key';
const needId = () => { if (!/^[a-z0-9-]{1,32}$/.test(id || '')) die('usage: npm run frame -- ' + cmd + ' <id>   (a-z, 0-9, -)'); };
const readKey = (i) => existsSync(keyPath(i)) ? readFileSync(keyPath(i), 'utf8').trim() : die('no key for ' + i + ': run `npm run frame -- new ' + i + '`');
const kioskUrl = (i) => BASE + '/?k=' + readKey(i);

function devVars() {
  const out = {};
  const f = root + '.dev.vars';
  if (existsSync(f)) {
    for (const line of readFileSync(f, 'utf8').split(/\r?\n/)) {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trim());
      if (m) out[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
    }
  }
  return out;
}

function immichKeys(fromEnv = false) {
  const out = {};
  const src = fromEnv ? { ...process.env, ...devVars() } : devVars();
  for (const [k, v] of Object.entries(src)) {
    if ((k === 'IMMICH_KEY' || /^IMMICH_KEY_[A-Z0-9_]+$/.test(k)) && v) out[k] = v;
  }
  return out;
}

async function kv(method, key, body) {
  const token = process.env.CLOUDFLARE_API_TOKEN || die('set CLOUDFLARE_API_TOKEN');
  const res = await fetch('https://api.cloudflare.com/client/v4/accounts/' + ACCOUNT + '/storage/kv/namespaces/' + NAMESPACE + '/values/' + encodeURIComponent(key), {
    method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body,
  });
  if (method === 'GET' && res.status === 404) return null;
  if (!res.ok) die('KV ' + method + ' ' + key + ': HTTP ' + res.status + ' ' + (await res.text()).slice(0, 200));
  return method === 'GET' ? res.text() : null;
}

async function push(i, keyOverride) {
  const raw = JSON.parse(readFileSync(profilePath(i), 'utf8'));
  if (raw.id !== i) die('profiles/' + i + '.json has id "' + raw.id + '"; they must match');
  const p = validateProfile(raw);
  const hash = sha(keyOverride || readKey(i));
  const old = await kv('GET', 'id:' + i);
  // Write the new entry first, remove the old one while `id:` still remembers it, then switch `id:`.
  // That way a failure mid-rotation leaves the old hash recorded for a retry.
  await kv('PUT', 'frame:' + hash, JSON.stringify(raw));
  if (old && old !== hash) await kv('DELETE', 'frame:' + old);
  await kv('PUT', 'id:' + i, hash);
  console.log('pushed ' + i + ': ' + p.photos.immichAlbums.length + ' Immich + ' + p.photos.googleAlbums.length + ' Google albums, quotes ' +
    (p.quotes.sets.join('+') || 'off') + (p.quotes.sabbath ? ' + Sabbath' : '') + (p.nba ? ', NBA ' + (p.nba.team || 'all games') : '') +
    (p.calendars.length ? ', ' + p.calendars.length + ' calendar(s)' : '') + '. Live within 5 minutes.');
}

async function get(path, key) {
  const res = await fetch(BASE + path + '?k=' + encodeURIComponent(key));
  return { status: res.status, body: await res.json().catch(() => null) };
}

const commands = {
  async new() {
    needId();
    if (!existsSync(profilePath(id))) {
      const ex = JSON.parse(readFileSync(root + 'profiles/' + (existsSync(root + 'profiles/' + id + '.example.json') ? id : 'example') + '.example.json', 'utf8'));
      ex.id = id; ex.name = id;
      writeFileSync(profilePath(id), JSON.stringify(ex, null, 2) + '\n');
      console.log('wrote profiles/' + id + '.json: edit it, then `npm run frame -- push ' + id + '`');
    } else console.log('profiles/' + id + '.json already exists');
    if (!existsSync(keyPath(id))) {
      writeFileSync(keyPath(id), randomBytes(24).toString('base64url') + '\n', { mode: 0o600 });
      console.log('wrote profiles/' + id + '.key');
    }
  },
  async push() { needId(); await push(id); },
  async url() { needId(); console.log(kioskUrl(id)); },
  async rotate() {
    needId();
    // Stage the replacement key on disk first (reusing it on retry if an earlier rotate failed
    // mid-way), update KV, then atomically swap the local key file.
    const nextPath = keyPath(id) + '.next';
    const staged = existsSync(nextPath) ? readFileSync(nextPath, 'utf8').trim() : '';
    const nextKey = /^[A-Za-z0-9_-]{32}$/.test(staged)
      ? staged
      : (() => { const k = randomBytes(24).toString('base64url'); writeFileSync(nextPath, k + '\n', { mode: 0o600 }); return k; })();
    await push(id, nextKey);
    renameSync(nextPath, keyPath(id));
    console.log('new URL (set it on the frame with scripts/set-kiosk-url.sh):\n' + kioskUrl(id));
  },
  async revoke() {
    needId();
    const hash = await kv('GET', 'id:' + id);
    if (!hash) die('no live key for ' + id);
    await kv('DELETE', 'frame:' + hash);
    await kv('DELETE', 'id:' + id);
    console.log('revoked ' + id + '; the frame stops at its next poll (up to 6 min once online; cached data lasts while offline). For a lost frame, also run `npm run frame -- rotate-signing` to reject old Immich URLs at the edge.');
  },
  async check() {
    needId();
    let failed = false;
    const fail = (m) => { console.error('FAIL: ' + m); failed = true; };
    const key = readKey(id);
    const frame = await get('/api/frame', key);
    if (frame.status !== 200) die('/api/frame: HTTP ' + frame.status + ' ' + JSON.stringify(frame.body) + (frame.status === 401 ? '\n(run push first?)' : ''));
    console.log('profile:', JSON.stringify(frame.body.profile));
    const photos = await get('/api/photos', key);
    if (photos.status !== 200) fail('photos: HTTP ' + photos.status + ' ' + JSON.stringify(photos.body));
    else {
      console.log('photos: ' + photos.body.photos.length);
      if (!photos.body.photos.length) fail('0 photos returned');
      for (const s of photos.body.sources) {
        console.log('  ' + s.kind + ': ' + s.count + (s.age != null ? ' (refreshed ' + s.age + ' min ago)' : '') + (s.error ? '  ERROR ' + s.error : ''));
        if (s.error) fail(s.kind + ' source error: ' + s.error);
      }
      const first = photos.body.photos[0];
      if (first) {
        const img = await fetch(first.src.startsWith('/') ? BASE + first.src : first.src);
        const bytes = (await img.arrayBuffer()).byteLength;
        console.log('  first image: HTTP ' + img.status + ' ' + img.headers.get('content-type') + ' ' + bytes + ' bytes');
        if (!img.ok || !(img.headers.get('content-type') || '').startsWith('image/') || !bytes) fail('first image did not load');
      }
    }
    const q = await get('/api/quote', key);
    if (q.status !== 200) fail('quote: HTTP ' + q.status);
    else console.log('quote:', q.body && q.body.quote ? '"' + q.body.quote.text.slice(0, 70) + '…" ' + q.body.quote.by + (q.body.quote.greeting ? ' [' + q.body.quote.greeting + ']' : '') : 'off');
    const w = await get('/api/weather', key);
    if (w.status !== 200) fail('weather: HTTP ' + w.status);
    else console.log('weather:', w.body.now.temp + '°, code ' + w.body.now.code);
    if (frame.body.profile.nba) {
      const n = await get('/api/nba', key);
      if (n.status !== 200) fail('nba: HTTP ' + n.status);
      else console.log('nba:', n.body.games.length + ' games, next ' + (n.body.next ? n.body.next.away.abbr + '@' + n.body.next.home.abbr + ' ' + n.body.next.start : '-'));
    }
    if (frame.body.profile.calendar) {
      const c = await get('/api/calendar', key);
      if (c.status !== 200) fail('calendar: HTTP ' + c.status);
      else {
        console.log('calendar:', c.body.events.length + ' events in the next 14 days');
        for (const err of c.body.errors || []) fail('calendar feed: ' + err);
      }
    }
    if (failed) process.exit(1);
  },
  async status() {
    const ids = readdirSync(root + 'profiles').filter((f) => f.endsWith('.json') && !f.endsWith('.example.json')).map((f) => f.slice(0, -5));
    for (const i of ids) {
      const raw = await kv('GET', 'seen:' + i);
      if (!raw) { console.log(i + ': never checked in'); continue; }
      const s = JSON.parse(raw);
      const mins = Math.round((Date.now() - s.t) / 60e3);
      console.log(i + ': last seen ' + (mins < 90 ? mins + ' min' : Math.round(mins / 60) + ' h') + ' ago, ' + s.photos + ' photos, screen ' + s.screen + ', build ' + s.build + (s.note ? '\n    problems: ' + s.note : ''));
    }
    console.log('(frames check in every 10 min; the record is rewritten at most every 30 min)');
  },
  async albums() {
    const keys = immichKeys(true);
    let key;
    if (id) {
      const wanted = 'IMMICH_KEY_' + id.toUpperCase().replace(/-/g, '_');
      key = keys[wanted] || keys.IMMICH_KEY || die('no ' + wanted + ' (or IMMICH_KEY) in photo-frames/.dev.vars');
    } else {
      const names = Object.keys(keys);
      key = keys.IMMICH_KEY || (names.length === 1 ? keys[names[0]] : die('pass a frame id: npm run frame -- albums <id> (keys found: ' + (names.join(', ') || 'none') + ')'));
    }
    const res = await fetch(IMMICH_HOST + '/api/albums', { headers: { 'x-api-key': key } });
    if (!res.ok) die('Immich /api/albums: HTTP ' + res.status + (res.status === 403 ? ' (the key needs album.read)' : ''));
    for (const a of await res.json()) console.log(a.id + '  ' + String(a.assetCount).padStart(5) + '  ' + a.albumName);
  },
  'rotate-signing': async () => {
    // cf workers secrets update takes --text (no stdin mode in beta.12; single-user laptop).
    execFileSync('npx', ['cf', 'workers', 'secrets', 'update', 'SIGNING_KEY', '--worker', 'photo-frames', '--type', 'secret_text', '--text', randomBytes(32).toString('base64url')],
      { cwd: root, stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: ACCOUNT } });
    console.log('rotated SIGNING_KEY (active frames pick up new image URLs within 30 min)');
  },
  async secrets() {
    const keys = immichKeys(false);
    const names = Object.keys(keys);
    if (!names.length) die('put IMMICH_KEY=... or IMMICH_KEY_<ID>=... in photo-frames/.dev.vars first');
    const put = (name, value) => execFileSync('npx', ['cf', 'workers', 'secrets', 'update', name, '--worker', 'photo-frames', '--type', 'secret_text', '--text', value],
      { cwd: root, stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: ACCOUNT } });
    for (const name of names) put(name, keys[name]);
    const raw = execFileSync('npx', ['cf', 'workers', 'secrets', 'list', '--worker', 'photo-frames'],
      { cwd: root, encoding: 'utf8', env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: ACCOUNT } });
    let list;
    try { list = JSON.parse(raw); } catch { die('unexpected output from `cf workers secrets list`; not touching SIGNING_KEY'); }
    if (!Array.isArray(list) || !list.every((s) => s && typeof s.name === 'string' && s.name)) {
      die('unexpected JSON from `cf workers secrets list`; not touching SIGNING_KEY');
    }
    if (!list.some((s) => s && s.name === 'SIGNING_KEY')) put('SIGNING_KEY', randomBytes(32).toString('base64url'));
    console.log('updated ' + names.join(', ') + ' on photo-frames');
  },
};

(commands[cmd] || (() => die(readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1, 15).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'))))().catch((e) => die(e.message));
