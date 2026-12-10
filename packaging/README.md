# Packaging P0

The host is a normal executable. Chrome finds it through a native-messaging
manifest whose `path` is an absolute path and whose `allowed_origins` contains
one exact extension origin. Wildcards are rejected by Chrome and by
`cake-chrome-host doctor`.

The P0 flow is manual. A later slice owns a Homebrew formula and an installer
that writes and removes these manifests.

## 1. Build and load the extension

```sh
just build
```

Open `chrome://extensions`, enable Developer mode, choose **Load unpacked**, and
select `dist/extension`. Copy the extension ID shown on the card.

## 2. Install the host manifest

Use the built host path and the copied extension ID.

macOS Chrome:

```sh
HOST_PATH="$PWD/dist/cake-chrome-host"
EXTENSION_ID="paste-the-extension-id"
DIR="$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
mkdir -p "$DIR"
sed \
  -e "s|__HOST_PATH__|$HOST_PATH|g" \
  -e "s|__EXTENSION_ID__|$EXTENSION_ID|g" \
  packaging/com.travisennis.cake_chrome.json.template > "$DIR/com.travisennis.cake_chrome.json"
```

Other Chromium browsers use the same file in their own
`NativeMessagingHosts` directory. `cake-chrome-host doctor` lists the paths it
checks for Chrome, Chrome Beta/Dev/Canary, Chromium, Edge, and Brave on macOS,
and for Chrome, Chromium, Edge, and Brave on Linux.

For an isolated Chrome for Testing or other disposable profile, Chrome also
reads manifests from `<user-data-dir>/NativeMessagingHosts/`. Use the same file
there when developing the extension without touching the desktop browser
profile. `just smoke` does this automatically for its throwaway profile.

## 3. Install the approval bridge

Project-mode tool calls use a user-level Cake `PreToolUse` hook:

```sh
cake-chrome-host approval install
cake-chrome-host approval status
```

The hook points at the absolute host path used for the install. Project prompts
are rejected with `approval_unavailable` until this entry is installed and
matches the running host. If you rebuild or move the host, run `approval
install` again so the command matches; `doctor` warns when it is stale.

## 4. Verify

```sh
just doctor
```

The host starts on the first `connectNative` call and stays detached. The
extension has no provider keys and makes no model calls; it only talks to the
native host.

`CAKE_BIN` overrides Cake resolution when Chrome's GUI environment cannot find
`cake`. The host also checks `~/bin/cake`, Homebrew paths, and `PATH` before
failing. Provider environment variables named by `settings.toml` must also be
visible to the GUI-launched Chrome; it does not inherit shell exports.
