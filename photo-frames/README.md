# photo-frames

Gift photo frames for family. One Cloudflare Worker (`photo-frames`, account jonnyparris) serves
every frame at `https://photo-frames.jonnyparris.workers.dev/?k=<frame key>`.

Ruskin's own kitchen frame is a different Worker (`../dashboard`, `home-dashboard`). Nothing
here touches it.

To set up a new frame, follow [FLASH-DAY.md](FLASH-DAY.md).

## What a frame shows

- Photos from Ruskin's Immich albums, plus the recipient's own Google Photos albums. Shuffled,
  defaulting to 60 seconds each. Swipe left/right, tap the left third / right two-thirds, or
  use arrow keys / space to step backward or forward through photos (multi-touch is ignored so
  the kiosk's two-finger hold still opens settings). Newly added photos go to the front of the
  queue on the next refresh (up to ~60 min for Immich, ~90 min for Google because of polling
  plus stale-while-revalidate caching).
- A clock, the date and the local weather along the bottom (Open-Meteo, no key).
- Every few photos:
  - **quote**: one quote a day, shown discreetly in the top-right corner over the photo.
    `serenity` and `family` (calm.json) take turns by day. `bible` is KJV verses chosen for a
    Seventh-day Adventist reader. With `"sabbath": true`, a Sabbath verse and "Happy Sabbath"
    replace it from Friday sunset to Saturday sunset (sunset comes from the weather data).
  - **nba**: card with the next game for `nba.team` (an ESPN abbreviation like `BOS`, or `null`
    for all games), tonight's games in UK time, and last night's results.
  - **calendar**: card with the next 14 days from ICS links in `calendars` (e.g. a school
    calendar).
- A black screen with a dim clock during `night` hours (tap once to wake temporarily for 2 min).

Each frame has a profile in `profiles/<id>.json` (gitignored; `*.example.json` show the
shape). `worker/profile.js` lists every field and checks them on upload.

| Frame | Quotes | Extras |
| --- | --- | --- |
| mum | `bible` + Sabbath, 12-hour clock | none |
| jr | `serenity` + `family` | NBA; school calendar later (add to `calendars`) |

## How it works

```
frame (WebView) ──?k=key──▶ photo-frames Worker ──▶ KV: frame:<sha256(key)> → profile
                                 │                       src:* → last good photo lists
                                 ├─▶ Immich (p.jonnyparris.club, read-only key, Worker only)
                                 ├─▶ Google Photos share pages (scraped, cached 1 h)
                                 ├─▶ Open-Meteo, ESPN, ICS links (edge-cached)
frame ◀── /img/i/<frame>/<asset>/<sig> ──┘  Immich previews, HMAC-signed, cached at the edge for a year
frame ◀── lh3.googleusercontent.com  Google photos load straight from Google
```

- **Keys.** Each frame has its own key, stored locally in `profiles/<id>.key`. KV only holds its
  SHA-256. `npm run frame -- revoke <id>` stops a frame (run `rotate-signing` too if the frame
  was lost, to invalidate cached Immich URLs). `rotate` gives it a new key.
- **Immich** never sees the frame. The Worker uses a key limited to `asset.read`, `asset.view`
  and `album.read`, and only reads the album ids in the profile. Previews (about 1440 px) are
  used rather than originals: originals can be HEIC, which the frame's WebView 106 cannot show.
- **Google Photos** has no API for this any more: since 2025-03-31 the Library API only reads
  photos the app uploaded itself. The Worker reads the album's public share page instead. It
  sees only the first ~300 photos of an album. If Google changes the page, the last good list
  stays in KV and `npm run frame -- check` shows the error. Fix `parseGoogleAlbum` in
  `worker/photos.js` and its test.
- **Updates.** The page polls `/api/frame` every 5 minutes and reloads itself when the build id
  changes, so a deploy reaches every frame with no hands on it.
- **Outages.** The page keeps the last profile, photo list, weather and quote in localStorage,
  so it keeps going when the Worker, Immich or Google is down. With no network at all, the
  kiosk shows its own "Connect to Wi-Fi?" screen and retries.
- **Health.** Frames POST `/api/hello` every 10 minutes. `npm run frame -- status` shows when
  each one last checked in and any problems it reported. `npm run tail` streams the logs.

## Commands

```sh
npm install
npm test                         # unit tests (parser, Sabbath window, quotes, playlist)
npm run deploy                   # tests, then cf deploy
npm run frame                    # lists the frame commands (new, push, url, check, status, ...)
node scripts/build-bible.mjs     # rebuild quotes/bible-kjv.json after editing its verse list
```

Secrets on the Worker: per-frame `IMMICH_KEY_<ID>` (e.g. `IMMICH_KEY_MUM`, `IMMICH_KEY_JR`,
falling back to `IMMICH_KEY`) and `SIGNING_KEY`. Upload with `npm run frame -- secrets`.
Plain settings are in `cloudflare.config.ts`.

## Changing things

- **Quotes**: edit `quotes/calm.json`. Bible verses: edit the lists in `scripts/build-bible.mjs`,
  then run it. It fetches the exact KJV text, so don't type verses in by hand. Then `npm run deploy`.
- **A frame's albums, quote set, night hours or NBA team**: edit `profiles/<id>.json`, then
  `npm run frame -- push <id>`. The frame picks it up within 5 minutes. No deploy needed.
- **Look**: `src/frame.css` and `src/frame.js`. The frames run WebView 106, so don't use
  `:has()`, CSS nesting, `oklch()` or `color-mix()`. Animate only `opacity` and `transform`: the
  A33's GPU can't keep up with anything else.
