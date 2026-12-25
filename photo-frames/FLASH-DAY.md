# Flash day: turn a new frame into a gift frame

Written so a cheap model (or Ruskin) can follow it step by step. `<id>` is `mum` or `jr`.
Run commands from the repository root unless a step says `cd photo-frames`.

**Stop at the first failure.** Don't edit a hash, size or guard in a script to make it pass.
Steps 2 (T6/T7) and 3 can change the frame's system partition. Ruskin approves them by running
them, or by saying so in the session.

## 0. Once, before the first frame (Ruskin)

1. **Immich keys.** In Immich (https://p.jonnyparris.club), create a read-only API key per
   frame (`asset.read`, `asset.view`, `album.read`), put `IMMICH_KEY_MUM=...` and
   `IMMICH_KEY_JR=...` in `photo-frames/.dev.vars`, then run:
   ```sh
   cd photo-frames
   npm install
   npm run frame -- secrets      # uploads IMMICH_KEY_* (and sets SIGNING_KEY if missing)
   npm run frame -- albums mum   # album ids visible to Mum's key
   npm run frame -- albums jr    # album ids visible to Jr's key
   ```
2. **Google share links.** Mum and Jr each pick a Google Photos album, then tap Share >
   Create link (or turn on Link sharing) and send you the `https://photos.app.goo.gl/...` link.
   Anyone with the link can see the album. That's the same as any shared album.
3. **Jr's NBA team.** It's an ESPN abbreviation (BOS, LAL, GS, NY...). Use `null` for all games.

## 1. Profile (before plugging the frame in)

```sh
cd photo-frames
npm run frame -- new <id>       # copies profiles/<id>.example.json and makes a key
# edit profiles/<id>.json: immichAlbums (ids from `albums`), googleAlbums (their link), nba.team
npm run frame -- push <id>
npm run frame -- check <id>     # photos > 0, a quote, weather; fix anything marked ERROR
```

Open `npm run frame -- url <id>` in a browser at 1280x800 to see what the frame will show.

## 2. Root ADB (depends on the firmware: the only part that isn't scripted)

Follow [docs/pf1007l-start-here.md](../docs/pf1007l-start-here.md) T1 to T7, in order. It is
read-only for the frame until T6/T7, and it says when to stop and ask. You need:

- a USB-A to USB-C **data** cable (the USB-A rule in that doc), plugged straight into the Mac
- the firmware string from Settings > About (T1). Compare it with the "Known firmware" table.

Done when `adb shell id` prints `uid=0(root)`.

Write the route that worked and the firmware string to `backups/<id>/ROUTE.md` (gitignored).
The second frame is very likely the same model and firmware, so the same route works and this
step takes minutes.

If the frame isn't an `astar-m86_8723cs` (Allwinner A33) on Android 6.0.1, stop. The rest of
this runbook doesn't apply.

## 3. Everything after root: one script

```sh
scripts/gift-frame.sh <id>
```

It runs these steps in order and stops at the first failure: `check`, `vendor`, `backup`,
`webview`, `certs`, `kiosk`, `settings`, `bootfix`, `lockdown`, `final`. Re-running it is
safe: finished steps are skipped. To run one step: `scripts/gift-frame.sh <id> certs`.

It stops and waits at three points:
- **vendor**: check the panel shows Rootless Launcher. Pick it with **Always** if Android asks.
- **webview** and **bootfix**: pull the power, wait 5 s, plug it back in.
- **kiosk**: on the panel, tap **Home HQ**, then **Always**.

Expect about 30-40 minutes. Most of it is the 1 GiB backup and the two reboots.

## 4. Their Wi-Fi

If you know their network and password:

```sh
WIFI_SSID='Their network' WIFI_PSK='their password' scripts/gift-frame.sh <id> wifi
```

Then forget your own network on the frame: hold two fingers on the screen for 1.5 s, an inch
apart, then Wi-Fi settings > your network > Forget. The frame then shows "Connect to Wi-Fi?"
until it's at their house, which is the right state for the box.

If you don't know it, leave your network on. At their house they do the same two-finger hold
> Wi-Fi settings and pick theirs.

## 5. Before it goes in the box

- Power-cycle it once more. It should boot straight into the slideshow.
- `cd photo-frames && npm run frame -- status`: the frame checked in within 10 minutes.
- Pack a wall charger of 2 A or more. A laptop USB port can brown it out.

## Later

| Task | Command (in `photo-frames/`) |
| --- | --- |
| Is mum's frame alive? | `npm run frame -- status` |
| Change albums, quotes, night hours, NBA team | edit `profiles/<id>.json`, `npm run frame -- push <id>` |
| Add Jr's school calendar | add `{"url": "<ics link>", "label": "School"}` to `calendars`, push |
| Frame lost | `npm run frame -- revoke <id>` then `npm run frame -- rotate-signing` |
| Frame broken / retired | `npm run frame -- revoke <id>` |
| Change the look or code | edit, `npm run deploy` (frames reload themselves within 5 min) |
| Watch live logs | `npm run tail` |

No remote shell: network ADB is off once the frame leaves. Fixing anything beyond the code and
the profile needs the frame back on a USB cable. Everything a frame shows comes from the Worker
and the profile, so most changes don't need the frame at all.
