// Everything on a frame that is not a photo: weather, the daily quote, NBA games, calendar.
import ICAL from 'ical.js';
import calm from '../quotes/calm.json';
import bible from '../quotes/bible-kjv.json';
import { dayNumber, edgeCached, localParts, shiftYmd } from './util.js';

// ---------------------------------------------------------------- weather (Open-Meteo, no key)
export async function weather(profile) {
  const { lat, lon, tz } = profile.location;
  const slot = Math.floor(Date.now() / 900e3); // 15 minutes
  return edgeCached('weather/' + lat + ',' + lon + '/' + tz + '/' + slot, 900, async () => {
    const url = 'https://api.open-meteo.com/v1/forecast?latitude=' + lat + '&longitude=' + lon +
      '&current=temperature_2m,apparent_temperature,weather_code,is_day,wind_speed_10m' +
      '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset' +
      '&timezone=' + encodeURIComponent(tz) + '&forecast_days=5&past_days=1';
    const res = await fetch(url);
    if (!res.ok) throw new Error('open-meteo HTTP ' + res.status);
    const d = await res.json();
    const c = d.current, dl = d.daily;
    // past_days=1: index 0 is yesterday (kept for its sunset), 1 is today.
    const days = dl.time.map((date, i) => ({
      date,
      hi: Math.round(dl.temperature_2m_max[i]),
      lo: Math.round(dl.temperature_2m_min[i]),
      code: dl.weather_code[i],
      rain: Math.round(dl.precipitation_probability_max[i] || 0),
      sunrise: dl.sunrise[i],
      sunset: dl.sunset[i],
    }));
    return {
      now: { temp: Math.round(c.temperature_2m), feels: Math.round(c.apparent_temperature), code: c.weather_code, day: !!c.is_day, wind: Math.round(c.wind_speed_10m) },
      days,
    };
  });
}

// ---------------------------------------------------------------- daily quote
// Sabbath runs from Friday sunset to Saturday sunset, local time. Sunsets come from the
// weather data; without it, 18:00 is used.
export function inSabbath(now, tz, days) {
  const p = localParts(now, tz);
  const sunset = (ymd) => {
    const d = (days || []).find((x) => x.date === ymd);
    return d && d.sunset ? d.sunset : ymd + 'T18:00';
  };
  if (p.weekday === 'Fri') return p.local >= sunset(p.ymd);
  if (p.weekday === 'Sat') return p.local < sunset(p.ymd);
  return false;
}

const POOLS = { serenity: calm.serenity, family: calm.family, bible: bible.daily };

// Convert a wall-clock string ("YYYY-MM-DDTHH:MM") in `tz` to a UTC epoch ms.
function localToMs(localStr, tz) {
  const [d, t] = localStr.split('T');
  const [y, m, day] = d.split('-').map(Number);
  const [h, min] = t.split(':').map(Number);
  const guess = Date.UTC(y, m - 1, day, h, min);
  const seen = localParts(new Date(guess), tz).local;
  const [sd, st] = seen.split('T');
  const [sy, sm, sday] = sd.split('-').map(Number);
  const [sh, smin] = st.split(':').map(Number);
  return guess + (guess - Date.UTC(sy, sm - 1, sday, sh, smin));
}

// One quote per local day. With several sets the days take turns between them, and each set
// walks its list in order, so nothing repeats until the whole list has been shown.
// `until` is the UTC ms when this quote stops applying (midnight, or Friday/Saturday sunset).
export function pickQuote(profile, now, days) {
  const tz = profile.location.tz;
  const p = localParts(now, tz);
  const sunset = (ymd) => {
    const d = (days || []).find((x) => x.date === ymd);
    return d && d.sunset ? d.sunset : ymd + 'T18:00';
  };
  if (profile.quotes.sabbath && inSabbath(now, tz, days)) {
    // Saturday belongs to the Sabbath that began the evening before.
    const start = p.weekday === 'Sat' ? shiftYmd(p.ymd, -1) : p.ymd;
    const sat = p.weekday === 'Sat' ? p.ymd : shiftYmd(p.ymd, 1);
    const week = Math.floor(dayNumber(start) / 7);
    const q = bible.sabbath[week % bible.sabbath.length];
    return { ...q, kind: 'sabbath', greeting: 'Happy Sabbath', until: localToMs(sunset(sat), tz) };
  }
  const sets = profile.quotes.sets;
  if (!sets.length) return null;
  const n = dayNumber(p.ymd);
  const set = sets[n % sets.length];
  const pool = POOLS[set];
  const q = pool[Math.floor(n / sets.length) % pool.length];
  const untilLocal = profile.quotes.sabbath && p.weekday === 'Fri' ? sunset(p.ymd) : shiftYmd(p.ymd, 1) + 'T00:00';
  return { ...q, kind: set, until: localToMs(untilLocal, tz) };
}

// ---------------------------------------------------------------- NBA (ESPN's public JSON)
const ESPN = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba';

function side(c) {
  return {
    abbr: c.team.abbreviation,
    name: c.team.shortDisplayName || c.team.displayName,
    logo: c.team.logo || (c.team.logos && c.team.logos[0] && c.team.logos[0].href) || '',
    score: c.score != null ? Number(typeof c.score === 'object' ? c.score.value : c.score) : null,
    record: c.records && c.records[0] ? c.records[0].summary : (c.record && c.record[0] ? c.record[0].displayValue : ''),
  };
}

export function mapGame(ev) {
  const comp = ev.competitions[0];
  const home = comp.competitors.find((c) => c.homeAway === 'home');
  const away = comp.competitors.find((c) => c.homeAway === 'away');
  const st = (comp.status || ev.status).type;
  return { id: ev.id, start: ev.date, state: st.state, detail: st.shortDetail, home: side(home), away: side(away) };
}

export async function nba(profile, now = new Date()) {
  const team = profile.nba.team;
  const slot = Math.floor(Date.now() / 300e3); // 5 minutes
  return edgeCached('nba/' + (team || 'all') + '/' + slot, 300, async () => {
    // ESPN days are US Eastern. Yesterday holds last night's results; today and tomorrow
    // hold what is coming up (most games tip off between midnight and 4am UK time).
    const today = localParts(now, 'America/New_York').ymd;
    const dates = [shiftYmd(today, -1), today, shiftYmd(today, 1)];
    const boards = await Promise.all(dates.map(async (d) => {
      const res = await fetch(ESPN + '/scoreboard?dates=' + d.replace(/-/g, ''));
      if (!res.ok) throw new Error('espn scoreboard HTTP ' + res.status);
      return (await res.json()).events || [];
    }));
    const games = boards.flat().map(mapGame);
    let last = null, next = null;
    if (team) {
      const res = await fetch(ESPN + '/teams/' + team.toLowerCase() + '/schedule');
      if (res.ok) {
        const evs = ((await res.json()).events || []).map(mapGame);
        last = evs.filter((g) => g.state === 'post').pop() || null;
        next = evs.find((g) => g.state !== 'post') || null;
      }
    }
    return { team, games, last, next };
  });
}

// ---------------------------------------------------------------- calendars (ICS)
function isCancelled(ev) {
  const st = ev.component && ev.component.getFirstPropertyValue('status');
  return String(st || '').toUpperCase() === 'CANCELLED';
}

export function expandEvents(vevents, from, to, label = '') {
  const parsed = [];
  // Pass { exceptions: [] } so ical.js doesn't scan the parent VCALENDAR across unrelated UIDs.
  for (const v of vevents) { try { parsed.push(new ICAL.Event(v, { exceptions: [] })); } catch { /* skip broken */ } }
  const masters = new Map();
  const exceptionsByUid = new Map();
  const orphans = [];
  for (const ev of parsed) if (!ev.isRecurrenceException()) masters.set(ev.uid || Symbol(), ev);
  for (const ev of parsed) {
    if (!ev.isRecurrenceException()) continue;
    if (ev.uid && masters.has(ev.uid)) {
      if (!exceptionsByUid.has(ev.uid)) exceptionsByUid.set(ev.uid, []);
      exceptionsByUid.get(ev.uid).push(ev);
    } else orphans.push(ev);
  }
  const out = [];
  const emit = (ev, startDate, endDate) => {
    if (!startDate || isCancelled(ev)) return;
    const start = startDate.toJSDate();
    const allDay = !!startDate.isDate;
    let dur = allDay ? 864e5 : 3600e3;
    if (endDate) dur = endDate.toJSDate() - start;
    else if (ev.duration) dur = ev.duration.toSeconds() * 1000;
    if (start.getTime() + dur < from.getTime() || start > to) return;
    out.push({ title: (ev.summary || '').trim() || '(no title)', start: start.toISOString(), end: new Date(start.getTime() + dur).toISOString(), allDay, label });
  };
  for (const [uid, ev] of masters) {
    if (!ev.startDate) continue;
    const excs = exceptionsByUid.get(uid) || [];
    const overridden = new Set();
    for (const ex of excs) {
      if (ex.recurrenceId) overridden.add(ex.recurrenceId.toUnixTime());
      // Emit valid moved exceptions directly so a future occurrence moved into [from, to] is seen,
      // and a cancelled exception without DTSTART never crashes getOccurrenceDetails.
      if (!isCancelled(ex) && ex.startDate) emit(ex, ex.startDate, ex.endDate);
    }
    if (ev.isRecurring()) {
      let it;
      try { it = ev.iterator(); } catch { continue; }
      for (let n, guard = 0; (n = it.next()) && guard++ < 20000; ) {
        if (n.toJSDate() > to) break;
        if (overridden.has(n.toUnixTime())) continue;
        try {
          const occ = ev.getOccurrenceDetails(n);
          emit(occ.item, occ.startDate, occ.endDate);
        } catch { /* skip malformed occurrence */ }
      }
    } else emit(ev, ev.startDate, ev.endDate);
  }
  for (const ev of orphans) if (ev.startDate) emit(ev, ev.startDate, ev.endDate);
  return out;
}

export async function calendar(profile) {
  const slot = Math.floor(Date.now() / 900e3);
  return edgeCached('cal/' + profile.id + '/' + slot, 900, async () => {
    const from = new Date(), to = new Date(Date.now() + 14 * 864e5);
    const errors = [];
    const lists = await Promise.all(profile.calendars.map(async (c) => {
      try {
        const res = await fetch(c.url, { headers: { 'user-agent': 'photo-frames/1.0' } });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const comp = new ICAL.Component(ICAL.parse(await res.text()));
        return expandEvents(comp.getAllSubcomponents('vevent'), from, to, c.label);
      } catch (e) {
        const tag = c.label || 'calendar';
        console.log('CALENDAR ' + profile.id + ' ' + tag + ': ' + e.message);
        errors.push(tag + ': ' + (/^HTTP \d+$/.test(e.message) ? e.message : 'unavailable'));
        return [];
      }
    }));
    return { events: lists.flat().sort((a, b) => (a.start < b.start ? -1 : 1)).slice(0, 12), errors: errors.length ? errors : undefined };
  });
}
