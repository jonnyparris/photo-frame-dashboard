import { describe, expect, it } from 'vitest';
import ICAL from 'ical.js';
import { expandEvents, inSabbath, mapGame, pickQuote } from '../worker/widgets.js';
import { validateProfile } from '../worker/profile.js';
import calm from '../quotes/calm.json';
import bible from '../quotes/bible-kjv.json';

const base = {
  id: 'mum', location: { lat: 51.45, lon: -0.98, tz: 'Europe/London' },
  photos: { googleAlbums: ['https://photos.app.goo.gl/abc'] },
};
const mum = validateProfile({ ...base, quotes: { sets: ['bible'], sabbath: true } });
const bro = validateProfile({ ...base, id: 'bro', quotes: { sets: ['serenity', 'family'] }, nba: { team: 'BOS' } });
// Winter sunsets in Reading (local, Open-Meteo format).
const days = [
  { date: '2026-12-25', sunset: '2026-12-25T15:58' },
  { date: '2026-12-26', sunset: '2026-12-26T15:59' },
];

describe('inSabbath', () => {
  const at = (iso) => inSabbath(new Date(iso), 'Europe/London', days);
  it('starts at Friday sunset and ends at Saturday sunset', () => {
    expect(at('2026-12-25T15:50:00Z')).toBe(false); // Fri 15:50
    expect(at('2026-12-25T16:00:00Z')).toBe(true); // Fri 16:00
    expect(at('2026-12-26T12:00:00Z')).toBe(true); // Sat noon
    expect(at('2026-12-26T16:05:00Z')).toBe(false); // Sat after sunset
    expect(at('2026-12-27T12:00:00Z')).toBe(false); // Sunday
  });
  it('uses 18:00 when there is no sunset data', () => {
    expect(inSabbath(new Date('2026-12-25T17:59:00Z'), 'Europe/London', null)).toBe(false);
    expect(inSabbath(new Date('2026-12-25T18:00:00Z'), 'Europe/London', null)).toBe(true);
  });
  it('follows the local clock in summer time', () => {
    // 2026-07-03 is a Friday; 20:30 BST = 19:30 UTC.
    const summer = [{ date: '2026-07-03', sunset: '2026-07-03T21:20' }];
    expect(inSabbath(new Date('2026-07-03T20:10:00Z'), 'Europe/London', summer)).toBe(false);
    expect(inSabbath(new Date('2026-07-03T20:25:00Z'), 'Europe/London', summer)).toBe(true);
  });
});

describe('pickQuote', () => {
  it('gives mum a Bible verse on weekdays and a Sabbath verse with a greeting on the Sabbath', () => {
    const wed = pickQuote(mum, new Date('2026-12-23T10:00:00Z'), days);
    expect(bible.daily).toContainEqual({ text: wed.text, by: wed.by });
    const sat = pickQuote(mum, new Date('2026-12-26T10:00:00Z'), days);
    expect(sat.greeting).toBe('Happy Sabbath');
    expect(bible.sabbath).toContainEqual({ text: sat.text, by: sat.by });
    // Friday evening and Saturday morning are the same Sabbath, so the same verse.
    expect(pickQuote(mum, new Date('2026-12-25T20:00:00Z'), days).text).toBe(sat.text);
    // `until` lands on Saturday sunset during Sabbath, and Friday sunset on Friday morning.
    expect(new Date(sat.until).toISOString()).toBe('2026-12-26T15:59:00.000Z');
    const fri = pickQuote(mum, new Date('2026-12-25T10:00:00Z'), days);
    expect(new Date(fri.until).toISOString()).toBe('2026-12-25T15:58:00.000Z');
  });
  it('is stable through a day and changes the next day', () => {
    const a = pickQuote(bro, new Date('2026-12-23T00:05:00Z'));
    const b = pickQuote(bro, new Date('2026-12-23T23:55:00Z'));
    const c = pickQuote(bro, new Date('2026-12-24T09:00:00Z'));
    expect(a).toEqual(b);
    expect(c.text).not.toBe(a.text);
  });
  it('alternates sets day by day and covers every quote in each set before repeating', () => {
    expect(calm.serenity.length).toBe(calm.family.length);
    const seen = new Set();
    const n = calm.serenity.length + calm.family.length;
    for (let i = 0; i < n; i++) seen.add(pickQuote(bro, new Date(Date.UTC(2027, 0, 1 + i, 12))).text);
    expect(seen.size).toBe(n);
  });
  it('never gives bro a Sabbath card', () => {
    expect(pickQuote(bro, new Date('2026-12-26T10:00:00Z'), days).greeting).toBeUndefined();
  });
});

describe('quote data', () => {
  it('has no empty or duplicate entries', () => {
    const all = [...calm.serenity, ...calm.family, ...bible.daily, ...bible.sabbath];
    for (const q of all) { expect(q.text.length).toBeGreaterThan(10); expect(q.by.length).toBeGreaterThan(2); }
    const daily = [...calm.serenity, ...calm.family, ...bible.daily].map((q) => q.text);
    expect(new Set(daily).size).toBe(daily.length);
  });
});

describe('validateProfile', () => {
  it('rejects mistakes a hand edit is likely to make', () => {
    expect(() => validateProfile({ ...base, photos: {} })).toThrow(/at least one album/);
    expect(() => validateProfile({ ...base, photos: { immichAlbums: ['not-a-uuid'] } })).toThrow(/UUID/);
    expect(() => validateProfile({ ...base, location: { ...base.location, tz: 'Reading' } })).toThrow(/time zone/);
    expect(() => validateProfile({ ...base, quotes: { sets: ['psalms'] } })).toThrow(/quotes.sets/);
    expect(() => validateProfile({ ...base, nba: { team: 'celtics' } })).toThrow(/nba.team/);
    expect(() => validateProfile({ ...base, night: { from: '11pm', to: '7am' } })).toThrow(/HH:MM/);
  });
  it('fills defaults', () => {
    const p = validateProfile(base);
    expect(p.clock).toBe('24h');
    expect(p.interval).toBe(30);
    expect(p.quotes).toEqual({ sets: [], sabbath: false, every: 8 });
    expect(p.nba).toBeNull();
  });
});

describe('mapGame', () => {
  it('reads an ESPN scoreboard event', () => {
    const g = mapGame({
      id: '1', date: '2026-12-25T19:30Z', status: { type: { state: 'post', shortDetail: 'Final' } },
      competitions: [{ competitors: [
        { homeAway: 'home', score: '112', team: { abbreviation: 'BOS', shortDisplayName: 'Celtics', logo: 'b.png' }, records: [{ summary: '20-8' }] },
        { homeAway: 'away', score: '104', team: { abbreviation: 'MIA', shortDisplayName: 'Heat', logo: 'm.png' } },
      ] }],
    });
    expect(g).toMatchObject({ state: 'post', home: { abbr: 'BOS', score: 112, record: '20-8' }, away: { abbr: 'MIA', score: 104 } });
  });
});

describe('expandEvents', () => {
  it('skips cancelled events, applies UID-scoped exceptions, handles DTSTART-less cancel and window-crossing moves, and reaches a 4-year daily series', () => {
    const ics = [
      'BEGIN:VCALENDAR', 'VERSION:2.0',
      'BEGIN:VEVENT', 'UID:long', 'DTSTART:20220101T080000Z', 'DTEND:20220101T083000Z', 'SUMMARY:School run', 'RRULE:FREQ=DAILY', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:other', 'DTSTART:20261225T080000Z', 'DTEND:20261225T083000Z', 'SUMMARY:Other series', 'RRULE:FREQ=DAILY;COUNT=2', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:long', 'RECURRENCE-ID:20261225T080000Z', 'DTSTART:20261225T100000Z', 'DTEND:20261225T103000Z', 'SUMMARY:Late start', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:long', 'RECURRENCE-ID:20261226T080000Z', 'STATUS:CANCELLED', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:long', 'RECURRENCE-ID:20270120T080000Z', 'DTSTART:20261226T150000Z', 'DTEND:20261226T160000Z', 'SUMMARY:Moved early', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:canc', 'DTSTART:20261225T140000Z', 'DTEND:20261225T150000Z', 'SUMMARY:Cancelled club', 'STATUS:CANCELLED', 'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    const vevents = new ICAL.Component(ICAL.parse(ics)).getAllSubcomponents('vevent');
    const out = expandEvents(vevents, new Date('2026-12-24T00:00:00Z'), new Date('2026-12-26T23:59:00Z'), 'School')
      .sort((a, b) => a.start.localeCompare(b.start) || a.title.localeCompare(b.title));
    expect(out.map((e) => [e.title, e.start])).toEqual([
      ['School run', '2026-12-24T08:00:00.000Z'],
      ['Other series', '2026-12-25T08:00:00.000Z'],
      ['Late start', '2026-12-25T10:00:00.000Z'],
      ['Other series', '2026-12-26T08:00:00.000Z'],
      ['Moved early', '2026-12-26T15:00:00.000Z'],
    ]);
  });
});
