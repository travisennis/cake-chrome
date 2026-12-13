#!/usr/bin/env bash
# Offline QA for scripts/dev-chrome.sh. Uses a fake Chrome executable, starts
# no real browser, and makes no model calls.
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
host="$root/dist/cake-chrome-host"
extension="$root/dist/extension"
script="$root/scripts/dev-chrome.sh"

[ -x "$host" ] || {
  echo "dev-chrome-test: missing $host; run just build" >&2
  exit 1
}
[ -f "$extension/manifest.json" ] || {
  echo "dev-chrome-test: missing $extension/manifest.json; run just build" >&2
  exit 1
}

tmp=$(mktemp -d "${TMPDIR:-/tmp}/cake-chrome-dev-qa.XXXXXX")
fake_chrome="$tmp/fake-chrome"
args_file="$tmp/args"
state_file="$tmp/state-env"
pids_file="$tmp/pids"

cleanup() {
  if [ -f "$tmp/dev/chrome.pid" ]; then
    pid=$(cat "$tmp/dev/chrome.pid")
    kill "$pid" 2>/dev/null || true
  fi
  rm -rf "$tmp"
}
trap cleanup EXIT

cat >"$fake_chrome" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$$" >>"$CAPTURE_PIDS"
printf '%s\n' "$@" >"$CAPTURE_ARGS"
printf '%s\n' "${CAKE_CHROME_STATE_DIR:-}" >"$CAPTURE_STATE"
trap 'kill "$child" 2>/dev/null || true; exit 0' TERM INT EXIT
sleep 30 &
child=$!
wait "$child"
EOF
chmod +x "$fake_chrome"

export CAPTURE_PIDS="$pids_file"
export CAPTURE_ARGS="$args_file"
export CAPTURE_STATE="$state_file"
export CAKE_CHROME_DEV_DIR="$tmp/dev"
export CAKE_CHROME_DEV_BROWSER="$fake_chrome"
unset CAKE_CHROME_DEV_EXTENSION_ID

fail() {
  echo "dev-chrome-test: $*" >&2
  exit 1
}

mode_of() {
  case "$(uname -s)" in
    Darwin) stat -f '%Lp' "$1" ;;
    *) stat -c '%a' "$1" ;;
  esac
}

manifest="$tmp/dev/profile/NativeMessagingHosts/com.travisennis.cake_chrome.json"
state_dir="$tmp/dev/state"
expected_id=gaddbngefogempjehahjimdphmedijnb

bash "$script" >"$tmp/first.out"
[ -f "$manifest" ] || fail "profile-local manifest was not written"
[ "$(mode_of "$manifest")" = 644 ] || fail "manifest mode is not 0644"
grep -Fq "\"path\": \"$host\"" "$manifest" || fail "manifest host path is wrong"
grep -Fq "chrome-extension://$expected_id/" "$manifest" || fail "manifest extension ID is wrong"
[ -d "$state_dir" ] || fail "isolated state directory was not created"
[ "$(mode_of "$state_dir")" = 700 ] || fail "state directory mode is not 0700"
grep -Fq -- "--user-data-dir=$tmp/dev/profile" "$args_file" || fail "Chrome profile was not isolated"
grep -Fq -- "--new-window" "$args_file" || fail "Chrome was not asked for a new window"
grep -Fq "chrome://extensions/" "$args_file" || fail "Chrome did not open chrome://extensions/"
grep -Fq -- "--no-first-run" "$args_file" || fail "Chrome first-run setup was not disabled"
grep -Fq -- "--no-default-browser-check" "$args_file" || fail "Chrome default-browser check was not disabled"
[ "$(cat "$state_file")" = "$state_dir" ] || fail "Chrome did not receive CAKE_CHROME_STATE_DIR"
grep -Fq "First run only:" "$tmp/first.out" || fail "first-run Load unpacked guidance is missing"
[ "$(wc -l <"$pids_file" | tr -d ' ')" = 1 ] || fail "more than one fake Chrome started"

bash "$script" >"$tmp/second.out"
grep -Fq "already running" "$tmp/second.out" || fail "second run did not report the existing profile"
[ "$(wc -l <"$pids_file" | tr -d ' ')" = 1 ] || fail "second run started another Chrome"

echo "PASS: dev-chrome-test (fake Chrome, offline)"
