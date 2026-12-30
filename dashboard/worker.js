// Home HQ dashboard API worker. Serves the static SPA (via ASSETS) and a small set of
// guarded JSON endpoints that pull private/third-party data the WebView cannot fetch directly:
//   /api/calendar  — the family Google Calendar (private ICS), parsed + recurring events expanded
//   /api/weather   — Open-Meteo forecast for a fixed location, reshaped to the app's weather model
//   /api/stock     — Cloudflare (NET) quote + 5-day closes from Yahoo Finance
//   /api/news      — Portugal, UK, World & Tech, and Grafana English RSS headlines
//   /api/pt-quiz   — daily 5-word topical B2 European Portuguese vocab quiz (Workers AI + fallback)
//   /api/photos    — list of photos in the R2 bucket (empty until the owner uploads some)
//   /api/ha/config — Home Assistant URL + long-lived token, for LAN-only direct calls from the frame
//   /api/config    — feature flags so the client can hide unconfigured sections
//
// Every /api/* route requires the shared dashboard key (?k=... or Authorization: Bearer ...).
// The key lives in the frame's URL, so the static assets stay public but the data stays private.
import ICAL from 'ical.js';

const ALMADA = { lat: 38.679, lon: -9.157 }; // Almada, Portugal

// Portugal public holidays (national; covers Almada/Lisbon). Public calendar, no secret needed.
const PORTUGAL_HOLIDAYS_ICS =
  'https://calendar.google.com/calendar/ical/en-gb.portuguese%23holiday%40group.v.calendar.google.com/public/basic.ics';

function json(data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function unauthorized() {
  return json({ error: 'unauthorized' }, 401);
}

// Short caller tag so wrangler tail can tell the frame from the laptop.
function callerId(request) {
  const url = new URL(request.url);
  return url.searchParams.get('k') ? 'frame' : 'other';
}

// The frame reports HA failures here so we can diagnose without adb.
async function diag(request) {
  try {
    const body = await request.json();
    console.log('DIAG [' + callerId(request) + '] ' + (body.msg || ''));
  } catch (e) {
    console.log('DIAG bad body');
  }
  return json({ ok: true });
}

function authorized(request, env) {
  if (!env.DASHBOARD_KEY) return false;
  const url = new URL(request.url);
  if (url.searchParams.get('k') === env.DASHBOARD_KEY) return true;
  const auth = request.headers.get('authorization') || '';
  return auth === 'Bearer ' + env.DASHBOARD_KEY;
}

// ---------------------------------------------------------------- calendar
function expandEvents(vevents, from, to, extra) {
  const out = [];
  for (const vevent of vevents) {
    let ev;
    try { ev = new ICAL.Event(vevent); } catch (e) { continue; }
    if (ev.status && String(ev.status).toUpperCase() === 'CANCELLED') continue;
    const title = (ev.summary || '').trim() || '(no title)';
    const loc = (ev.location || '').trim();
    const uid = ev.uid || '';
    const startJs = ev.startDate ? ev.startDate.toJSDate() : null;
    if (!startJs) continue;
    const allDay = !!ev.startDate.isDate;
    // Duration: DTEND/DURATION, or a sensible default.
    let durMs = 3600e3;
    if (ev.duration) durMs = ev.duration.toSeconds() * 1000;
    else if (ev.endDate) durMs = ev.endDate.toJSDate() - startJs;
    else if (allDay) durMs = 24 * 3600e3;

    const occurrences = [];
    if (ev.isRecurring()) {
      let it;
      try { it = ev.iterator(); } catch (e) { continue; }
      let next;
      let guard = 0;
      while ((next = it.next()) && guard++ < 2000) {
        const s = next.toJSDate();
        if (s > to) break;
        if (s.getTime() + durMs >= from.getTime()) occurrences.push(s);
      }
    } else {
      if (startJs.getTime() + durMs >= from.getTime() && startJs <= to) occurrences.push(startJs);
    }
    for (const s of occurrences) {
      out.push(Object.assign({ id: uid + '#' + s.getTime(), uid, start: s.toISOString(), end: new Date(s.getTime() + durMs).toISOString(), allDay, title, loc }, extra));
    }
  }
  out.sort(function (a, b) { return a.start < b.start ? -1 : a.start > b.start ? 1 : 0; });
  return out;
}

// Normalized title for cross-calendar de-duplication: lowercase, diacritics and punctuation
// stripped, so "São João's Party" and "sao joaos party" match.
function normTitle(s) {
  return (s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ').trim();
}

function overlaps(a, b) {
  return a.start < b.end && b.start < a.end;
}

async function calendar(env) {
  if (!env.CALENDAR_ICS_URL) return json({ error: 'not configured' }, 404);
  const now = new Date();
  const from = new Date(now.getTime() - 30 * 864e5);
  const to = new Date(now.getTime() + 90 * 864e5);
  const cache = caches.default;
  const cacheKey = 'https://homehq.local/api/calendar?v=3&t=' + Math.floor(now.getTime() / 600000);
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  // Family + Sarah's calendar + public holidays, fetched in parallel. A failing secondary
  // source is skipped; the family feed failing fails the endpoint so clients keep their cache.
  const sources = [
    ['family', env.CALENDAR_ICS_URL, null],
    ['sarah', env.SARAH_CALENDAR_ICS_URL, { people: ['sarah'] }],
    ['holiday', PORTUGAL_HOLIDAYS_ICS, { kind: 'holiday', people: '*' }],
  ].filter((s) => s[1]);
  const parsed = await Promise.all(sources.map(async ([name, url, extra]) => {
    try {
      const res = await fetch(url, { headers: { 'user-agent': 'HomeHQ/1.0 (+frame dashboard)' } });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const text = await res.text();
      const vevents = new ICAL.Component(ICAL.parse(text)).getAllSubcomponents('vevent');
      return { name, events: expandEvents(vevents, from, to, extra) };
    } catch (e) {
      return { name, events: [], error: String(e.message || e) };
    }
  }));
  const byName = Object.fromEntries(parsed.map((p) => [p.name, p]));
  if (byName.family.error) return json({ error: 'ics fetch failed', detail: byName.family.error }, 502);
  const family = byName.family.events;
  const sarah = byName.sarah ? byName.sarah.events : [];
  const holidays = byName.holiday ? byName.holiday.events : [];

  // De-duplicate: an event in both the family and Sarah's calendars is one event both parents
  // attend — keep the family copy, widen it to everyone (people: '*'), and drop Sarah's copy.
  // Holidays already on a personal calendar are dropped too, so busy days stay uncluttered.
  const events = family.slice();
  const byTitle = new Map();
  const index = (e) => {
    const k = normTitle(e.title);
    if (!k) return;
    if (!byTitle.has(k)) byTitle.set(k, []);
    byTitle.get(k).push(e);
  };
  events.forEach(index);
  let merged = 0, droppedHolidays = 0;
  for (const ev of sarah) {
    const dup = (byTitle.get(normTitle(ev.title)) || []).find((f) => overlaps(f, ev));
    if (dup) { dup.people = '*'; merged++; continue; }
    events.push(ev);
    index(ev);
  }
  for (const ev of holidays) {
    if ((byTitle.get(normTitle(ev.title)) || []).some((f) => overlaps(f, ev))) { droppedHolidays++; continue; }
    events.push(ev);
    index(ev);
  }

  // School events created by the n8n school-emails workflow are titled "[Child] Title".
  // Tag them with the child so the UI colours them per kid instead of as generic family events.
  const CHILD = { xavier: 'xavi', xavi: 'xavi', blaise: 'blaise' };
  for (const ev of events) {
    const m = /^\[(\w+)\]\s*(.*)$/.exec(ev.title);
    if (m && CHILD[m[1].toLowerCase()]) { ev.child = CHILD[m[1].toLowerCase()]; ev.kind = ev.kind || 'school'; }
  }
  events.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));

  const resp = json({
    events,
    from: from.toISOString(),
    to: to.toISOString(),
    sources: { family: family.length, sarah: sarah.length, holidays: holidays.length, merged, droppedHolidays },
  });
  resp.headers.set('cache-control', 'public, max-age=600');
  await cache.put(cacheKey, resp.clone());
  return resp;
}

// ---------------------------------------------------------------- weather
function wmo(code) {
  if (code === 0) return 'clear';
  if (code === 1 || code === 2) return 'partly';
  if (code === 3 || code === 45 || code === 48) return 'cloud';
  if (code >= 51 && code <= 67) return 'rain';
  if (code >= 80 && code <= 82) return 'rain';
  if (code >= 95) return 'rain';
  if (code >= 71 && code <= 77) return 'snow';
  if (code === 85 || code === 86) return 'snow';
  return 'cloud';
}

async function weather() {
  const now = new Date();
  const cache = caches.default;
  const cacheKey = 'https://homehq.local/api/weather?v=2&t=' + Math.floor(now.getTime() / 900000);
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  const url = 'https://api.open-meteo.com/v1/forecast?latitude=' + ALMADA.lat + '&longitude=' + ALMADA.lon +
    '&hourly=temperature_2m,apparent_temperature,precipitation_probability,weathercode,relative_humidity_2m,wind_speed_10m,is_day' +
    '&daily=temperature_2m_max,temperature_2m_min,weathercode,precipitation_probability_max&timezone=auto&forecast_days=6';
  const res = await fetch(url);
  if (!res.ok) return json({ error: 'weather fetch failed' }, 502);
  const data = await res.json();
  const h = data.hourly;
  const startHour = now.getHours();
  const t = new Array(24).fill(15);
  const c = new Array(24).fill('cloud');
  const p = new Array(24).fill(0);
  for (let i = 0; i < 24 && i < h.time.length; i++) {
    const idx = (startHour + i) % 24;
    t[idx] = Math.round(h.temperature_2m[i]);
    p[idx] = Math.round(h.precipitation_probability[i] || 0);
    const code = h.weathercode[i];
    const cond = wmo(code);
    c[idx] = cond === 'clear' ? (h.is_day[i] ? 'sun' : 'moon') : (cond === 'snow' ? 'cloud' : cond);
  }
  const d = data.daily;
  const cur = 0;
  const out = {
    hi: Math.round(d.temperature_2m_max[0]),
    lo: Math.round(d.temperature_2m_min[0]),
    feels: Math.round(h.apparent_temperature[cur]),
    humidity: Math.round(h.relative_humidity_2m[cur]),
    wind: Math.round(h.wind_speed_10m[cur]),
    t: t, c: c, p: p,
    days: d.time.slice(0, 6).map(function (date, i) {
      const code = d.weathercode ? d.weathercode[i] : 3;
      return {
        date,
        hi: Math.round(d.temperature_2m_max[i]),
        lo: Math.round(d.temperature_2m_min[i]),
        cond: code === 0 ? 'sun' : wmo(code),
        rain: Math.round((d.precipitation_probability_max || [])[i] || 0),
      };
    }),
  };
  const resp = json(out);
  resp.headers.set('cache-control', 'public, max-age=900');
  await cache.put(cacheKey, resp.clone());
  return resp;
}

// ---------------------------------------------------------------- stock (Cloudflare NET)
async function stock() {
  const now = Date.now();
  const cache = caches.default;
  const cacheKey = 'https://homehq.local/api/stock?v=2&t=' + Math.floor(now / 300000);
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  const url = 'https://query1.finance.yahoo.com/v8/finance/chart/NET?range=5d&interval=1d';
  let data;
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(5000),
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; HomeHQ/1.0)', accept: 'application/json' },
    });
    if (!res.ok) return json({ error: 'stock fetch failed', status: res.status }, 502);
    data = await res.json();
  } catch {
    return json({ error: 'stock fetch failed' }, 502);
  }
  const result = data && data.chart && data.chart.result && data.chart.result[0];
  if (!result || !result.meta) return json({ error: 'stock shape unexpected' }, 502);
  const m = result.meta;
  const timestamps = Array.isArray(result.timestamp) ? result.timestamp : [];
  const rawSeries = (result.indicators && result.indicators.quote && result.indicators.quote[0] && result.indicators.quote[0].close) || [];
  const candles = [];
  for (let i = 0; i < rawSeries.length; i++) {
    const c = rawSeries[i];
    if (typeof c === 'number' && Number.isFinite(c) && c > 0) {
      candles.push({ ts: typeof timestamps[i] === 'number' ? timestamps[i] : 0, close: c });
    }
  }
  const rawCloses = candles.map((c) => c.close);
  const hasLivePrice = typeof m.regularMarketPrice === 'number' && Number.isFinite(m.regularMarketPrice) && m.regularMarketPrice > 0;
  const price = hasLivePrice ? m.regularMarketPrice : rawCloses[rawCloses.length - 1];
  if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) {
    return json({ error: 'stock shape unexpected' }, 502);
  }

  // Prefer Yahoo's explicit previousClose; otherwise derive the prior trading day's close from
  // the daily candle series without using chartPreviousClose (which precedes the 5d range).
  let refPrev = (typeof m.previousClose === 'number' && Number.isFinite(m.previousClose) && m.previousClose > 0)
    ? m.previousClose
    : null;
  if (refPrev == null && candles.length) {
    const last = candles[candles.length - 1];
    const marketDay = typeof m.regularMarketTime === 'number' ? Math.floor(m.regularMarketTime / 86400) : null;
    const lastDay = last.ts ? Math.floor(last.ts / 86400) : null;
    if (hasLivePrice && marketDay != null && lastDay != null && lastDay < marketDay) {
      // Live quote is for a newer trading day than the last completed candle in the series.
      refPrev = last.close;
    } else if (candles.length >= 2) {
      // Last candle is today's (or the latest closed session on weekends/holidays), so prior day is len - 2.
      refPrev = candles[candles.length - 2].close;
    }
  }
  if (refPrev == null) refPrev = price;
  const change = price - refPrev;
  const changePct = refPrev ? (change / refPrev) * 100 : 0;

  const resp = json({
    symbol: m.symbol || 'NET',
    currency: m.currency || 'USD',
    price: Number(price.toFixed(2)),
    prevClose: Number(refPrev.toFixed(2)),
    change: Number(change.toFixed(2)),
    changePct: Number(changePct.toFixed(2)),
    marketState: m.marketState || '',
    closes: rawCloses.map((n) => Number(n.toFixed(2))),
    ts: now,
  });
  resp.headers.set('cache-control', 'public, max-age=300');
  await cache.put(cacheKey, resp.clone());
  return resp;
}

// ---------------------------------------------------------------- news (RSS feeds)
const NEWS_FEEDS = {
  portugal: [
    { name: 'Portugal News', url: 'https://www.theportugalnews.com/rss' },
    { name: 'Portugal', url: 'https://news.google.com/rss/search?q=Portugal&hl=en-GB&gl=GB&ceid=GB:en' },
  ],
  uk: [
    { name: 'BBC UK', url: 'https://feeds.bbci.co.uk/news/uk/rss.xml' },
  ],
  techWorld: [
    { name: 'BBC Tech', url: 'https://feeds.bbci.co.uk/news/technology/rss.xml' },
    { name: 'Ars Technica', url: 'https://feeds.arstechnica.com/arstechnica/technology-lab' },
    { name: 'BBC World', url: 'https://feeds.bbci.co.uk/news/world/rss.xml' },
  ],
  grafana: [
    { name: 'Grafana Blog', url: 'https://grafana.com/blog/index.xml' },
    { name: 'Google News', url: 'https://news.google.com/rss/search?q=Grafana&hl=en-GB&gl=GB&ceid=GB:en' },
  ],
};

const XML_ENTITIES = Object.assign(Object.create(null), {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  rsquo: '\u2019', lsquo: '\u2018', rdquo: '\u201D', ldquo: '\u201C',
  mdash: '\u2014', ndash: '\u2013', hellip: '\u2026',
});
function decodeEntitiesOnce(s) {
  return String(s || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code) => {
    const low = code.toLowerCase();
    if (Object.hasOwn(XML_ENTITIES, low)) return XML_ENTITIES[low];
    if (low.startsWith('#x')) {
      try { return String.fromCodePoint(parseInt(low.slice(2), 16)); } catch { return ''; }
    }
    if (low.startsWith('#')) {
      try { return String.fromCodePoint(parseInt(low.slice(1), 10)); } catch { return ''; }
    }
    return m;
  });
}

const HTML_TAG_RE = /<\/?(?:a|b|i|em|strong|u|p|br|span|div|font|img|ul|ol|li|h[1-6]|small|figure|figcaption)(?:\s+[^<>]*)?\/?>/gi;

function decodeXml(s) {
  // Decode XML entities only outside CDATA segments so mixed CDATA + escaped HTML works.
  const raw = String(s || '');
  const parts = [];
  const re = /<!\[CDATA\[([\s\S]*?)\]\]>/g;
  let last = 0, m;
  while ((m = re.exec(raw))) {
    if (m.index > last) parts.push(decodeEntitiesOnce(raw.slice(last, m.index)));
    parts.push(m[1]);
    last = m.index + m[0].length;
  }
  if (last < raw.length) parts.push(decodeEntitiesOnce(raw.slice(last)));
  const stripped = parts.join('').replace(HTML_TAG_RE, ' ');
  return decodeEntitiesOnce(stripped).replace(/\s+/g, ' ').trim();
}

function trimSummary(s, maxChars) {
  const chars = Array.from(s || '');
  if (chars.length <= maxChars) return s || '';
  const cut = chars.slice(0, maxChars).join('');
  const sp = cut.lastIndexOf(' ');
  return (sp > maxChars * 0.6 ? cut.slice(0, sp) : cut).trim() + '\u2026';
}

function xmlTag(block, tag) {
  const m = new RegExp('<' + tag + '(?:\\s[^>]*)?>([\\s\\S]*?)<\\/' + tag + '>', 'i').exec(block);
  return m ? decodeXml(m[1]) : '';
}

function parseRss(xml, defaultSource) {
  const items = [];
  const re = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let m;
  while ((m = re.exec(xml)) && items.length < 10) {
    const b = m[1];
    let title = xmlTag(b, 'title');
    if (!title) continue;
    let source = xmlTag(b, 'source') || defaultSource;
    // Google News appends " - Publisher" to titles; strip the duplicate suffix.
    if (defaultSource === 'Google News' || defaultSource === 'Portugal') {
      const dash = title.lastIndexOf(' - ');
      if (dash > 15) {
        if (!xmlTag(b, 'source')) source = title.slice(dash + 3).trim();
        title = title.slice(0, dash).trim();
      }
    }
    const rawDesc = xmlTag(b, 'description');
    const summary = rawDesc && rawDesc !== title ? trimSummary(rawDesc, 260) : '';
    const pubRaw = xmlTag(b, 'pubDate');
    const ts = pubRaw ? Date.parse(pubRaw) : 0;
    items.push({
      title,
      summary,
      source,
      pubDate: Number.isFinite(ts) && ts > 0 ? new Date(ts).toISOString() : '',
      ts: Number.isFinite(ts) ? ts : 0,
    });
  }
  return items;
}

async function fetchNewsData() {
  const now = Date.now();
  const cache = caches.default;
  const cacheKey = 'https://homehq.local/api/news?v=1&t=' + Math.floor(now / 900000);
  const hit = await cache.match(cacheKey);
  if (hit) return await hit.json();

  const fetchFeed = async (f) => {
    try {
      const res = await fetch(f.url, {
        signal: AbortSignal.timeout(5000),
        headers: { 'user-agent': 'Mozilla/5.0 (compatible; HomeHQ/1.0)', accept: 'application/rss+xml, application/xml, text/xml' },
      });
      if (!res.ok) return [];
      return parseRss(await res.text(), f.name);
    } catch {
      return [];
    }
  };

  const keys = Object.keys(NEWS_FEEDS);
  const sectionResults = await Promise.all(keys.map(async (k) => {
    const feeds = NEWS_FEEDS[k];
    const lists = await Promise.all(feeds.map(fetchFeed));
    let merged = [];
    if (k === 'portugal') {
      // Prefer Portugal News; only top up with Google News PT if needed.
      merged = lists[0].length >= 4 ? lists[0] : lists[0].concat(lists[1] || []);
    } else if (k === 'techWorld') {
      // Interleave Tech + Ars + World so all three show up cleanly.
      const max = Math.max(0, ...lists.map((l) => l.length));
      for (let i = 0; i < max; i++) {
        for (const l of lists) if (l[i]) merged.push(l[i]);
      }
    } else {
      merged = lists.flat().sort((a, b) => (b.ts || 0) - (a.ts || 0));
    }
    const seen = new Set();
    const dedup = [];
    for (const it of merged) {
      const nk = normTitle(it.title).slice(0, 60);
      if (!nk || seen.has(nk)) continue;
      seen.add(nk);
      dedup.push({ title: it.title, summary: it.summary, source: it.source, pubDate: it.pubDate });
      if (dedup.length >= 6) break;
    }
    return [k, dedup];
  }));

  const sections = Object.fromEntries(sectionResults);
  const totalItems = Object.values(sections).reduce((sum, list) => sum + list.length, 0);
  const payload = { updated: new Date(now).toISOString(), sections };
  if (totalItems > 0) {
    const resp = json(payload);
    resp.headers.set('cache-control', 'public, max-age=900');
    await cache.put(cacheKey, resp.clone());
  }
  return payload;
}

async function news() {
  return json(await fetchNewsData());
}

// ---------------------------------------------------------------- daily Portuguese B2 vocab quiz
const PT_FALLBACK_BANK = [
  { word: 'o orçamento', pos: 'noun', answer: 'the budget', choices: ['the budget', 'the forecast', 'the border', 'the election'], examplePt: 'O Parlamento debateu o orçamento do Estado esta manhã.', exampleEn: 'Parliament debated the state budget this morning.', topic: 'Politics & Economy' },
  { word: 'desencadear', pos: 'verb', answer: 'to trigger / spark', choices: ['to trigger / spark', 'to postpone', 'to dismantle', 'to conceal'], examplePt: 'O anúncio pode desencadear uma nova vaga de greves.', exampleEn: 'The announcement could trigger a new wave of strikes.', topic: 'Current Affairs' },
  { word: 'a greve', pos: 'noun', answer: 'the strike (industrial action)', choices: ['the strike (industrial action)', 'the fine', 'the drought', 'the inquiry'], examplePt: 'Os comboios sofreram atrasos devido à greve.', exampleEn: 'Trains suffered delays due to the strike.', topic: 'Portugal' },
  { word: 'abranger', pos: 'verb', answer: 'to cover / encompass', choices: ['to cover / encompass', 'to restrict', 'to surrender', 'to overtake'], examplePt: 'A nova medida vai abranger todas as empresas tecnológicas.', exampleEn: 'The new measure will cover all tech companies.', topic: 'Tech & Policy' },
  { word: 'o parecer', pos: 'noun', answer: 'formal opinion / assessment', choices: ['formal opinion / assessment', 'appearance', 'agreement', 'rumour'], examplePt: 'A comissão emitiu um parecer favorável ao projeto.', exampleEn: 'The committee issued a favourable opinion on the project.', topic: 'Governance' },
  { word: 'contornar', pos: 'verb', answer: 'to work around / bypass', choices: ['to work around / bypass', 'to enforce', 'to confirm', 'to reimburse'], examplePt: 'Os engenheiros encontraram forma de contornar o limite.', exampleEn: 'The engineers found a way to work around the limit.', topic: 'Tech' },
  { word: 'a escassez', pos: 'noun', answer: 'scarcity / shortage', choices: ['scarcity / shortage', 'surplus', 'stability', 'certainty'], examplePt: 'A escassez de habitação continua a pressionar Lisboa.', exampleEn: 'The housing shortage continues to put pressure on Lisbon.', topic: 'Portugal' },
  { word: 'adiar', pos: 'verb', answer: 'to postpone', choices: ['to postpone', 'to speed up', 'to approve', 'to cancel permanently'], examplePt: 'Decidiram adiar a votação para a próxima semana.', exampleEn: 'They decided to postpone the vote until next week.', topic: 'World' },
  { word: 'o desfecho', pos: 'noun', answer: 'the outcome / denouement', choices: ['the outcome / denouement', 'the obstacle', 'the loophole', 'the proposal'], examplePt: 'Ainda é cedo para prever o desfecho das negociações.', exampleEn: 'It is still early to predict the outcome of the negotiations.', topic: 'World' },
  { word: 'salientar', pos: 'verb', answer: 'to highlight / stress', choices: ['to highlight / stress', 'to dismiss', 'to underestimate', 'to whisper'], examplePt: 'O relatório veio salientar os riscos de cibersegurança.', exampleEn: 'The report highlighted the cybersecurity risks.', topic: 'Tech' },
  { word: 'o rendimento', pos: 'noun', answer: 'income / yield', choices: ['income / yield', 'refund', 'debt', 'tariff'], examplePt: 'O rendimento disponível das famílias subiu ligeiramente.', exampleEn: 'Households’ disposable income rose slightly.', topic: 'Economy' },
  { word: 'imprescindível', pos: 'adj', answer: 'indispensable / essential', choices: ['indispensable / essential', 'unpredictable', 'optional', 'negligible'], examplePt: 'A monitorização em tempo real tornou-se imprescindível.', exampleEn: 'Real-time monitoring has become essential.', topic: 'Tech' },
  { word: 'a retoma', pos: 'noun', answer: 'recovery / resumption', choices: ['recovery / resumption', 'recession', 'retreat', 'delay'], examplePt: 'Os analistas apontam para uma retoma gradual do mercado.', exampleEn: 'Analysts point to a gradual market recovery.', topic: 'Markets' },
  { word: 'apurar', pos: 'verb', answer: 'to ascertain / determine', choices: ['to ascertain / determine', 'to rush', 'to forgive', 'to publish'], examplePt: 'As autoridades estão a apurar as causas do incidente.', exampleEn: 'Authorities are determining the causes of the incident.', topic: 'News' },
  { word: 'o enquadramento', pos: 'noun', answer: 'framework / context', choices: ['framework / context', 'investment', 'complaint', 'amendment'], examplePt: 'Falta definir o enquadramento legal para a inteligência artificial.', exampleEn: 'The legal framework for artificial intelligence still needs to be defined.', topic: 'Tech & Law' },
];

function lisbonDateKey(d) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Lisbon', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

function shuffleChoices(choices, seedStr) {
  const arr = choices.slice();
  let h = 2166136261;
  for (let i = 0; i < seedStr.length; i++) h = Math.imul(h ^ seedStr.charCodeAt(i), 16777619);
  for (let i = arr.length - 1; i > 0; i--) {
    h = Math.imul(h ^ (h >>> 15), 2246822507);
    const j = (h >>> 0) % (i + 1);
    const tmp = arr[i]; arr[i] = arr[j]; arr[j] = tmp;
  }
  return arr;
}

function fallbackQuiz(dateKey) {
  let seed = 0;
  for (let i = 0; i < dateKey.length; i++) seed = (seed * 31 + dateKey.charCodeAt(i)) >>> 0;
  const start = (seed % PT_FALLBACK_BANK.length);
  const items = [];
  for (let i = 0; i < 5; i++) {
    const it = PT_FALLBACK_BANK[(start + i) % PT_FALLBACK_BANK.length];
    items.push({ ...it, choices: shuffleChoices(it.choices, dateKey + ':' + it.word) });
  }
  return { date: dateKey, source: 'curated', items };
}

function validQuizItems(raw, dateKey) {
  if (!Array.isArray(raw) || raw.length < 5) return null;
  const out = [];
  const seenWords = new Set();
  for (const it of raw.slice(0, 5)) {
    if (!it || typeof it.word !== 'string' || typeof it.answer !== 'string' || !Array.isArray(it.choices)) return null;
    const word = it.word.trim();
    const answer = it.answer.trim();
    const examplePt = typeof it.examplePt === 'string' ? it.examplePt.trim() : '';
    const exampleEn = typeof it.exampleEn === 'string' ? it.exampleEn.trim() : '';
    if (!word || !answer || !examplePt || !exampleEn) return null;
    const wordKey = word.toLowerCase();
    if (seenWords.has(wordKey)) return null;
    seenWords.add(wordKey);
    if (it.choices.some((c) => typeof c !== 'string')) return null;
    const choices = it.choices.map((c) => c.trim()).filter(Boolean);
    const uniq = Array.from(new Set(choices));
    if (uniq.length !== 4 || !uniq.includes(answer)) return null;
    out.push({
      word,
      pos: typeof it.pos === 'string' ? it.pos.trim().slice(0, 16) : '',
      answer,
      choices: shuffleChoices(uniq, dateKey + ':' + word),
      examplePt,
      exampleEn,
      topic: typeof it.topic === 'string' ? it.topic.trim().slice(0, 40) : '',
    });
  }
  return out;
}

async function ptQuiz(env) {
  const dateKey = lisbonDateKey(new Date());
  const cache = caches.default;
  const cacheKey = 'https://homehq.local/api/pt-quiz?v=1&d=' + dateKey;
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  let result = null;
  if (env.AI) {
    try {
      const newsData = await fetchNewsData();
      const s = newsData.sections || {};
      const headlines = []
        .concat((s.portugal || []).slice(0, 4))
        .concat((s.uk || []).slice(0, 3))
        .concat((s.techWorld || []).slice(0, 4))
        .concat((s.grafana || []).slice(0, 2))
        .map((h) => '- ' + h.title)
        .join('\n');

      const prompt = [
        'You are a European Portuguese (PT-PT, Portugal — NOT Brazilian Portuguese) tutor for B2-level learners living in Portugal.',
        'Based on today\'s headlines below, pick 5 useful, topical B2-level European Portuguese words or short expressions (mix of nouns with article like "o orçamento", verbs, adjectives, or idioms) that appear in or naturally describe these stories.',
        'Avoid trivial A1/A2 words and avoid Brazilian-only vocabulary.',
        'Return ONLY valid JSON: an array of 5 objects with keys:',
        '  "word": string (PT-PT word/phrase, include article for nouns),',
        '  "pos": "noun" | "verb" | "adj" | "expr",',
        '  "answer": string (concise English meaning, 1-5 words),',
        '  "choices": array of 4 distinct concise English meanings (including "answer", shuffled),',
        '  "examplePt": string (one natural PT-PT sentence related to today\'s headline),',
        '  "exampleEn": string (English translation of examplePt),',
        '  "topic": string (2-4 word hook to the headline).',
        '',
        'Today\'s headlines:',
        headlines || '- Portugal economy, UK news, global technology',
      ].join('\n');

      const aiRes = await env.AI.run('@cf/meta/llama-3.3-70b-instruct-fp8-fast', {
        messages: [
          { role: 'system', content: 'Output strict JSON only. No markdown fences, no commentary.' },
          { role: 'user', content: prompt },
        ],
        max_tokens: 1400,
        temperature: 0.6,
      });
      const text = typeof aiRes === 'string' ? aiRes : (aiRes && aiRes.response ? String(aiRes.response) : '');
      const start = text.indexOf('[');
      const end = text.lastIndexOf(']');
      if (start >= 0 && end > start) {
        const parsed = JSON.parse(text.slice(start, end + 1));
        const items = validQuizItems(parsed, dateKey);
        if (items) result = { date: dateKey, source: 'ai', items };
      }
    } catch (e) {
      console.log('PT_QUIZ AI fallback: ' + String((e && e.message) || e).slice(0, 160));
    }
  }

  const payload = result || fallbackQuiz(dateKey);
  const resp = json(payload);
  // Cache AI quiz for 24h; cache fallback for 30 min so AI can retry later if it was a transient blip.
  resp.headers.set('cache-control', 'public, max-age=' + (payload.source === 'ai' ? 86400 : 1800));
  await cache.put(cacheKey, resp.clone());
  return resp;
}

// ---------------------------------------------------------------- todos (Todoist, duvland project)
// Same source the e-paper dashboard uses: the family Todoist project. The REST v2 API is
// deprecated; the current API lives under /api/v1/ and takes the new base32 project id.
async function todos(env) {
  if (!env.TODOIST_API_KEY || !env.TODOIST_PROJECT_ID) return json({ todos: [] });
  const cache = caches.default;
  const cacheKey = 'https://homehq.local/api/todos?t=' + Math.floor(Date.now() / 60000);
  const hit = await cache.match(cacheKey);
  if (hit) return hit;
  const res = await fetch('https://api.todoist.com/api/v1/tasks?project_id=' + env.TODOIST_PROJECT_ID, {
    headers: { Authorization: 'Bearer ' + env.TODOIST_API_KEY },
  });
  if (!res.ok) return json({ error: 'todoist fetch failed', status: res.status }, 502);
  const body = await res.json();
  const items = Array.isArray(body) ? body : (body.results || []);
  const todos = items.map(function (t) {
    return { id: t.id, content: t.content, due: t.due ? t.due.date : null, priority: t.priority || 1 };
  }).sort(function (a, b) {
    if (a.due === b.due) return b.priority - a.priority;
    if (!a.due) return 1;
    if (!b.due) return -1;
    return a.due < b.due ? -1 : 1;
  });
  const resp = json({ todos });
  resp.headers.set('cache-control', 'public, max-age=60');
  await cache.put(cacheKey, resp.clone());
  return resp;
}

async function todoAction(env, action, id) {
  if (!env.TODOIST_API_KEY || !id) return json({ ok: false }, 400);
  const res = await fetch('https://api.todoist.com/api/v1/tasks/' + id + '/' + action, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + env.TODOIST_API_KEY },
  });
  return json({ ok: res.ok });
}

// ---------------------------------------------------------------- immich (LAN-only, like HA)
// The worker can't reach the LAN, so the frame fetches the family Immich server directly:
// this guarded endpoint hands it the host + album + API key, exactly like /api/ha/config.
// The owner shares photos to that album from the phone app; the frame shows them automatically.
function immichConfig(env) {
  if (!env.IMMICH_HOST || !env.IMMICH_KEY) return json({ configured: false });
  return json({ configured: true, host: env.IMMICH_HOST, album: env.IMMICH_ALBUM || '', key: env.IMMICH_KEY });
}

// ---------------------------------------------------------------- home assistant (LAN-only)
function haConfig(env) {
  if (!env.HA_URL || !env.HA_TOKEN) return json({ configured: false });
  return json({ configured: true, url: env.HA_URL, token: env.HA_TOKEN });
}

// Build version: a hash of the served index.html, so the frame can reload itself when a new
// deploy changes the bundle (the kiosk is headless and adb isn't always reachable).
let versionCache = { t: 0, v: '' };
async function buildVersion(env) {
  const now = Date.now();
  if (versionCache.v && now - versionCache.t < 30000) return versionCache.v;
  try {
    const res = await env.ASSETS.fetch(new Request('https://internal/index.html'));
    const text = await res.text();
    let h = 5381;
    for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
    versionCache = { t: now, v: 'v' + (h >>> 0).toString(36) };
  } catch (e) { /* keep the previous version on failure */ }
  return versionCache.v || '';
}

async function config(env) {
  return json({
    version: await buildVersion(env),
    calendar: !!env.CALENDAR_ICS_URL,
    weather: true,
    photos: !!(env.IMMICH_HOST && env.IMMICH_KEY),
    immich: !!(env.IMMICH_HOST && env.IMMICH_KEY),
    ha: !!(env.HA_URL && env.HA_TOKEN),
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path.startsWith('/api/')) {
      if (!authorized(request, env)) return unauthorized();
      console.log('REQ [' + callerId(request) + '] ' + path);
      if (path === '/api/diag') return diag(request);
      if (path === '/api/calendar') return calendar(env);
      if (path === '/api/weather') return weather();
      if (path === '/api/stock') return stock();
      if (path === '/api/news') return news();
      if (path === '/api/pt-quiz') return ptQuiz(env);
      if (path === '/api/ha/config') return haConfig(env);
      if (path === '/api/immich/config') return immichConfig(env);
      if (path === '/api/todos') return todos(env);
      if (path === '/api/todos/close') return todoAction(env, 'close', new URL(request.url).searchParams.get('id'));
      if (path === '/api/todos/reopen') return todoAction(env, 'reopen', new URL(request.url).searchParams.get('id'));
      if (path === '/api/config') return config(env);
      return json({ error: 'not found' }, 404);
    }

    return env.ASSETS.fetch(request);
  },
};