// Frame profiles: what one frame shows. Stored in KV as `frame:<sha256(key)>`.
// validateProfile is used by scripts/frame.mjs before upload and by the Worker on read,
// so a hand-edited profile fails loudly at upload, not silently on the wall.

export const QUOTE_SETS = ['serenity', 'family', 'bible'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

function fail(msg) { throw new Error('profile: ' + msg); }

export function validateProfile(p) {
  if (!p || typeof p !== 'object') fail('not an object');
  if (!/^[a-z0-9-]{1,32}$/.test(p.id || '')) fail('id must be 1-32 chars of a-z, 0-9 or -');
  const loc = p.location || {};
  if (typeof loc.lat !== 'number' || typeof loc.lon !== 'number') fail('location.lat and location.lon must be numbers');
  try { new Intl.DateTimeFormat('en-GB', { timeZone: loc.tz }); } catch { fail('location.tz is not a time zone: ' + loc.tz); }
  if (!loc.tz) fail('location.tz is required');

  const photos = p.photos || {};
  const immich = photos.immichAlbums || [];
  const google = photos.googleAlbums || [];
  if (!Array.isArray(immich) || immich.some((id) => !UUID.test(id))) fail('photos.immichAlbums must be Immich album UUIDs');
  if (!Array.isArray(google) || google.some((u) => !/^https:\/\/(photos\.app\.goo\.gl|photos\.google\.com\/share)\//.test(u))) {
    fail('photos.googleAlbums must be Google Photos share links (https://photos.app.goo.gl/...)');
  }
  if (!immich.length && !google.length) fail('add at least one album to photos.immichAlbums or photos.googleAlbums');

  const q = p.quotes || { sets: [] };
  if (!Array.isArray(q.sets) || q.sets.some((s) => !QUOTE_SETS.includes(s))) fail('quotes.sets must be from ' + QUOTE_SETS.join(', '));

  if (p.nba && p.nba.team != null && !/^[A-Z]{2,4}$/.test(p.nba.team)) fail('nba.team must be an ESPN abbreviation like BOS, or null');
  for (const c of p.calendars || []) {
    if (!c || !/^(https?|webcal):\/\//.test(c.url || '')) fail('calendars[].url must be an ICS link');
  }
  if (p.night && (!HHMM.test(p.night.from || '') || !HHMM.test(p.night.to || ''))) fail('night.from and night.to must be HH:MM');
  if (p.clock && !['12h', '24h'].includes(p.clock)) fail('clock must be 12h or 24h');

  return {
    id: p.id,
    name: p.name || p.id,
    location: { name: loc.name || '', lat: loc.lat, lon: loc.lon, tz: loc.tz },
    clock: p.clock || '24h',
    interval: Math.max(8, Math.min(600, Number(p.interval) || 30)),
    photos: { immichAlbums: immich, googleAlbums: google },
    quotes: { sets: q.sets, sabbath: !!q.sabbath, every: Math.max(2, Number(q.every) || 8) },
    nba: p.nba ? { team: p.nba.team || null, every: Math.max(2, Number(p.nba.every) || 10) } : null,
    calendars: (p.calendars || []).map((c) => ({ url: c.url.replace(/^webcal:/, 'https:'), label: c.label || '' })),
    calendarEvery: Math.max(2, Number(p.calendarEvery) || 12),
    night: p.night ? { from: p.night.from, to: p.night.to } : null,
  };
}

// What the page needs. Album ids and calendar links stay in the Worker.
export function publicProfile(p) {
  return {
    id: p.id, name: p.name, location: { name: p.location.name, tz: p.location.tz },
    clock: p.clock, interval: p.interval,
    quotes: { on: p.quotes.sets.length > 0 || p.quotes.sabbath, every: p.quotes.every },
    nba: p.nba ? { team: p.nba.team, every: p.nba.every } : null,
    calendar: p.calendars.length ? { every: p.calendarEvery } : null,
    night: p.night,
  };
}
