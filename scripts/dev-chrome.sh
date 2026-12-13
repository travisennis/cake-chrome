#!/usr/bin/env bash
# Launch a disposable desktop Chrome profile for the unpacked extension.
# Branded Chrome ignores --load-extension, so the first run still needs one
# manual Load unpacked click at chrome://extensions.
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
host="$root/dist/cake-chrome-host"
extension="$root/dist/extension"
template="$root/packaging/com.travisennis.cake_chrome.json.template"

# Keep this in sync with the manifest key. scripts/check-extension.mjs asserts
# that the key, this ID, and the host's default install ID all agree.
default_extension_id=gaddbngefogempjehahjimdphmedijnb

die() {
  printf 'dev-chrome: %s\n' "$*" >&2
  exit 1
}

[ -x "$host" ] || die "missing $host; run just build"
[ -f "$extension/manifest.json" ] || die "missing $extension/manifest.json; run just build"
[ -f "$template" ] || die "missing $template"

dev_dir=${CAKE_CHROME_DEV_DIR:-"$root/.dev-chrome"}
case "$dev_dir" in
  /*) ;;
  *) dev_dir="$root/$dev_dir" ;;
esac

profile="$dev_dir/profile"
state="$dev_dir/state"
manifest_dir="$profile/NativeMessagingHosts"
manifest="$manifest_dir/com.travisennis.cake_chrome.json"
extension_id=${CAKE_CHROME_DEV_EXTENSION_ID:-$default_extension_id}

if [[ ! $extension_id =~ ^[a-p]{32}$ ]]; then
  die "extension ID must be 32 characters in a-p"
fi

find_chrome() {
  if [ -n "${CAKE_CHROME_DEV_BROWSER:-}" ]; then
    [ -x "$CAKE_CHROME_DEV_BROWSER" ] ||
      die "CAKE_CHROME_DEV_BROWSER is not executable: $CAKE_CHROME_DEV_BROWSER"
    printf '%s\n' "$CAKE_CHROME_DEV_BROWSER"
    return 0
  fi

  local candidate
  case "$(uname -s)" in
    Darwin)
      for candidate in \
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
        "$HOME/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
        "/Applications/Chromium.app/Contents/MacOS/Chromium"; do
        if [ -x "$candidate" ]; then
          printf '%s\n' "$candidate"
          return 0
        fi
      done
      ;;
    Linux)
      for candidate in google-chrome google-chrome-stable chromium chromium-browser; do
        if resolved=$(command -v "$candidate" 2>/dev/null); then
          printf '%s\n' "$resolved"
          return 0
        fi
      done
      ;;
  esac
  return 1
}

chrome_path=$(find_chrome) ||
  die "Chrome was not found; set CAKE_CHROME_DEV_BROWSER=/path/to/chrome"

mkdir -p "$manifest_dir" "$state"
chmod 700 "$profile" "$state"

manifest_tmp="$manifest.tmp.$$"
cleanup() { rm -f "$manifest_tmp"; }
trap cleanup EXIT

sed \
  -e "s|__HOST_PATH__|$host|g" \
  -e "s|__EXTENSION_ID__|$extension_id|g" \
  "$template" >"$manifest_tmp"
chmod 644 "$manifest_tmp"
if [ -f "$manifest" ] && cmp -s "$manifest_tmp" "$manifest"; then
  chmod 644 "$manifest"
  rm -f "$manifest_tmp"
else
  mv "$manifest_tmp" "$manifest"
fi
trap - EXIT

# A daemon from an earlier build would keep serving the old binary.
CAKE_CHROME_STATE_DIR="$state" "$host" daemon stop >/dev/null 2>&1 || true

if pgrep -f -- "--user-data-dir=$profile" >/dev/null 2>&1; then
  printf 'dev-chrome: the dedicated profile is already running.\n'
  printf '  Reload the extension at chrome://extensions after extension changes.\n'
  printf '  Reopen the panel to reconnect to the rebuilt host.\n'
  printf '  State: %s\n' "$state"
  exit 0
fi

chrome_log="$dev_dir/chrome.log"
printf 'dev-chrome: launching %s\n' "$chrome_path"
printf '  profile: %s\n' "$profile"
printf '  state:   %s\n' "$state"
printf '  host:    %s\n' "$host"
printf '  manifest: %s\n' "$manifest"

nohup env CAKE_CHROME_STATE_DIR="$state" "$chrome_path" \
  --user-data-dir="$profile" \
  --no-first-run \
  --no-default-browser-check \
  --new-window "chrome://extensions/" \
  </dev/null >"$chrome_log" 2>&1 &
chrome_pid=$!
printf '%s\n' "$chrome_pid" >"$dev_dir/chrome.pid"

sleep 1
if ! kill -0 "$chrome_pid" 2>/dev/null; then
  printf 'dev-chrome: Chrome exited during startup; see %s\n' "$chrome_log" >&2
  tail -n 20 "$chrome_log" >&2 || true
  exit 1
fi

printf 'dev-chrome: Chrome pid %s; log %s\n' "$chrome_pid" "$chrome_log"
printf '\nFirst run only:\n'
printf '  1. In chrome://extensions, enable Developer mode.\n'
printf '  2. Choose Load unpacked and select %s.\n' "$extension"
printf '  3. Open a page and click the Cake toolbar icon.\n'
printf '\nRe-run this recipe after host changes; reload the extension after extension changes.\n'
