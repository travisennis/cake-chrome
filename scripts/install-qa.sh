#!/usr/bin/env bash
# Offline install QA for the native-messaging manifest. Uses a temporary HOME,
# never starts Chrome, and never calls a model.
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
host_source="$root/dist/cake-chrome-host"
extension_source="$root/dist/extension"
[ -x "$host_source" ] || {
  echo "install-qa: missing $host_source; run just build" >&2
  exit 1
}
[ -f "$extension_source/manifest.json" ] || {
  echo "install-qa: missing $extension_source/manifest.json; run just build" >&2
  exit 1
}

tmp=$(mktemp -d "${TMPDIR:-/tmp}/cake-chrome-install-qa.XXXXXX")
tmp=$(cd "$tmp" && pwd -P)
daemon_root="/tmp/cake-chrome-install-qa.$$"
rm -rf "$daemon_root"
cleanup() {
  if [ -n "${host_bin:-}" ] && [ -x "$host_bin" ]; then
    CAKE_CHROME_STATE_DIR="$daemon_root" "$host_bin" daemon stop >/dev/null 2>&1 || true
  fi
  rm -rf "$tmp" "$daemon_root"
}
trap cleanup EXIT

home="$tmp/home"
work="$tmp/work"
mkdir -p "$home/bin" "$tmp/config" "$tmp/state" "$work/dist"
cp "$host_source" "$home/bin/cake-chrome-host"
chmod 700 "$home/bin/cake-chrome-host"
cp -R "$extension_source" "$work/dist/extension"

# A second build exercises a real Homebrew-style upgrade: the stable symlink is
# retargeted and the next native connection must replace the daemon.
next_source="$tmp/cake-chrome-host-next"
(cd "$root" && go build -trimpath \
  -ldflags '-X github.com/travisennis/cake-chrome/host/internal/version.Value=qa-next' \
  -o "$next_source" ./host/cmd/cake-chrome-host)

cat >"$home/bin/cake" <<'EOF'
#!/bin/sh
case "$1" in
  --version|-version|version)
    printf 'cake 0.0.0-install-qa\n'
    ;;
  debug)
    cat <<'JSON'
{"status":"ok","data":{"model":{"name":"install-qa-model","source":"default_model","configured":true,"credential":{"source":"environment","name":"INSTALL_QA_API_KEY","present":true,"value":"install-qa-secret-do-not-print"}}}}
JSON
    ;;
  *)
    exit 2
    ;;
esac
EOF
chmod 700 "$home/bin/cake"

export HOME="$home"
export XDG_CONFIG_HOME="$tmp/config"
export CAKE_CHROME_STATE_DIR="$tmp/state/cake-chrome"
export CAKE_BIN="$home/bin/cake"
unset CAKE_CHROME_HOST_BIN

host_bin="$home/bin/cake-chrome-host"
hooks="$tmp/config/cake/hooks.json"
default_id=gaddbngefogempjehahjimdphmedijnb
extension_id=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
other_id=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb

fail() {
  echo "install-qa: $*" >&2
  exit 1
}

write_legacy_hook() {
  local host=$1
  mkdir -p "$(dirname "$hooks")"
  cat >"$hooks" <<EOF
{
  "version": 1,
  "hooks": {
    "PreToolUse": [
      {"matcher": "Bash", "hooks": [{"type": "command", "command": "existing-hook"}]},
      {"matcher": "*", "x-cake-chrome": "approval", "hooks": [{"type": "command", "command": "exec '$host' approval-hook", "timeout": 60, "fail_closed": true}]}
    ]
  }
}
EOF
}

resolve_path() {
  if command -v realpath >/dev/null 2>&1; then
    realpath "$1"
    return
  fi
  local dir
  dir=$(cd "$(dirname "$1")" && pwd -P)
  printf '%s/%s\n' "$dir" "$(basename "$1")"
}

inode_of() {
  case "$(uname -s)" in
    Darwin) stat -f '%i' "$1" ;;
    *) stat -c '%i' "$1" ;;
  esac
}

default_output=$("$host_bin" install --browser chrome)
grep -Fq "chrome-extension://$default_id/" <<<"$default_output" ||
  fail "default install did not use the store extension ID"
[ ! -e "$hooks" ] || fail "clean install created a legacy hooks file"
"$host_bin" uninstall --browser chrome >/dev/null
if "$host_bin" install --extension-id "" --browser chrome >/dev/null 2>&1; then
  fail "install accepted an empty extension ID"
fi
if "$host_bin" install --extension-id short --browser chrome >/dev/null 2>&1; then
  fail "install accepted an invalid extension ID"
fi

install_output=$("$host_bin" install --extension-id "$extension_id" --browser chrome)
manifest=$(printf '%s\n' "$install_output" | sed -n 's/^  manifest: //p')
host_path=$(printf '%s\n' "$install_output" | sed -n 's/^  host: //p')
[ -n "$manifest" ] || fail "install did not print a manifest path"
[ -n "$host_path" ] || fail "install did not print a host path"
[ -f "$manifest" ] || fail "manifest $manifest was not written"
host_real=$(resolve_path "$host_bin")
[ "$host_path" = "$host_bin" ] || fail "manifest host path is $host_path, want the launch path $host_bin"
[ "$(resolve_path "$host_path")" = "$host_real" ] || fail "manifest host path does not resolve to the installed host"
grep -Fq "\"name\": \"com.travisennis.cake_chrome\"" "$manifest" ||
  fail "manifest name is missing"
grep -Fq "\"path\": \"$host_path\"" "$manifest" ||
  fail "manifest host path is missing"
grep -Fq "\"chrome-extension://$extension_id/\"" "$manifest" ||
  fail "manifest extension origin is missing"
case "$(uname -s)" in
  Darwin) manifest_mode=$(stat -f '%Lp' "$manifest") ;;
  *) manifest_mode=$(stat -c '%a' "$manifest") ;;
esac
[ "$manifest_mode" = 644 ] || fail "manifest mode is $manifest_mode, want 644"

inode_before=$(inode_of "$manifest")
repeat_output=$("$host_bin" install --extension-id "$extension_id" --browser chrome)
inode_after=$(inode_of "$manifest")
grep -Fq "already installed" <<<"$repeat_output" ||
  fail "repeated install did not report an existing manifest"
[ "$inode_before" = "$inode_after" ] || fail "repeated install rewrote the manifest"

run_doctor() {
  (cd "$work" && "$host_bin" doctor --json --extension-id "$extension_id")
}

if ! run_doctor >"$tmp/doctor.json" 2>&1; then
  cat "$tmp/doctor.json" >&2
  fail "doctor rejected the installed manifest"
fi
grep -Fq '"name": "native-manifest"' "$tmp/doctor.json" ||
  fail "doctor did not report the native manifest"
grep -Fq '"name": "extension-id"' "$tmp/doctor.json" ||
  fail "doctor did not report the extension ID"
grep -Fq "origin $extension_id" "$tmp/doctor.json" ||
  fail "doctor did not report the installed origin"
grep -Fq "$host_path" "$tmp/doctor.json" ||
  fail "doctor did not report the installed host path"
grep -Fq '"name": "model"' "$tmp/doctor.json" ||
  fail "doctor did not report the Cake model"
grep -Fq 'install-qa-model' "$tmp/doctor.json" ||
  fail "doctor did not report the configured model name"
grep -Fq '"name": "credential"' "$tmp/doctor.json" ||
  fail "doctor did not report the Cake credential"
grep -Fq 'INSTALL_QA_API_KEY' "$tmp/doctor.json" ||
  fail "doctor did not report the credential variable name"
if grep -Fq 'install-qa-secret-do-not-print' "$tmp/doctor.json"; then
  fail "doctor printed the credential value"
fi

env_secret='install-qa-private-env-secret-do-not-print'
printf '%s\n' "$env_secret" | "$host_bin" env set INSTALL_QA_API_KEY >/dev/null
case "$(uname -s)" in
  Darwin) env_mode=$(stat -f '%Lp' "$CAKE_CHROME_STATE_DIR/env") ;;
  *) env_mode=$(stat -c '%a' "$CAKE_CHROME_STATE_DIR/env") ;;
esac
[ "$env_mode" = 600 ] || fail "private environment mode is $env_mode, want 600"
run_doctor >"$tmp/doctor-env.json" 2>&1 || {
  cat "$tmp/doctor-env.json" >&2
  fail "doctor rejected the private environment file"
}
grep -Fq '"name": "env-file"' "$tmp/doctor-env.json" ||
  fail "doctor did not report the private environment file"
grep -Fq 'private environment file' "$tmp/doctor-env.json" ||
  fail "doctor did not report the private credential source"
if grep -Fq "$env_secret" "$tmp/doctor-env.json"; then
  fail "doctor printed the private environment value"
fi
"$host_bin" env unset INSTALL_QA_API_KEY >/dev/null

brave_output=$("$host_bin" install --extension-id "$extension_id" --browser brave)
brave_manifest=$(printf '%s\n' "$brave_output" | sed -n 's/^  manifest: //p')
[ -f "$brave_manifest" ] || fail "brave manifest was not written"
"$host_bin" uninstall --browser brave >/dev/null
[ -f "$manifest" ] || fail "uninstalling brave removed the chrome manifest"
[ ! -e "$brave_manifest" ] || fail "brave manifest was not removed"

sed "s|chrome-extension://$extension_id/|chrome-extension://$other_id/|" "$manifest" >"$manifest.tmp"
mv "$manifest.tmp" "$manifest"
if run_doctor >"$tmp/doctor-mismatch.json" 2>&1; then
  fail "doctor accepted an origin mismatch"
fi
grep -Fq "does not match extension ID $extension_id" "$tmp/doctor-mismatch.json" ||
  fail "doctor did not explain the origin mismatch"

"$host_bin" install --extension-id "$extension_id" --browser chrome >/dev/null
stale_host="$tmp/stale/cake-chrome-host"
mkdir -p "$(dirname "$stale_host")"
cp "$host_bin" "$stale_host"
chmod 700 "$stale_host"
sed "s|\"path\": \"$host_path\"|\"path\": \"$stale_host\"|" "$manifest" >"$manifest.tmp"
mv "$manifest.tmp" "$manifest"
if run_doctor >"$tmp/doctor-stale.json" 2>&1; then
  fail "doctor accepted a stale host path"
fi
grep -Fq "is stale; expected $host_path" "$tmp/doctor-stale.json" ||
  fail "doctor did not explain the stale host path"

# A stable symlink is the Homebrew upgrade path: install must record the link,
# not the Cellar target, in the manifest.
stable_host="$home/opt/bin/cake-chrome-host"
mkdir -p "$(dirname "$stable_host")"
ln -s "$host_bin" "$stable_host"
stable_output=$("$stable_host" install --extension-id "$extension_id" --browser chrome)
stable_host_path=$(printf '%s\n' "$stable_output" | sed -n 's/^  host: //p')
[ "$stable_host_path" = "$stable_host" ] ||
  fail "install resolved the stable symlink to $stable_host_path, want $stable_host"
[ "$(resolve_path "$stable_host")" = "$host_real" ] ||
  fail "the stable symlink does not resolve to the installed host"
grep -Fq "\"path\": \"$stable_host\"" "$manifest" ||
  fail "manifest did not keep the stable symlink"

# Install migrates only the tagged Cake Chrome approval entry and leaves other
# user hooks in place.
write_legacy_hook "$stable_host"
migration_output=$("$stable_host" install --extension-id "$extension_id" --browser chrome)
grep -Fq "Removed the retired approval hook" <<<"$migration_output" ||
  fail "install did not remove the legacy approval hook"
grep -Fq "existing-hook" "$hooks" ||
  fail "install removed an unrelated hook"
if grep -Fq "approval-hook" "$hooks"; then
  fail "install left the legacy approval hook"
fi

# Simulate an upgrade from the former Cellar-pinned layout. One install from the
# stable path must repair the manifest and remove the old tagged hook.
legacy_host="$tmp/Cellar/cake-chrome-host/0.2.0/bin/cake-chrome-host"
mkdir -p "$(dirname "$legacy_host")"
cp "$host_bin" "$legacy_host"
chmod 700 "$legacy_host"
sed "s|\"path\": \"$stable_host\"|\"path\": \"$legacy_host\"|" "$manifest" >"$manifest.tmp"
mv "$manifest.tmp" "$manifest"
write_legacy_hook "$legacy_host"
repair_output=$("$stable_host" install --extension-id "$extension_id" --browser chrome)
grep -Fq "Removed the retired approval hook" <<<"$repair_output" ||
  fail "install did not remove the legacy Cellar approval hook"
grep -Fq "\"path\": \"$stable_host\"" "$manifest" ||
  fail "install did not repair the legacy manifest path"
grep -Fq "existing-hook" "$hooks" ||
  fail "the Cellar migration removed an unrelated hook"
if grep -Fq "approval-hook" "$hooks"; then
  fail "the Cellar migration left the legacy approval hook"
fi

# A daemon left by another build is detected by doctor and replaced by the shim.
CAKE_CHROME_STATE_DIR="$daemon_root" "$host_bin" daemon run >"$tmp/daemon.log" 2>&1 &
daemon_old=$!
for _ in $(seq 1 100); do
  [ -f "$daemon_root/daemon.json" ] && [ -S "$daemon_root/host.sock" ] && break
  sleep 0.05
done
[ -f "$daemon_root/daemon.json" ] || fail "daemon did not write daemon.json"
[ -S "$daemon_root/host.sock" ] || fail "daemon did not create its socket"
old_pid=$(sed -n 's/^  "pid": \([0-9][0-9]*\),$/\1/p' "$daemon_root/daemon.json")
[ -n "$old_pid" ] || fail "daemon state has no pid"
sed 's/"host_version": "dev"/"host_version": "stale-build"/' "$daemon_root/daemon.json" >"$daemon_root/daemon.tmp"
chmod 600 "$daemon_root/daemon.tmp"
mv "$daemon_root/daemon.tmp" "$daemon_root/daemon.json"
grep -Fq '"host_version": "stale-build"' "$daemon_root/daemon.json" ||
  fail "could not mark the daemon state stale"
CAKE_CHROME_STATE_DIR="$daemon_root" "$host_bin" doctor --json --extension-id "$extension_id" >"$tmp/doctor-daemon.json" 2>&1 || {
  cat "$tmp/doctor-daemon.json" >&2
  fail "doctor failed while the stale daemon was running"
}
grep -Fq '"name": "daemon"' "$tmp/doctor-daemon.json" ||
  fail "doctor did not report the daemon"
grep -Fq 'does not match this host' "$tmp/doctor-daemon.json" ||
  fail "doctor did not detect the stale daemon"
grep -Fq 'cake-chrome-host install' "$tmp/doctor-daemon.json" ||
  fail "doctor did not name the daemon repair command"

# Retarget the stable link as brew upgrade does, then connect through it.
ln -sfn "$next_source" "$stable_host"
[ "$(resolve_path "$stable_host")" = "$(resolve_path "$next_source")" ] ||
  fail "stable symlink did not move to the next build"
CAKE_CHROME_STATE_DIR="$daemon_root" "$stable_host" native </dev/null >/dev/null 2>&1 ||
  fail "native connection did not replace the stale daemon"
new_pid=""
for _ in $(seq 1 100); do
  new_pid=$(sed -n 's/^  "pid": \([0-9][0-9]*\),$/\1/p' "$daemon_root/daemon.json" 2>/dev/null || true)
  if [ -n "$new_pid" ] && [ "$new_pid" != "$old_pid" ] && grep -Fq '"host_version": "qa-next"' "$daemon_root/daemon.json"; then
    break
  fi
  sleep 0.05
done
[ -n "$new_pid" ] && [ "$new_pid" != "$old_pid" ] ||
  fail "the shim did not start a new daemon"
grep -Fq '"host_version": "qa-next"' "$daemon_root/daemon.json" ||
  fail "the new daemon did not record the upgraded build"
CAKE_CHROME_STATE_DIR="$daemon_root" "$stable_host" daemon stop >/dev/null
wait "$daemon_old" 2>/dev/null || true

uninstall_output=$("$host_bin" uninstall --browser chrome)
grep -Fq "Removed the native-messaging manifest" <<<"$uninstall_output" ||
  fail "uninstall did not report a removal"
[ ! -e "$manifest" ] || fail "uninstall left the manifest in place"
repeat_uninstall=$("$host_bin" uninstall --browser chrome)
grep -Fq "No native-messaging manifest" <<<"$repeat_uninstall" ||
  fail "repeated uninstall was not idempotent"

echo "PASS: install-qa (offline, temporary HOME)"
