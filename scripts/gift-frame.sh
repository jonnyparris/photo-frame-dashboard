#!/usr/bin/env bash
# Turn a rooted PF1007L / PF1006 (Allwinner A33, Android 6, "AEEZO") frame into a gift photo
# frame that shows https://photo-frames.jonnyparris.workers.dev/?k=<its key>.
#
# START HERE: photo-frames/FLASH-DAY.md. Getting root ADB differs per firmware build and is
# NOT done by this script (docs/pf1007l-start-here.md, T1-T7). This script does everything after:
#
#   scripts/gift-frame.sh <frame-id> [step ...]      no steps = all steps, in this order
#
#   check     root ADB over USB, board and Android version (runs before any other step)
#   vendor    block AiMOR's root shell port, install Rootless Launcher, disable AiMOR, the
#             updater, DeviceTest and gl2jni, forget factory Wi-Fi networks
#   backup    copy the system partition and stock WebView to backups/<frame-id>/
#   webview   swap in WebView 106 (system app + native libraries), then power-cycle
#   certs     add the GTS Root R1/R4 and ISRG Root X1 roots (workers.dev needs them)
#   kiosk     install the kiosk APK, save the frame's URL, make it the Home app
#   settings  time zone, automatic time, no animations
#   bootfix   scripts/pf1007l-boot (fixed MAC, NTP, deferred Wi-Fi), then power-cycle + verify
#   wifi      save the recipient's Wi-Fi: WIFI_SSID=... WIFI_PSK=... scripts/gift-frame.sh <id> wifi
#   lockdown  turn network ADB off (USB ADB stays for repairs)
#   final     after a power cycle: network ADB off, AiMOR port quiet, the Worker serves the frame
#
# Every step checks before it changes anything and is safe to re-run. A step that needs a hand
# on the frame (tap a button, pull the power) stops and waits for Enter.
# Needs: adb, openssl, curl, unzip, node; for the kiosk build JDK 17 + Android SDK
# (dashboard/kiosk/build.sh). Run from anywhere inside the repo. Uses the only ADB device, or
# the one in ANDROID_SERIAL (same as scripts/pf1007l-boot/install.sh).
#
# Android 6's adb shell does not return exit codes, so every on-frame check reads output, and
# every multi-command change ends in `&& echo <MARKER>` that the script requires.
# No `pipefail`: `adb ... | grep -q` would fail with SIGPIPE whenever grep matched early.

set -eu

ROOT=$(cd "$(dirname "$0")/.." && pwd)
ID=${1:-}
[[ $ID =~ ^[a-z0-9-]{1,32}$ ]] || { sed -n '2,31p' "$0"; exit 1; }
shift
STEPS=("$@")
[ ${#STEPS[@]} -eq 0 ] && STEPS=(vendor backup webview certs kiosk settings bootfix lockdown final)

PKG=com.wesbos.homehq
DIAG=$ROOT/diagnostics
BACKUP=$ROOT/backups/$ID
mkdir -p "$DIAG" "$BACKUP"
export ADB_SERIAL=${ANDROID_SERIAL:-} # scripts/set-kiosk-url.sh reads this name

# adb shell reads stdin: without </dev/null it swallows the rest of a `while read` loop's input.
adb_() { adb "$@" </dev/null; }
sh_() { adb "shell" "$@" </dev/null | tr -d '\r'; }
yes_() { sh_ "$1 && echo YES" | grep -q '^YES$'; }      # on-frame test, by output
run_() { sh_ "$1 && echo $2" | grep -q "^$2\$"; }        # on-frame change chain, by marker
say() { printf '\n== %s\n' "$*"; }
ok() { printf '   ok: %s\n' "$*"; }
die() { printf '\nFAIL: %s\n' "$*" >&2; exit 1; }
pause() { # physical action required (power cycle, tap on screen): never auto-acknowledged
  printf '\n>> %s\n' "$*"
  if [ "${GIFT_NONINTERACTIVE:-0}" = 1 ]; then echo "   (stopped for manual step; complete it, then re-run)"; exit 42; fi
  printf '   Press Enter when done (Ctrl-C to stop). '; read -r _
}
confirm() { # confirmation only: GIFT_ACK=1 acknowledges in noninteractive mode
  printf '\n>> %s\n' "$*"
  if [ "${GIFT_NONINTERACTIVE:-0}" = 1 ]; then
    if [ "${GIFT_ACK:-0}" = 1 ]; then echo "   (acknowledged via GIFT_ACK=1)"; return 0; fi
    echo "   (stopped for confirmation; re-run with GIFT_ACK=1 to proceed)"; exit 42
  fi
  printf '   Press Enter when done (Ctrl-C to stop). '; read -r _
}
sha() { shasum -a 256 "$1" | cut -d' ' -f1; }
wait_adb() {
  printf '   waiting for the frame'
  for _ in $(seq 1 90); do
    if [ "$(sh_ getprop sys.boot_completed 2>/dev/null)" = 1 ]; then echo; return 0; fi
    printf '.'; sleep 2
  done
  echo; die "the frame did not come back on ADB within 3 minutes"
}
power_cycle() {
  # `adb reboot` hangs on many of these units; pull the power instead (start-here.md).
  pause "Pull the frame's power, wait 5 seconds, plug it back in."
  sleep 5; wait_adb; sleep 15
}
fetch() { # url sha256 dest
  if [ ! -f "$3" ] || [ "$(sha "$3")" != "$2" ]; then curl -fsSL "$1" -o "$3.part" && mv "$3.part" "$3"; fi
  [ "$(sha "$3")" = "$2" ] || die "$3: SHA-256 does not match the pinned value"
}
installed() { sh_ pm list packages | grep -qx "package:$1"; }
pkg_disabled() { sh_ "grep -o '<pkg name=\"$1\"[^>]*' /data/system/users/0/package-restrictions.xml" | grep -q 'enabled="2"'; }
home_is_kiosk() { sh_ "grep -o '<item name=[^>]*always=\"true\"' /data/system/users/0/package-restrictions.xml" | grep -q homehq; }
same_file() { cmp -s "$1" <(adb exec-out cat "$2" </dev/null); } # host-file device-path
system_ro() { sh_ mount | grep ' /system ' | grep -q '[( ]ro[,)]'; }
remount_ro() { sh_ 'sync; mount -o remount,ro /system' >/dev/null; system_ro || die "/system is still read-write: run 'adb shell mount -o remount,ro /system' and check"; }
serial() { adb get-serialno </dev/null 2>/dev/null | tr -d '\r'; }

step_check() {
  say "check: root ADB over USB, board"
  adb_ get-state >/dev/null 2>&1 || die "no frame on ADB. Get root ADB first (photo-frames/FLASH-DAY.md step 2)."
  # Network ADB (T3c) can depend on AiMOR, which the vendor step disables: USB only.
  [[ $(serial) != *:* ]] || die "ADB is over the network ($(serial)). Use USB ADB that survives a power cycle (start-here.md T7/T8)."
  [ "$(sh_ id | cut -d' ' -f1)" = "uid=0(root)" ] || die "adb shell is not root"
  [ "$(sh_ getprop sys.boot_completed)" = 1 ] || die "Android has not finished booting"
  echo "   fingerprint: $(sh_ getprop ro.build.fingerprint)"
  local out; out=$("$ROOT/scripts/pf1007l-boot/install.sh" check </dev/null) || { echo "$out"; die "install.sh check failed"; }
  [ -f "$BACKUP/SERIAL" ] && [ "$(cat "$BACKUP/SERIAL")" != "$(serial)" ] \
    && die "backups/$ID belongs to frame $(cat "$BACKUP/SERIAL"), not this one ($(serial)). Wrong frame id?"
  serial > "$BACKUP/SERIAL"
  ok "root USB ADB on an astar-m86_8723cs / Android 6.0.1 frame"
}

step_vendor() {
  say "vendor: close AiMOR's root shell, launcher, disable vendor apps"
  confirm "Confirm USB root ADB has already come back after a power cycle (start-here.md T8). Disabling AiMOR removes the other way in."
  # AiMOR runs an unencrypted root shell over TCP 7806. Block it for now (memory only), then disable.
  run_ 'iptables -C OUTPUT -p tcp --dport 7806 -j REJECT 2>/dev/null || iptables -I OUTPUT -p tcp --dport 7806 -j REJECT' DONE \
    || die "could not block TCP 7806"
  yes_ 'iptables -C OUTPUT -p tcp --dport 7806 -j REJECT' || die "could not block TCP 7806"
  fetch https://f-droid.org/repo/amirz.rootless.nexuslauncher_30911.apk \
    7fa44d560dc4577374d45176220de2c0b00a71e09d6d148cdea4e0a52d38404a "$DIAG/rootless.apk"
  installed amirz.rootless.nexuslauncher || adb_ install "$DIAG/rootless.apk" >/dev/null
  installed amirz.rootless.nexuslauncher || die "Rootless Launcher did not install"
  ok "Rootless Launcher installed (the escape route if the kiosk misbehaves)"
  sh_ pm list packages | grep -q '^package:' || die "pm list packages returned nothing"
  local targets=()
  for p in com.efercro.os.aimor com.yhk.qeota com.DeviceTest com.android.gl2jni; do
    installed "$p" && targets+=("$p")
  done
  for p in "${targets[@]}"; do
    pkg_disabled "$p" || { sh_ pm disable "$p" >/dev/null; sh_ am force-stop "$p" >/dev/null; }
  done
  printf '   waiting for package state to reach disk'
  local pending=1
  for _ in $(seq 1 60); do
    pending=0
    for p in "${targets[@]}"; do pkg_disabled "$p" || pending=1; done
    [ $pending = 0 ] && break; printf '.'; sleep 2
  done
  echo
  [ $pending = 0 ] || die "vendor apps not recorded as disabled yet; re-run this step"
  # Frames ship with a factory Wi-Fi network saved (YHK-03, 1YHK-03, AAA888-2.4G, A2). Forget those.
  # Your setup network stays for now (the frame needs it); FLASH-DAY.md step 4 covers it.
  local W='wpa_cli -p /data/misc/wifi/sockets -i wlan0' ids n
  ids=$(sh_ "$W list_networks" | awk -F'\t' 'NR>1 && $2 ~ /^(1?YHK-0[0-9]|AAA888-2\.4G|A2)$/ {print $1}')
  for n in $ids; do
    sh_ "$W remove_network $n" | grep -q OK || die "could not forget factory network #$n"
    echo "   forgot factory network #$n"
  done
  if [ -n "$ids" ]; then sh_ "$W save_config" | grep -q OK || die "wpa_cli save_config failed"; fi
  ok "vendor apps disabled: ${targets[*]}; AiMOR's port blocked"
  pause "Check the panel: if a Home chooser shows, pick Rootless Launcher and Always. Settings > Apps should open from it."
}

backup_valid() {
  [ -f "$BACKUP/SHA256SUMS" ] \
    && [ "$(wc -l < "$BACKUP/SHA256SUMS" | tr -d ' ')" = 2 ] \
    && grep -qE '^[0-9a-f]{64}  system\.img$' "$BACKUP/SHA256SUMS" \
    && grep -qE '^[0-9a-f]{64}  stock-webview\.tar$' "$BACKUP/SHA256SUMS" \
    && (cd "$BACKUP" && shasum -a 256 -c --strict --quiet SHA256SUMS 2>/dev/null)
}

step_backup() {
  say "backup: system partition + stock WebView -> backups/$ID/"
  if backup_valid; then ok "already backed up (checksums match)"; return; fi
  # Never overwrite an unverified backup: on a modified frame that would clobber the stock copy.
  if [ -e "$BACKUP/system.img" ] || [ -e "$BACKUP/stock-webview.tar" ] || [ -e "$BACKUP/SHA256SUMS" ]; then
    die "backups/$ID has an incomplete or mismatched backup. Inspect and move it aside before re-running."
  fi
  [ "$(sh_ readlink /dev/block/by-name/system)" = /dev/block/mmcblk0p7 ] || die "system is not mmcblk0p7: not the tested layout, stop"
  local want; want=$(( $(sh_ cat /sys/class/block/mmcblk0p7/size) * 512 ))
  [ "$want" = 1073741824 ] || echo "   note: system is $want bytes, not the tested 1073741824"
  echo "   reading $((want / 1048576)) MiB over USB, twice (about 10-15 minutes)"
  # Dim the screen and turn Wi-Fi off while dd runs so a laptop USB port doesn't brown out.
  # Persist original values and verify readback before deleting the files so interrupted runs recover.
  if [ ! -f "$BACKUP/orig-brightness" ]; then
    local b; b=$(sh_ settings get system screen_brightness)
    [[ $b =~ ^[0-9]+$ ]] && printf '%s\n' "$b" > "$BACKUP/orig-brightness"
  fi
  if [ ! -f "$BACKUP/orig-wifi" ]; then
    local w; w=$(sh_ settings get global wifi_on)
    [[ $w =~ ^[01]$ ]] && printf '%s\n' "$w" > "$BACKUP/orig-wifi"
  fi
  restore_power() {
    if [ -f "$BACKUP/orig-wifi" ]; then
      local ow; ow=$(cat "$BACKUP/orig-wifi")
      if [ "$ow" = 1 ]; then
        sh_ 'svc wifi enable' >/dev/null || true
        [ "$(sh_ settings get global wifi_on 2>/dev/null)" = 1 ] && rm -f "$BACKUP/orig-wifi" || true
      else rm -f "$BACKUP/orig-wifi"; fi
    fi
    if [ -f "$BACKUP/orig-brightness" ]; then
      local ob; ob=$(cat "$BACKUP/orig-brightness")
      if [[ $ob =~ ^[0-9]+$ ]]; then
        sh_ "settings put system screen_brightness $ob" >/dev/null || true
        [ "$(sh_ settings get system screen_brightness 2>/dev/null)" = "$ob" ] && rm -f "$BACKUP/orig-brightness" || true
      fi
    fi
  }
  trap restore_power EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  [ -f "$BACKUP/orig-wifi" ] && sh_ 'svc wifi disable' >/dev/null
  [ -f "$BACKUP/orig-brightness" ] && sh_ 'settings put system screen_brightness 10' >/dev/null
  adb_ exec-out 'dd if=/dev/block/by-name/system bs=1048576 2>/dev/null' > "$BACKUP/system.img.partial"
  [ "$(wc -c < "$BACKUP/system.img.partial" | tr -d ' ')" = "$want" ] || die "system.img is the wrong size; re-run"
  adb_ exec-out 'dd if=/dev/block/by-name/system bs=1048576 2>/dev/null' | cmp -s - "$BACKUP/system.img.partial" || die "second read differs; re-run"
  mv "$BACKUP/system.img.partial" "$BACKUP/system.img"
  adb_ exec-out 'toybox tar -C /system/app -cf - webview 2>/dev/null' > "$BACKUP/stock-webview.tar.partial"
  tar -tf "$BACKUP/stock-webview.tar.partial" > "$BACKUP/stock-webview.list" 2>/dev/null || die "stock WebView tar is incomplete; re-run"
  grep -q 'webview/webview.apk$' "$BACKUP/stock-webview.list" || die "stock WebView tar has no webview.apk"
  mv "$BACKUP/stock-webview.tar.partial" "$BACKUP/stock-webview.tar"
  restore_power
  trap - EXIT INT TERM
  (cd "$BACKUP" && shasum -a 256 system.img stock-webview.tar > SHA256SUMS)
  ok "backup in backups/$ID (gitignored; keep it until the frame has run for a week)"
}

webview_live() {
  sh_ dumpsys package com.android.webview | grep -q 'versionName=106.0.5249.126' \
    && yes_ '[ -f /system/app/webview/lib/arm/libwebviewchromium.so ]'
}

step_webview() {
  say "webview: install WebView 106 as a system app"
  if webview_live; then sh_ svc wifi enable >/dev/null; ok "WebView 106 already installed"; return; fi
  backup_valid || die "no verified backup in backups/$ID: run the backup step first"
  fetch https://raw.githubusercontent.com/LineageOS/android_external_chromium-webview_prebuilt_arm/4b0ae494a7dd/webview.apk \
    e2edc1f89ec1608b169da9e7ffc037190b70c7825f0be29694f4cae719980580 "$DIAG/webview.apk"
  local lib=$DIAG/webview-lib f n=0; rm -rf "$lib"; mkdir -p "$lib"
  unzip -q -j "$DIAG/webview.apk" 'lib/armeabi-v7a/*.so' -d "$lib"
  [ -f "$lib/libwebviewchromium.so" ] || die "webview.apk has no armeabi-v7a libraries"
  local free; free=$(sh_ toybox df -k /system | awk 'NR==2{print $4}')
  [ "${free:-0}" -gt 300000 ] || die "/system has ${free:-?} KiB free; the swap needs 300000"
  yes_ '[ ! -e /system/homehq-new-webview ] && [ ! -e /system/homehq-stock-webview ]' \
    || die "/system/homehq-*-webview exists from an earlier try: inspect by hand (docs/allwinner-a33-pf1007l.md section 6)"
  run_ 'rm -rf /data/local/tmp/wv && mkdir -p /data/local/tmp/wv/lib' DONE || die "could not stage in /data/local/tmp"
  adb_ push "$DIAG/webview.apk" /data/local/tmp/wv/webview.apk >/dev/null
  for f in "$lib"/*.so; do adb_ push "$f" /data/local/tmp/wv/lib/ >/dev/null; n=$((n + 1)); done
  run_ 'mount -o remount,rw /system && mkdir -p /system/homehq-new-webview/lib/arm &&
        cp /data/local/tmp/wv/webview.apk /system/homehq-new-webview/ &&
        cp /data/local/tmp/wv/lib/*.so /system/homehq-new-webview/lib/arm/ &&
        chown -R root:root /system/homehq-new-webview &&
        chmod 0755 /system/homehq-new-webview /system/homehq-new-webview/lib /system/homehq-new-webview/lib/arm &&
        chmod 0644 /system/homehq-new-webview/webview.apk /system/homehq-new-webview/lib/arm/*.so' STAGED \
    || { remount_ro; die "staging in /system failed (nothing live changed); remove /system/homehq-new-webview by hand"; }
  same_file "$DIAG/webview.apk" /system/homehq-new-webview/webview.apk || { remount_ro; die "staged webview.apk differs (nothing live changed)"; }
  for f in "$lib"/*.so; do
    same_file "$f" "/system/homehq-new-webview/lib/arm/$(basename "$f")" || { remount_ro; die "staged $(basename "$f") differs (nothing live changed)"; }
  done
  [ "$(sh_ 'ls -lR /system/homehq-new-webview' | grep -c -- '-rw-r--r-- root *root')" = $((n + 1)) ] \
    || { remount_ro; die "staged files are not 0644 root:root (nothing live changed)"; }
  # Swap. If the second move fails, put the stock tree straight back.
  run_ 'mv /system/app/webview /system/homehq-stock-webview && mv /system/homehq-new-webview /system/app/webview' SWAPPED || {
    sh_ '[ -e /system/app/webview ] || mv /system/homehq-stock-webview /system/app/webview' >/dev/null
    remount_ro; die "swap failed; stock WebView restored if it had moved. Check /system/app/webview by hand."
  }
  same_file "$DIAG/webview.apk" /system/app/webview/webview.apk || { remount_ro; die "live webview.apk differs: undo per docs/allwinner-a33-pf1007l.md section 6"; }
  remount_ro
  rm -rf "$lib"; sh_ rm -rf /data/local/tmp/wv
  # First boot after the swap runs dexopt; on some units that plus the Wi-Fi driver froze it.
  # Wi-Fi goes back on below, and on any re-run of this step.
  sh_ svc wifi disable >/dev/null
  power_cycle
  sh_ svc wifi enable >/dev/null
  webview_live || die "Package Manager does not report WebView 106 with its libraries"
  ok "WebView 106 live; stock copy kept at /system/homehq-stock-webview"
}

step_certs() {
  say "certs: GTS Root R1, GTS Root R4, ISRG Root X1"
  local roots=(
    "f013ecaf.0 https://pki.goog/repo/certs/gtsr1.pem d947432abde7b7fa90fc2e6b59101b1280e0e1c7e4e40fa3c6887fff57a7f4cf"
    "5acf816d.0 https://pki.goog/repo/certs/gtsr4.pem 349dfa4058c5e263123b398ae795573c4e1313c83fe68f93556cd5e8031b3c7d"
    "6187b673.0 https://letsencrypt.org/certs/isrgrootx1.pem 96bcec06264976f37460779acf28c5a7cfe8a3c0aae11a8ffcee05c0bddf08c6"
  )
  local r name url want todo=()
  dev_sha() { adb exec-out cat "/system/etc/security/cacerts/$1" </dev/null | openssl x509 -outform der 2>/dev/null | shasum -a 256 | cut -d' ' -f1; }
  # Download and check everything before touching /system.
  for r in "${roots[@]}"; do
    read -r name url want <<<"$r"
    curl -fsSL "$url" -o "$DIAG/$name.pem"
    [ "$(openssl x509 -in "$DIAG/$name.pem" -outform der | shasum -a 256 | cut -d' ' -f1)" = "$want" ] || die "$url: DER SHA-256 does not match docs/si006-uhale.md"
    # Stock layout: PEM, then the text dump with the SHA-1 fingerprint.
    { openssl x509 -in "$DIAG/$name.pem"; openssl x509 -in "$DIAG/$name.pem" -noout -text -fingerprint -sha1; } > "$DIAG/$name"
    if yes_ "[ -e /system/etc/security/cacerts/$name ]"; then
      [ "$(dev_sha "$name")" = "$want" ] || die "/system/etc/security/cacerts/$name exists and is a different certificate: do not overwrite, stop"
      ok "$name already present"
    else
      todo+=("$name")
    fi
  done
  if [ ${#todo[@]} -gt 0 ]; then
    for name in "${todo[@]}"; do adb_ push "$DIAG/$name" "/data/local/tmp/$name" >/dev/null; done
    for name in "${todo[@]}"; do
      run_ "mount -o remount,rw /system && cp /data/local/tmp/$name /system/etc/security/cacerts/$name && chown root:root /system/etc/security/cacerts/$name && chmod 0644 /system/etc/security/cacerts/$name && rm /data/local/tmp/$name" COPIED \
        || { remount_ro; die "could not install $name"; }
    done
    remount_ro
  fi
  for r in "${roots[@]}"; do
    read -r name url want <<<"$r"
    [ "$(dev_sha "$name")" = "$want" ] || die "$name on the frame does not match after install"
    sh_ "ls -l /system/etc/security/cacerts/$name" | grep -q -- '-rw-r--r-- root *root' || die "$name is not 0644 root:root"
  done
  ok "all three roots on the frame (they take effect at the next kiosk start)"
}

step_kiosk() {
  say "kiosk: install, save the frame URL, make it Home"
  local apk=$ROOT/dashboard/kiosk/build/homehq.apk
  if [ ! -s "$apk" ]; then
    : "${ANDROID_HOME:=/opt/homebrew/share/android-commandlinetools}"
    export ANDROID_HOME
    # Homebrew's openjdk@17 needs no sudo (the temurin cask does).
    if ! java -version >/dev/null 2>&1 && [ -d /opt/homebrew/opt/openjdk@17/bin ]; then export PATH=/opt/homebrew/opt/openjdk@17/bin:$PATH; fi
    java -version >/dev/null 2>&1 || die "no JDK: brew install openjdk@17"
    [ -d "$ANDROID_HOME/build-tools/34.0.0" ] || die "no Android build-tools 34 under $ANDROID_HOME (see dashboard/kiosk/build.sh)"
    (cd "$ROOT/dashboard" && bash kiosk/build.sh)
  fi
  adb_ install -r "$apk" >/dev/null
  installed $PKG || die "kiosk did not install"
  sh_ pm grant $PKG android.permission.WRITE_SECURE_SETTINGS >/dev/null
  local url; url=$(cd "$ROOT/photo-frames" && node scripts/frame.mjs url "$ID")
  [[ $url == https://*'?k='* ]] || die "no kiosk URL for $ID: run (cd photo-frames && npm run frame -- new $ID && npm run frame -- push $ID)"
  "$ROOT/scripts/set-kiosk-url.sh" "$url" >/dev/null
  local saved=''
  for _ in $(seq 1 15); do saved=$("$ROOT/scripts/set-kiosk-url.sh"); [ "$saved" = "$url" ] && break; sleep 2; done
  [ "$saved" = "$url" ] || die "kiosk URL did not save"
  ok "kiosk URL saved"
  sh_ am start -n $PKG/.MainActivity --ez home true >/dev/null
  if ! home_is_kiosk; then
    sh_ am start -a android.intent.action.MAIN -c android.intent.category.HOME >/dev/null
    pause "On the panel: tap Home HQ, then ALWAYS (if it's under 'Use a different app', tap it, then Always on the row that comes back)."
    printf '   waiting for Android to save the Home choice'
    for _ in $(seq 1 20); do home_is_kiosk && break; printf '.'; sleep 2; done
    echo
    home_is_kiosk || die "Home choice did not stick (always=\"true\" missing); re-run the kiosk step"
  fi
  sleep 30 # let the rest of the package state settle before anyone pulls the power
  ok "kiosk is the Home app"
}

step_settings() {
  say "settings: time zone, automatic time, animations"
  local tz; tz=$(cd "$ROOT/photo-frames" && node -e "console.log(JSON.parse(require('fs').readFileSync('profiles/$ID.json','utf8')).location.tz)")
  [ "$(sh_ getprop persist.sys.timezone)" = "$tz" ] || sh_ service call alarm 3 s16 "$tz" >/dev/null
  [ "$(sh_ getprop persist.sys.timezone)" = "$tz" ] || die "time zone did not change to $tz"
  sh_ 'settings put global auto_time 1; settings put global animator_duration_scale 0; settings put global window_animation_scale 0; settings put global transition_animation_scale 0'
  [ "$(sh_ settings get global auto_time)" = 1 ] || die "auto_time is not 1"
  ok "time zone $tz, automatic time on, animations off"
}

step_bootfix() {
  say "bootfix: fixed MAC, clock, deferred Wi-Fi (scripts/pf1007l-boot)"
  # Per-frame config in backups/<id>/ (gitignored). The shared frame-boot.conf, which may hold
  # another frame's settings, is not touched.
  local conf=$BACKUP/frame-boot.conf
  sed -e 's/^NTP_SERVER=.*/NTP_SERVER=time.google.com/' -e 's/^WIFI_DEFER=.*/WIFI_DEFER=1/' \
      -e 's/^POWER_FIX=.*/POWER_FIX=0/' -e 's/^FIREWALL=.*/FIREWALL=0/' -e 's/^ADB_ALLOW=.*/ADB_ALLOW=/' \
      -e "s#^KIOSK=.*#KIOSK=$PKG/.MainActivity#" "$ROOT/scripts/pf1007l-boot/frame-boot.conf.example" > "$conf"
  # Skip only if already installed with this config AND live verification passes (including MAC).
  if yes_ 'grep -q frame-boot-hook /system/bin/install-recovery.sh' \
    && diff -q <(grep -v '^MAC=' "$conf") <(adb exec-out cat /data/local/frame-boot.conf </dev/null | grep -v '^MAC=') >/dev/null; then
    local vout; vout=$(FRAME_BOOT_CONF=$conf "$ROOT/scripts/pf1007l-boot/install.sh" verify </dev/null 2>&1) || true
    if grep -q 'wlan0 MAC is the configured one' <<<"$vout"; then
      ok "boot fixes already installed and verified"; return
    fi
  fi
  FRAME_BOOT_CONF=$conf "$ROOT/scripts/pf1007l-boot/install.sh" apply </dev/null
  power_cycle
  local out; out=$(FRAME_BOOT_CONF=$conf "$ROOT/scripts/pf1007l-boot/install.sh" verify </dev/null) || { echo "$out"; die "install.sh verify failed"; }
  echo "$out" | sed -n '/This boot/,$p'
  grep -q 'wlan0 MAC is the configured one' <<<"$out" || die "wlan0 MAC is not the configured one after the boot"
  ok "boot fixes verified"
}

step_wifi() {
  say "wifi: save the recipient's network"
  [ -n "${WIFI_SSID:-}" ] && [ -n "${WIFI_PSK:-}" ] || die "set WIFI_SSID and WIFI_PSK in the environment (not on the command line history)"
  [[ $WIFI_SSID != *[\"\'\\]* && $WIFI_PSK != *[\"\'\\]* ]] || die "SSID/password with quotes or backslashes: add it on the panel instead (two-finger hold > Wi-Fi settings)"
  [ ${#WIFI_PSK} -ge 8 ] && [ ${#WIFI_PSK} -le 63 ] || die "WPA passwords are 8-63 characters"
  local W='wpa_cli -p /data/misc/wifi/sockets -i wlan0' n old olds
  olds=$(sh_ "$W list_networks" | awk -F'\t' -v s="$WIFI_SSID" 'NR>1 && $2 == s {print $1}')
  # Add and save the new entry first, then remove any older duplicates so a failed setup
  # never leaves the frame with no working network.
  n=$(sh_ "$W add_network" | tail -1)
  [[ $n =~ ^[0-9]+$ ]] || die "wpa_cli add_network failed: $n"
  undo() { sh_ "$W remove_network $n" >/dev/null; die "$1"; }
  sh_ "$W set_network $n ssid '\"$WIFI_SSID\"'" | grep -q OK || undo "set ssid failed"
  sh_ "$W set_network $n psk '\"$WIFI_PSK\"'" | grep -q OK || undo "set psk failed"
  sh_ "$W enable_network $n" | grep -q OK || undo "enable_network failed"
  sh_ "$W save_config" | grep -q OK || undo "save_config failed"
  for old in $olds; do
    [ "$old" = "$n" ] && continue
    sh_ "$W remove_network $old" | grep -q OK || die "could not remove older duplicate #$old (new entry #$n is saved)"
  done
  if [ -n "$olds" ]; then sh_ "$W save_config" | grep -q OK || die "save_config failed after removing duplicates"; fi
  sh_ "$W list_networks" | awk -F'\t' 'NR>1 {print $2}' | grep -qxF "$WIFI_SSID" || die "\"$WIFI_SSID\" is not in the saved list"
  ok "\"$WIFI_SSID\" saved; the frame joins it when it is in range"
  echo "   Android's Wi-Fi settings may not list it until the next boot. That's normal."
}

step_lockdown() {
  say "lockdown: network ADB off"
  # Root ADB with no key check must not listen on the recipient's Wi-Fi. USB ADB stays for repairs.
  sh_ "setprop persist.adb.tcp.port ''; setprop service.adb.tcp.port ''; rm -f /data/property/persist.adb.tcp.port" >/dev/null
  [ -z "$(sh_ getprop persist.adb.tcp.port)" ] || die "persist.adb.tcp.port is still set"
  yes_ '[ ! -e /data/property/persist.adb.tcp.port ]' || die "/data/property/persist.adb.tcp.port is still there"
  sh_ 'netstat -an' | grep -q ':5555 .*LISTEN' && echo "   adbd still listens on 5555 until the next power cycle; the final step checks"
  ok "network ADB off from the next boot"
}

step_final() {
  say "final: after a power cycle"
  pause "Pull the power, wait 5 seconds, plug it back in. It should come up into the slideshow by itself."
  sleep 5; wait_adb; sleep 15
  [ -z "$(sh_ getprop persist.adb.tcp.port)$(sh_ getprop service.adb.tcp.port)" ] || die "a network ADB port is still set"
  local ns; ns=$(sh_ 'netstat -an && echo NETSTAT_OK')
  grep -q '^NETSTAT_OK$' <<<"$ns" && grep -qi 'proto' <<<"$ns" || die "could not read netstat output from the frame"
  grep -q ':5555 .*LISTEN' <<<"$ns" && die "adbd listens on TCP 5555 after the reboot"
  grep -q ':7806' <<<"$ns" && die "something is connected to AiMOR's port 7806"
  home_is_kiosk || die "the kiosk is no longer the Home app"
  sh_ 'dumpsys window' | grep -q "mCurrentFocus=.*$PKG" || echo "   note: the kiosk is not in focus right now; look at the panel"
  (cd "$ROOT/photo-frames" && node scripts/frame.mjs check "$ID") || die "the Worker is not serving this frame properly (see above)"
  cat <<EOF

   Before it goes in the box:
   - (cd photo-frames && npm run frame -- status) shows $ID checked in within the last few minutes.
   - Wi-Fi: FLASH-DAY.md step 4 (save theirs, forget yours).
   - Pack a wall charger of 2 A or more. A laptop port browns it out.
   - The kiosk URL holds the frame's key. To cut a frame off: npm run frame -- revoke $ID
EOF
}

# The check always runs first, so a single step can't change the wrong or an unrooted frame.
step_check
for s in "${STEPS[@]}"; do
  [ "$s" = check ] && continue
  declare -F "step_$s" >/dev/null || die "unknown step: $s"
  "step_$s"
done
