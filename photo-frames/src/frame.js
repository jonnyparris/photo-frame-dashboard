// Photo frame page. Reads its key from ?k=, asks the Worker for the profile, then cycles the
// frame's photos with a clock and weather along the bottom, a discreet corner quote every
// few photos, and NBA or calendar cards when enabled. Everything it fetches is kept in
// localStorage, so it starts from the last good data when an API is slow or down.
import { CARD_HOLD_MS, Playlist, Sequencer, captionFor, classifyGesture, inNight, isNightAsleep, resolveNavStep, shouldClearPreload, storagePrefix, wmoIcon } from './lib.js';

const BUILD = __BUILD_ID__;
const KEY = new URLSearchParams(location.search).get('k') || '';
const STORE = storagePrefix(KEY);
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const state = { profile: null, profileKey: '', quote: null, weather: null, nba: null, calendar: null, problems: [], revoked: false };
const playlist = new Playlist();
let seq = null;
const intervals = [];

function problem(msg) {
  state.problems.push(new Date().toISOString().slice(11, 16) + ' ' + msg);
  state.problems = state.problems.slice(-5);
}

// ---------------------------------------------------------------- data
function cacheGet(name) { try { return JSON.parse(localStorage.getItem(STORE + name)); } catch { return null; } }
function cacheSet(name, v) { try { localStorage.setItem(STORE + name, JSON.stringify(v)); return true; } catch { return false; } }
function clearCache() {
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith(STORE)) localStorage.removeItem(k);
  } catch { /* fine */ }
}

let gen = 0, bootHelloTimer = 0, retryTimer = 0;

function revoke() {
  if (state.revoked) return;
  state.revoked = true;
  gen++;
  clearTimeout(timer);
  clearTimeout(quoteTimer);
  clearTimeout(bootHelloTimer);
  clearTimeout(capTimer);
  clearTimeout(navHintTimer);
  for (const id of intervals) clearInterval(id);
  intervals.length = 0;
  clearCache();
  playlist.update([]);
  lastImg = null;
  preloaded = null;
  onCard = false;
  nightWakeUntil = 0;
  showing = false;
  for (const l of layers) { l.classList.remove('on', 'is-card', 'is-quote'); l.querySelector('.photo').removeAttribute('src'); l.querySelector('.card').innerHTML = ''; }
  $('#stage').style.display = 'none';
  $('#hud').style.display = 'none';
  $('#caption').classList.remove('on');
  message("This frame's key isn't recognised.<br>Check the address saved in the kiosk.");
  // Re-check every 10 min in case the key is restored; a 200 reloads cleanly.
  clearTimeout(retryTimer);
  retryTimer = setTimeout(async function probe() {
    try { await api('frame'); location.reload(); } catch { retryTimer = setTimeout(probe, 10 * 60e3); }
  }, 10 * 60e3);
}

async function api(path, opts = {}) {
  const res = await fetch('/api/' + path + '?k=' + encodeURIComponent(KEY), { cache: 'no-store', ...opts });
  if (res.status === 401) throw Object.assign(new Error('unknown key'), { auth: true });
  if (!res.ok) throw new Error(path + ' HTTP ' + res.status);
  return res.json();
}

async function load(name, apply) {
  if (state.revoked) return;
  try {
    const data = await api(name);
    if (state.revoked) return;
    cacheSet(name, data);
    apply(data);
  } catch (e) {
    if (e.auth) return revoke();
    problem(name + ': ' + e.message);
  }
}

function applyFrame(d) {
  if (d.build && d.build !== BUILD) { location.reload(); return; }
  const pk = JSON.stringify(d.profile);
  // A pushed profile change (e.g. enabling NBA/calendar or changing frequency) takes effect cleanly.
  // Clear cached frame first so even if storage is full, the reload boots from the network and can't loop.
  if (state.profileKey && pk !== state.profileKey) { clearCache(); cacheSet('frame', d); location.reload(); return; }
  state.profileKey = pk;
  const first = !state.profile;
  state.profile = d.profile;
  if (first) {
    const p = d.profile;
    seq = new Sequencer([
      p.quotes.on && { type: 'quote', every: p.quotes.every },
      p.nba && { type: 'nba', every: p.nba.every },
      p.calendar && { type: 'calendar', every: p.calendar.every },
    ].filter(Boolean));
  }
  tick();
}
function applyPhotos(d) {
  playlist.update(d.photos || []);
  for (const s of d.sources || []) if (s.error) problem(s.kind + ' source: ' + s.error);
  if (!playlist.size) {
    gen++;
    clearTimeout(timer);
    clearTimeout(capTimer);
    showing = false;
    lastImg = null;
    preloaded = null;
    onCard = false;
    for (const l of layers) { l.classList.remove('on', 'is-card', 'is-quote'); l.querySelector('.photo').removeAttribute('src'); l.querySelector('.card').innerHTML = ''; }
    $('#caption').classList.remove('on');
    message('Waiting for photos…');
  } else if (!showing) start();
}
const applyWeather = (d) => { state.weather = d; renderWeather(); };
let quoteTimer = 0;
function applyQuote(d) {
  state.quote = d.quote;
  clearTimeout(quoteTimer);
  if (d.quote && d.quote.until) {
    const delay = Math.max(5000, d.quote.until - Date.now() + 2000);
    if (delay < 24 * 3600e3) quoteTimer = setTimeout(() => load('quote', applyQuote), delay);
  }
}
const applyNba = (d) => { state.nba = d; };
const applyCalendar = (d) => { state.calendar = d; };

// ---------------------------------------------------------------- time
function now() { return new Date(); }
function fmt(date, opts) { return new Intl.DateTimeFormat('en-GB', { timeZone: state.profile.location.tz, ...opts }).format(date); }
function localYmd(date) { return fmt(date, { year: 'numeric', month: '2-digit', day: '2-digit' }).split('/').reverse().join('-'); }
function hhmm(date) { return fmt(date, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }); }
function clockText(date) {
  if (state.profile.clock === '12h') {
    const s = new Intl.DateTimeFormat('en-GB', { timeZone: state.profile.location.tz, hour: 'numeric', minute: '2-digit', hour12: true }).format(date);
    const m = /^(\d+:\d+)\s*(am|pm)$/i.exec(s);
    return m ? esc(m[1]) + '<small>' + m[2].toLowerCase() + '</small>' : esc(s);
  }
  return esc(hhmm(date));
}
function dayTime(iso) {
  const d = new Date(iso);
  const sameDay = localYmd(d) === localYmd(now());
  const time = state.profile.clock === '12h'
    ? fmt(d, { hour: 'numeric', minute: '2-digit', hour12: true }).replace(' ', '')
    : hhmm(d);
  return (sameDay ? 'Today' : fmt(d, { weekday: 'short' })) + ' ' + time;
}

function tick() {
  if (!state.profile) return;
  const d = now();
  $('#clock').innerHTML = clockText(d);
  $('#night-clock').innerHTML = clockText(d);
  $('#date').textContent = fmt(d, { weekday: 'long', day: 'numeric', month: 'long' });
  document.body.classList.toggle('night', isNightAsleep(hhmm(d), state.profile.night, Date.now(), nightWakeUntil));
}

// ---------------------------------------------------------------- weather
const ICONS = {
  sun: '<circle cx="12" cy="12" r="4.5"/><path d="M12 2v2.5M12 19.5V22M2 12h2.5M19.5 12H22M4.9 4.9l1.8 1.8M17.3 17.3l1.8 1.8M4.9 19.1l1.8-1.8M17.3 6.7l1.8-1.8"/>',
  moon: '<path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z"/>',
  cloud: '<path d="M7 18h10a4 4 0 0 0 .4-8 6 6 0 0 0-11.5 1.6A3.3 3.3 0 0 0 7 18z"/>',
  partly: '<path d="M8 3.5v1.5M3.5 8H2M4.6 4.6l1 1M12 6.5a4 4 0 0 0-7 3"/><path d="M9 20h8.5a3.5 3.5 0 0 0 .3-7 5 5 0 0 0-9.6 1.4A2.8 2.8 0 0 0 9 20z"/>',
  rain: '<path d="M7 15h10a4 4 0 0 0 .4-8 6 6 0 0 0-11.5 1.6A3.3 3.3 0 0 0 7 15z"/><path d="M8 18l-1 3M12 18l-1 3M16 18l-1 3"/>',
  snow: '<path d="M7 15h10a4 4 0 0 0 .4-8 6 6 0 0 0-11.5 1.6A3.3 3.3 0 0 0 7 15z"/><path d="M8 19h.01M12 21h.01M16 19h.01"/>',
  storm: '<path d="M7 15h10a4 4 0 0 0 .4-8 6 6 0 0 0-11.5 1.6A3.3 3.3 0 0 0 7 15z"/><path d="M12.5 15l-2 3.5h3l-2 3.5"/>',
  fog: '<path d="M4 9h16M3 13h18M5 17h14"/>',
};
const icon = (name) => '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">' + ICONS[name] + '</svg>';

function renderWeather() {
  const w = state.weather;
  if (!w || !state.profile) return;
  const today = localYmd(now());
  const i = Math.max(0, w.days.findIndex((d) => d.date === today));
  const t = w.days[i];
  const ahead = w.days.slice(i + 1, i + 4).map((d) =>
    '<div>' + esc(fmt(new Date(d.date + 'T12:00:00Z'), { weekday: 'short' })) + icon(wmoIcon(d.code)) + d.hi + '°</div>').join('');
  $('#weather').innerHTML =
    '<div class="now">' + icon(wmoIcon(w.now.code, w.now.day)) + w.now.temp + '°</div>' +
    (t ? '<div class="hilo">High ' + t.hi + '° · Low ' + t.lo + '°' + (t.rain >= 30 ? ' · ' + t.rain + '% rain' : '') + '</div>' : '') +
    '<div class="days">' + ahead + '</div>';
}

// ---------------------------------------------------------------- cards
function quoteCard() {
  const q = state.quote;
  if (!q) return null;
  // Don't keep showing "Happy Sabbath" after Saturday sunset if the refresh failed.
  const greeting = q.greeting && (!q.until || Date.now() < q.until) ? q.greeting : '';
  return '<div class="quote">' + (greeting ? '<div class="greet">' + esc(greeting) + '</div>' : '') +
    '<div class="text' + (q.text.length > 280 ? ' xlong' : q.text.length > 170 ? ' long' : '') + '">' + esc(q.text) + '</div>' +
    '<div class="by">' + esc(q.by) + '</div></div>';
}

function gameRow(g, mine, showScore) {
  const final = g.state === 'post';
  const right = final && showScore ? g.away.score + ' – ' + g.home.score : g.state === 'in' ? esc(g.detail) : dayTime(g.start);
  return '<div class="game' + (mine ? ' mine' : '') + '"><img src="' + esc(g.away.logo) + '" alt=""><img src="' + esc(g.home.logo) + '" alt="">' +
    '<span class="t">' + esc(g.away.name) + ' at ' + esc(g.home.name) + '</span><span class="s">' + right + '</span></div>';
}

function nbaCard() {
  const n = state.nba;
  if (!n) return null;
  const team = n.team;
  const isMine = (g) => team && (g.home.abbr === team || g.away.abbr === team);
  const t = Date.now();
  const recent = n.games.filter((g) => g.state === 'post' && t - new Date(g.start) < 30 * 3600e3);
  const upcoming = n.games.filter((g) => g.state !== 'post' && new Date(g.start) - t < 36 * 3600e3);
  const sort = (a, b) => (isMine(b) ? 1 : 0) - (isMine(a) ? 1 : 0) || (a.start < b.start ? -1 : 1);
  let hero = '';
  if (team && n.next) {
    const g = n.next, us = g.home.abbr === team ? g.home : g.away, them = g.home.abbr === team ? g.away : g.home;
    const last = n.last ? (() => {
      const me = n.last.home.abbr === team ? n.last.home : n.last.away, op = n.last.home.abbr === team ? n.last.away : n.last.home;
      return 'Last: ' + (me.score > op.score ? 'won' : 'lost') + ' ' + me.score + '–' + op.score + ' vs ' + esc(op.name);
    })() : '';
    hero = '<div class="hero"><img src="' + esc(us.logo) + '" alt=""><div>' + esc(us.name) + (g.home.abbr === team ? ' vs ' : ' at ') + esc(them.name) +
      '<div class="sub">' + (g.state === 'in' ? esc(g.detail) + ' · ' + us.score + '–' + them.score : dayTime(g.start)) + (us.record ? ' · ' + esc(us.record) : '') + (last ? ' · ' + last : '') + '</div></div></div>';
  }
  const col = (title, games) => games.length ? '<div class="col"><h3>' + title + '</h3>' + games.sort(sort).slice(0, 6).map((g) => gameRow(g, isMine(g), true)).join('') + '</div>' : '';
  const body = col('Coming up', upcoming) + col('Results', recent);
  if (!hero && !body) return null;
  return '<div class="panel"><h2>NBA</h2>' + hero + '<div class="cols">' + body + '</div></div>';
}

function calendarCard() {
  const ev = state.calendar && state.calendar.events;
  if (!ev || !ev.length) return null;
  const rows = ev.slice(0, 6).map((e) => {
    const when = e.allDay ? fmt(new Date(e.start.slice(0, 10) + 'T12:00:00Z'), { weekday: 'short', day: 'numeric', month: 'short' }) : dayTime(e.start);
    return '<div class="event"><span class="d">' + esc(when) + '</span><span>' + esc(e.title) + '</span>' + (e.label ? '<span class="l">' + esc(e.label) + '</span>' : '') + '</div>';
  }).join('');
  return '<div class="panel"><h2>Coming up</h2>' + rows + '</div>';
}

const CARDS = { nba: nbaCard, calendar: calendarCard };

// ---------------------------------------------------------------- slideshow
const layers = [...document.querySelectorAll('.layer')];
let front = 0, showing = false, timer = 0, capTimer = 0, navHintTimer = 0, lastImg = null, flip = false, onCard = false, nightWakeUntil = 0, preloaded = null;

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const to = setTimeout(() => { img.src = ''; reject(new Error('timeout')); }, 25000);
    img.onload = () => { clearTimeout(to); resolve(img); };
    img.onerror = () => { clearTimeout(to); reject(new Error('load failed')); };
    img.src = src;
  });
}

function loadImageCached(src) {
  if (preloaded && preloaded.src === src) {
    const p = preloaded.promise;
    preloaded = null;
    return p;
  }
  return loadImage(src);
}

function preloadNext() {
  const upcoming = playlist.peek();
  if (!upcoming || (preloaded && preloaded.src === upcoming.src)) return;
  const src = upcoming.src;
  const promise = loadImage(src);
  promise.catch(() => { if (shouldClearPreload(preloaded, promise)) preloaded = null; });
  preloaded = { src, promise };
}

function paint(layer, img, cardHtml, mode) {
  const el = layer.querySelector('.photo');
  const bg = layer.querySelector('.bg');
  el.src = img.src;
  // Fill the screen when the photo's shape is close to the panel's; otherwise fit it and
  // put a soft, enlarged copy behind: blurred once into a 128x80 canvas, then scaled up by
  // CSS. A CSS blur filter would be redrawn every frame of the crossfade on this GPU.
  const ratio = (img.naturalWidth / img.naturalHeight) / (innerWidth / innerHeight);
  el.classList.toggle('fill', ratio > 0.8 && ratio < 1.25);
  try {
    const c = bg.getContext('2d');
    c.filter = 'blur(6px)';
    c.drawImage(img, -16, -16, 160, 112); // overdraw so the blur has no dark edge
  } catch { /* fine */ }
  el.classList.toggle('move', mode !== 'card');
  el.classList.toggle('alt', (flip = !flip));
  el.style.setProperty('--dur', (state.profile.interval + 3) + 's');
  layer.classList.toggle('is-card', mode === 'card');
  layer.classList.toggle('is-quote', mode === 'quote');
  layer.querySelector('.card').innerHTML = cardHtml || '';
}

async function fetchPhoto(initialStep, myGen, fromCard = false) {
  let step = initialStep;
  const triedPrev = new Set();
  for (let tries = 0; tries < 6; tries++) {
    let p = null;
    if (step === 'current') {
      p = playlist.current();
      if (!p) {
        step = fromCard ? resolveNavStep('prev', true, playlist) : 'next';
        if (step === 'current') return null;
        p = step === 'prev' ? playlist.peekPrevExcluding(triedPrev) : playlist.peekNext(0);
      }
    } else if (step === 'prev') {
      p = playlist.peekPrevExcluding(triedPrev);
      if (!p && fromCard) {
        step = 'next';
        p = playlist.peekNext(0);
      }
    } else {
      p = playlist.peekNext(0);
    }
    if (!p) return null;
    try {
      const img = await loadImageCached(p.src);
      if (myGen !== gen || state.revoked) return null;
      if (step === 'current') {
        if (playlist.current()?.id === p.id) return { p, img };
        step = fromCard ? resolveNavStep('prev', true, playlist) : 'next';
        continue;
      }
      if (playlist.commitId(p.id, step)) return { p, img };
      if (step === 'prev' && fromCard && !playlist.canPrev()) step = 'next';
    } catch (e) {
      if (myGen !== gen || state.revoked) return null;
      if (step === 'prev') triedPrev.add(p.id);
      else if (step === 'next') playlist.skipFailed(p.id, 'next');
      else step = fromCard ? resolveNavStep('prev', true, playlist) : 'next';
      if (tries === 5) problem('images failing: ' + e.message);
    }
  }
  return null;
}

async function show(manual = null) {
  clearTimeout(timer);
  clearTimeout(capTimer);
  if (state.revoked) return;
  const myGen = gen;
  if (document.body.classList.contains('night')) { timer = setTimeout(() => show(), 60e3); return; }
  const kind = manual ? 'photo' : (seq ? seq.next() : 'photo');
  const back = layers[1 - front];
  let hold = state.profile.interval * 1000;
  let cap = '';
  if (kind !== 'photo' && kind !== 'quote') {
    const html = CARDS[kind]();
    if (!html || !lastImg) return show();
    paint(back, lastImg, html, 'card');
    onCard = true;
    hold = CARD_HOLD_MS;
  } else {
    const step = manual || 'next';
    const got = await fetchPhoto(step, myGen, onCard && manual != null);
    if (myGen !== gen || state.revoked) return;
    if (!got) {
      // At the start of history on 'prev', keep the current photo and resume normal timing.
      timer = setTimeout(() => show(), manual === 'prev' ? hold : 30e3);
      return;
    }
    const qHtml = kind === 'quote' ? quoteCard() : null;
    lastImg = got.img;
    onCard = false;
    paint(back, got.img, qHtml, qHtml ? 'quote' : null);
    cap = captionFor(got.p.date, localYmd(now()));
  }
  if (myGen !== gen || state.revoked) return;
  $('#stage').classList.toggle('fast', !!manual);
  back.classList.add('on');
  layers[front].classList.remove('on');
  front = 1 - front;
  const c = $('#caption');
  c.classList.remove('on');
  if (cap) capTimer = setTimeout(() => { if (myGen === gen && !state.revoked) { c.textContent = cap; c.classList.add('on'); } }, manual ? 280 : 1200);
  preloadNext();
  timer = setTimeout(() => show(), hold);
}

function flashNav(dir) {
  clearTimeout(navHintTimer);
  const prevEl = $('#nav-prev'), nextEl = $('#nav-next');
  prevEl.classList.toggle('on', dir === 'prev');
  nextEl.classList.toggle('on', dir === 'next');
  navHintTimer = setTimeout(() => { prevEl.classList.remove('on'); nextEl.classList.remove('on'); }, 420);
}

function navigate(dir) {
  if (state.revoked || !state.profile || !playlist.size) return;
  tick();
  const inNightWindow = inNight(hhmm(now()), state.profile.night);
  if (document.body.classList.contains('night')) {
    nightWakeUntil = Date.now() + 120e3;
    tick();
    gen++;
    show(playlist.current() ? 'current' : 'next');
    return;
  }
  if (inNightWindow) nightWakeUntil = Date.now() + 120e3;
  const step = resolveNavStep(dir, onCard, playlist);
  if (step === 'prev' && !playlist.canPrev()) return;
  flashNav(dir);
  gen++;
  show(step);
}

function bindNav() {
  let touch = null, mouse = null, lastTouch = 0;
  document.addEventListener('touchstart', (e) => {
    lastTouch = Date.now();
    if (e.touches.length > 1) { touch = { multi: true }; return; }
    const t = e.touches[0];
    touch = { x: t.clientX, y: t.clientY, t: Date.now(), multi: false };
  }, { passive: true });
  document.addEventListener('touchmove', (e) => {
    if (touch && e.touches.length > 1) touch.multi = true;
  }, { passive: true });
  document.addEventListener('touchcancel', () => { touch = null; }, { passive: true });
  document.addEventListener('touchend', (e) => {
    lastTouch = Date.now();
    if (!touch) return;
    if (e.touches.length > 0) { touch.multi = true; return; }
    const g = touch;
    touch = null;
    if (g.multi || e.changedTouches.length !== 1) return;
    const t = e.changedTouches[0];
    const dir = classifyGesture({ dx: t.clientX - g.x, dy: t.clientY - g.y, dt: Date.now() - g.t, x: t.clientX, width: innerWidth, multiTouch: false });
    if (dir) navigate(dir);
  }, { passive: true });
  document.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || Date.now() - lastTouch < 800) return;
    mouse = { x: e.clientX, y: e.clientY, t: Date.now() };
  });
  document.addEventListener('mouseup', (e) => {
    if (!mouse || Date.now() - lastTouch < 800) { mouse = null; return; }
    const g = mouse;
    mouse = null;
    const dir = classifyGesture({ dx: e.clientX - g.x, dy: e.clientY - g.y, dt: Date.now() - g.t, x: e.clientX, width: innerWidth, multiTouch: false });
    if (dir) navigate(dir);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowRight' || e.key === ' ') { e.preventDefault(); navigate('next'); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); navigate('prev'); }
  });
}

async function start() {
  if (showing || !state.profile) return;
  showing = true;
  message('');
  // First a clean photo, then today's discreet quote on the next photo.
  await show();
  if (seq && state.profile.quotes.on && state.quote) { seq.pending.unshift('quote'); seq.sinceCard = 1; }
}

function message(html) {
  const m = $('#msg');
  m.innerHTML = html;
  m.classList.toggle('on', !!html);
}

// ---------------------------------------------------------------- boot
function every(ms, fn) { fn(); intervals.push(setInterval(fn, ms)); }

async function boot() {
  if (!KEY) return message('No frame key in the address.');
  // Last good data first, so the frame shows something before the APIs answer.
  const cached = { frame: cacheGet('frame'), photos: cacheGet('photos'), weather: cacheGet('weather'), quote: cacheGet('quote'), nba: cacheGet('nba'), calendar: cacheGet('calendar') };
  if (cached.frame) { cached.frame.build = BUILD; applyFrame(cached.frame); }
  if (cached.weather) applyWeather(cached.weather);
  if (cached.quote) applyQuote(cached.quote);
  if (cached.nba) applyNba(cached.nba);
  if (cached.calendar) applyCalendar(cached.calendar);
  if (cached.photos && state.profile) applyPhotos(cached.photos);
  if (!state.profile) message('Starting…');

  await load('frame', applyFrame);
  if (state.revoked) return;
  if (!state.profile) { setTimeout(boot, 30e3); return; }
  intervals.push(setInterval(() => load('frame', applyFrame), 5 * 60e3));
  every(10 * 60e3, () => load('quote', applyQuote));
  every(15 * 60e3, () => load('weather', applyWeather));
  every(30 * 60e3, () => load('photos', applyPhotos));
  if (state.profile.nba) every(10 * 60e3, () => load('nba', applyNba));
  if (state.profile.calendar) every(30 * 60e3, () => load('calendar', applyCalendar));
  // Heartbeat: first one a minute in (with boot:true so `status` shows a reboot right away).
  let firstHello = true;
  bootHelloTimer = setTimeout(() => {
    if (state.revoked) return;
    every(10 * 60e3, () => {
      if (state.revoked) return;
      const bootFlag = firstHello; firstHello = false;
      return api('hello', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ boot: bootFlag, build: BUILD, photos: playlist.size, screen: innerWidth + 'x' + innerHeight, note: state.problems.join(' | ') }),
      }).then(() => { state.problems = []; }).catch((e) => { if (e.auth) revoke(); });
    });
  }, 60e3);
  intervals.push(setInterval(() => { tick(); renderWeather(); }, 15e3));
}

bindNav();
boot();
