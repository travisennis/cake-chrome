# Packaging P0

The host is a normal executable. Chrome finds it through a native-messaging
manifest whose `path` is an absolute path and whose `allowed_origins` contains
one exact extension origin. Wildcards are rejected by Chrome and by
`cake-chrome-host doctor`.

`cake-chrome-host install` writes one manifest for one browser and the current
host binary. The Homebrew formula installs the host and the `extension/`
directory; signed packaging is still a later slice.

## 1. Build and load the extension

This is the developer path. End users install the keyed package from the Chrome
Web Store and receive extension updates there; they do not load unpacked.

```sh
just build
```

Open `chrome://extensions`, enable Developer mode, choose **Load unpacked**, and
select `dist/extension`. The manifest `key` pins the Chrome Web Store ID, so the
unpacked card shows the same ID as the store item.

## 2. Install the host manifest

Build the host into `~/bin`, then install the manifest from that binary so the
manifest does not pin a build in `dist`:

```sh
just install
"$HOME/bin/cake-chrome-host" install --browser chrome
```

`install` defaults to the key-pinned Chrome Web Store ID
(`gaddbngefogempjehahjimdphmedijnb`); use `--extension-id ID` only for a
differently keyed build. The manifest records the absolute launch path, but it
keeps the path it was invoked through instead of resolving a stable Homebrew
symlink into a versioned Cellar directory.

`--browser` defaults to `chrome`. Supported names are `chrome`, `chromium`,
`edge`, and `brave`, plus `chrome-beta`, `chrome-dev`, and `chrome-canary` on
macOS. The command writes `com.travisennis.cake_chrome.json` with mode `0644`,
the absolute host path, and exactly one `chrome-extension://<id>/` origin. A
repeated install with the same values leaves the file unchanged; a changed
host path or extension ID replaces it atomically.

Remove only Cake Chrome's manifest with:

```sh
"$HOME/bin/cake-chrome-host" uninstall --browser chrome
```

Uninstall is also idempotent: it reports that nothing was installed when the
file is already gone and never removes another host's manifest.

`cake-chrome-host doctor` checks the paths for Chrome, Chrome Beta/Dev/Canary,
Chromium, Edge, and Brave on macOS, and for Chrome, Chromium, Edge, and Brave on
Linux. It derives the extension ID from the manifest `key` when present, or from
the unpacked extension path otherwise, and fails when an installed manifest has
a different origin, more than one origin, a non-extension origin, or a host path
that is not the current host binary. Use
`--extension-id ID` when the ID cannot be derived, for example for a packaged
or profile-local extension. It also reports the page-mode model and whether its
credential environment variable is present, without printing the value. The
credential is read from the environment doctor runs in, so compare it with the
environment Chrome inherits when Chrome is launched from Finder.

For an isolated Chrome for Testing or other disposable profile, Chrome reads
manifests from `<user-data-dir>/NativeMessagingHosts/` instead. The install
command targets a browser's normal profile directory, so use `just dev-chrome`
for desktop Chrome development, the template for a custom path, or the smoke
script for Chrome for Testing. `just smoke` does this automatically;
`just smoke-installed` runs `just install` first and repeats the checks against
`~/bin/cake-chrome-host`.
The template remains useful for a custom path:

```sh
HOST_PATH="$PWD/dist/cake-chrome-host"
EXTENSION_ID="gaddbngefogempjehahjimdphmedijnb"
DIR="$PROFILE/NativeMessagingHosts"
mkdir -p "$DIR"
sed \
  -e "s|__HOST_PATH__|$HOST_PATH|g" \
  -e "s|__EXTENSION_ID__|$EXTENSION_ID|g" \
  packaging/com.travisennis.cake_chrome.json.template > "$DIR/com.travisennis.cake_chrome.json"
```

## 3. Migrate the retired approval bridge

Project mode now uses Cake's configured trust, sandbox, hooks, configured gates,
and tools; Chrome adds no per-tool approval. The old `approval install`,
`approval status`, and `approval uninstall` commands are gone.

An older install may still have the tagged Cake Chrome `PreToolUse` entry in
`<config>/cake/hooks.json`. Run the current install once:

```sh
"$HOME/bin/cake-chrome-host" install --browser chrome
```

It removes only the recognizable Cake Chrome entry with an `approval-hook`
command, preserves unrelated hooks and user edits, and never creates a hooks
file on a clean install. `uninstall` performs the same cleanup and remains
idempotent. The panel shows the selected workspace's full path and tool
authority before sending; an old host without the `project-tools` capability
keeps page mode usable and disables project sends.

## 4. Verify

```sh
just install-qa
just doctor
```

`just install-qa` builds and checks the manifest flow with a temporary `HOME`:
first install, no hooks file on a clean install, idempotent repeat,
stable-symlink installation, repair of a legacy Cellar manifest, removal of a
legacy approval hook while preserving unrelated hooks, stale-daemon detection
and automatic replacement, browser selection, origin mismatch, stale host path,
scoped uninstall, and repeated uninstall. It starts no browser and spends no
model quota. `just doctor` uses `~/bin/cake-chrome-host` as the expected
host when that binary exists, so run `just install` first after changing the
host.

The host starts on the first `connectNative` call and stays detached. The
extension has no provider keys and makes no model calls; it only talks to the
native host.

`CAKE_BIN` overrides Cake resolution when Chrome's GUI environment cannot find
`cake`. The host also checks `~/bin/cake`, Homebrew paths, and `PATH` before
failing. Provider environment variables named by `settings.toml` can be stored
in the host's private environment file, which is the reliable path when Chrome
is launched from Finder:

```sh
printf '%s' "$OPENCODE_ZEN_API_TOKEN" | \
  "$HOME/bin/cake-chrome-host" env set OPENCODE_ZEN_API_TOKEN
"$HOME/bin/cake-chrome-host" env list
```

The file is `<state>/env`, written `0600`, read before every turn, and never
exposed to the extension. A file value overrides the same inherited name. After
a host upgrade, the next connection detects the old daemon build and replaces
it automatically; `"$HOME/bin/cake-chrome-host" daemon stop` only stops it
manually. Doctor reports an unsafe or malformed file as a failure and a
shell-only credential as a warning.
