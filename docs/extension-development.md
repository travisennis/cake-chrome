# Extension development

## Automated smoke

`just smoke` automates the rest of this document: it builds `dist`, installs
Chrome for Testing under `.smoke/browsers` if needed, creates a throwaway
profile and profile-local native manifest, serves a fixture page, triggers the
toolbar action, opens the Settings workspace and environment checks, checks a
320-pixel dark/reduced-motion layout, rejects an unallowlisted workspace and
verifies the short error/action/detail mapping, and copies a workspace path and
setup commands. It previews and attaches the page, asks a real question, starts
a second turn, scrolls the transcript up to verify forced autoscroll stops and
**Jump to latest** returns, and clicks **Stop**. It then selects a fake project
workspace and checks that the authority strip shows the full path and **Tools on
· Cake policy**, that a project tool call streams without an approval tray, that
a generated code block copies, and that the project turn completes. It verifies
the fixture phrase, the attachment dialog and chip, the Settings workspaces and
page-mode environment response, the Markdown-rendered assistant body, a
copyable session footer, New session, `Stopped.`, a read-only history drawer,
workspace and authority persistence across a panel reload, and that the smoke
daemon has no active Cake child afterward. The Markdown
renderer's escaping and URL rules have dependency-free unit tests in
`scripts/markdown.test.mjs`, the shared native client's hello, chunk
reassembly, disconnect, and post-disconnect behavior is covered in
`scripts/native-client.test.mjs`, and the pure view-state transitions, send
gate, near-bottom check, and error guidance are covered in
`scripts/view-state.test.mjs`; all run in `just ci`.

`just smoke-installed` runs `just install` first and repeats the same checks
against `~/bin/cake-chrome-host`. It uses the same disposable profile and
temporary state/config directories, and additionally verifies that the native
manifest and daemon point at the installed host. Only the page turn calls a
model; the project turn uses the fake project Cake. The temporary config links
the real `cake/settings.toml` so page mode sees the user's model and provider
choices while the hook file stays isolated.

On macOS, run it from inside or outside Cake's sandbox with the provider
environment exported: the script uses a signed LaunchServices helper app to
launch Chrome and to stop the smoke daemon. The helper copies the shell's
`api_key_env` values into the smoke host's private environment file, so they do
not appear in a process argument list. Set `CAKE_CHROME_SMOKE_DIRECT=1` to force
a direct Chrome spawn (requires a normal terminal); `CAKE_CHROME_SMOKE_ENV` adds
comma-separated variable names to copy when a model does not declare
`api_key_env`. On other platforms run it from a normal terminal. It is not part
of `just ci`. On failure it leaves `.smoke/state` for debugging; `.smoke/smoke.log`
and `.smoke/chrome.log` hold the run output. `CHROME_FOR_TESTING` selects an
existing browser, `CAKE_BIN` selects Cake, and `CAKE_CHROME_SMOKE_PHRASE`
overrides the fixture phrase. `CAKE_CHROME_SMOKE_HOST_BIN` overrides the host
binary; `just smoke-installed` sets `CAKE_CHROME_SMOKE_INSTALLED=1`, which
selects `~/bin/cake-chrome-host`. The full manual matrix, including lifecycle
recovery, workspace/tool authority, hook migration, and install boundaries, is
in [manual-qa.md](manual-qa.md).

## Automated integration

`just integration` builds the host and runs the deterministic Chrome for Testing
suite in `scripts/integration-chrome.mjs`. It installs Chrome for Testing under
`.integration/browsers` if needed, uses throwaway profiles, state, config, and
project directories under `.integration/run-<pid>/`, and never calls a model or
reads a provider key. Instead of the real `cake`, it invokes
`scripts/integration/fake-cake.mjs` through a wrapper that records every
invocation (argv, cwd, stdin, and environment) in `cake-records.jsonl` and emits
fixture stream-json records.

The fake Cake implements `serve --stdio` for the persistent per-conversation
owner and still supports one-shot invocations. It emits a compatible `ready`
frame, accepts prompts and interrupt/shutdown frames, keeps the session and
project workspace across follow-ups, and records a synthetic one-shot turn
record for each serve prompt so the argument, stdin, environment, and session
assertions stay the same. It also understands prompt markers used by the
fixtures: `[unicode]` for a Unicode/Markdown answer, `[slow]` or `[slow:N]`
for a streaming turn that can be stopped with SIGINT, `[missing-credential]`
for a start failure with raw stderr, `[failed]` for an error completion, and
`[tool]` for a project-mode tool call (project turns also emit a tool call
without the marker). The fixture HTTP
server serves page text and selection sentinels with Unicode, large pages for
the attachment budget, grouped tabs, a discarded tab, and a second-window page.
The suite covers page attachment and terminal handoff, fresh sessions and
resume, page/project isolation across workspace and mode changes, rejected
drafts (Edit and Retry), sanitized error surfaces, history restore and read-only
replay, reconnect during a slow turn, daemon restart with sequence
continuation, multiple windows and remote-busy scoping, a final redaction sweep
of history, logs, storage, and fake Cake records, and the tab picker
(optional-permission deny/allow, window/all-windows scope, groups, restricted
and discarded rows, duplicate collapse, search, the 150,000-byte budget and
**Trim to fit**, and project-mode link capture). The picker runs against a
copied test manifest that promotes the optional permissions while keeping the
manifest key and extension ID unchanged.

It writes `.integration/integration.log` and
`.integration/integration-result.json` and removes the run directory on
success; a failed run stays under `.integration/run-<pid>/` for inspection.
`CHROME_FOR_TESTING` selects an existing browser,
`CAKE_CHROME_INTEGRATION_NO_DOWNLOAD=1` forbids a download,
`CAKE_CHROME_INTEGRATION_DIR` changes the base directory, and
`CAKE_CHROME_INTEGRATION_DIRECT=1` forces a direct Chrome spawn on macOS. On
macOS it uses the same LaunchServices helper as `just smoke`, so it can run
inside Cake's sandbox. On Linux run it under `xvfb-run -a`; CI has a separate
`integration` job for that. Linux test launches pass `--no-sandbox` because
GitHub-hosted runners block unprivileged user namespaces; they use disposable
profiles and local fixtures only. It is not part of `just ci`, and `just smoke`
remains the real-model check.

### Troubleshooting: Chrome for Testing 159 navigation hang on macOS

On some macOS hosts (observed on macOS 27.2.1), Chrome for Testing
`159.0.8154.112` starts and accepts CDP commands but never completes a
navigation to the local fixture server: `Network.requestWillBeSent` fires,
the request never reaches the server, the page stays on `about:blank`, and
`activeTab` is never granted, so step 1 times out. This is a browser hang, not
a suite failure; the Linux 159 build works normally.

For local runs, point `CHROME_FOR_TESTING` at a known-good Chrome for Testing
binary instead of the cached 159 build under `.integration/browsers`, for
example the arm64 Chrome 160 build already downloaded by `just smoke`:

```sh
CHROME_FOR_TESTING="$PWD/.smoke/browsers/chrome/mac_arm-160.0.8195.19/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing" just integration
```

Adjust the architecture and version directory to match the installed browser.
If no other build is present, install a newer Chrome for Testing and point
`CHROME_FOR_TESTING` at its executable.

## Manual workflow

Run the checks in [manual-qa.md](manual-qa.md) for lifecycle, workspace/tool
authority, hook migration, and install-boundary QA. The rest of this document
covers the Chrome setup and side-panel debugging details.

For a desktop-Chrome development profile, run:

```sh
just dev-chrome
```

It builds `dist`, writes the profile-local native manifest under
`.dev-chrome/profile/NativeMessagingHosts/`, and launches Chrome with
`CAKE_CHROME_STATE_DIR=.dev-chrome/state`. On the first run, enable Developer
mode at `chrome://extensions`, choose **Load unpacked**, and select
`dist/extension`; branded Chrome ignores `--load-extension`, so this click
cannot be automated. Re-running the recipe reuses the profile and does not
start a second browser. Use `just dev-chrome-test` for the offline fake-browser
check.

The extension has no build step, but a real side-panel smoke test needs a
Chromium browser, an unpacked extension, and a native-messaging host. Keep that
work in a disposable profile; do not load development builds into the desktop
profile.

## Project mode

The smoke covers page mode. To exercise project mode, allowlist a disposable
project and select it in the side panel:

```sh
cake-chrome-host workspace add /path/to/project --name project
```

Open **Menu → Workspaces** and choose **Refresh** if the panel is already open;
the refresh also updates the panel selector. Project mode runs Cake in that
directory without the page-mode restrictions; Cake's normal trust decision,
configured sandbox, hooks, configured gates, tools, and project configuration
apply. The authority strip shows the display name and full canonical path,
**Tools on · Cake policy**, and that Chrome does not prompt per tool. There is
no approval tray; use Cake's own trust, hook, and sandbox policy to constrain
what project mode may do. Select **Page only** to return to the page-first
default.

If the panel is connected to an older host that lacks the `project-tools`
capability, it keeps page mode usable and shows **Project unavailable · update
host**. Update the host and run `cake-chrome-host install`; that command also
removes any retired tagged approval hook. Page mode is unchanged: attachments
still read and send page text and selections. Project-mode page attachments
carry only the URL and title and require the host's `project-links` capability;
an older host shows update guidance instead of reading page content.

## Chrome for Testing

Branded Google Chrome ignores `--load-extension` and
`--disable-extensions-except`. Use Chrome for Testing:

```sh
npx --yes @puppeteer/browsers install chrome@stable --path .smoke/browsers
```

The `.smoke/` directory is ignored. The binary path is printed by the installer;
set `CHROME_FOR_TESTING` to it in the commands below.

## Profile and native manifest

Use a throwaway profile and put the normal manifest in the profile-local
directory:

```text
<user-data-dir>/NativeMessagingHosts/com.travisennis.cake_chrome.json
```

Chrome reads that directory in addition to the desktop-profile location. The
`allowed_origins` entry must name the exact unpacked extension ID. Chrome picks
the ID from the extension path, so it is stable for a given checkout.

Launch with:

```sh
"$CHROME_FOR_TESTING" \
  --user-data-dir="$PWD/.smoke/profile" \
  --load-extension="$PWD/dist/extension" \
  --disable-extensions-except="$PWD/dist/extension" \
  --remote-debugging-port=9333 \
  --remote-debugging-address=127.0.0.1 \
  --remote-allow-origins='*' \
  --enable-unsafe-extension-debugging \
  --no-first-run --no-default-browser-check
```

`--enable-unsafe-extension-debugging` is required before Chrome exposes
extension service workers to the DevTools protocol.

## Driving the action and panel

Use the browser WebSocket from `http://127.0.0.1:9333/json/version`.

1. Find the test tab in `Target.getTargets` with
   `filter: [{type: "tab", exclude: false}]`. `Extensions.triggerAction` wants
   the tab target ID, not the page target ID. Activate that tab with
   `Target.activateTarget` before triggering; otherwise the action can run
   without the tab's active window context.
2. Call `Extensions.triggerAction` with the extension ID and that tab target ID.
   This is the toolbar action click. With `action.onClicked` opening the panel,
   Chrome grants `activeTab` for that tab.
3. Wait for a page target whose URL ends in `/panel.html`; that is the side
   panel. Evaluate its DOM to click **Attach page**, open the preview dialog,
   click **Use page**, fill the prompt, click **Ask Cake**, and click **Stop**.
   The menu is hit-tested at every item, and real pointer clicks produce the
   Workspaces and About Settings target URLs; History and Environment are
   covered separately.
4. To load a changed extension without restarting Chrome, call
   `Extensions.loadUnpacked` with the absolute `dist/extension` path. If Chrome
   disables the extension after files were replaced, restart from a fresh
   profile instead.

Do not use `openPanelOnActionClick`; Chrome skips the `activeTab` grant when an
action click only toggles the panel, so **Attach** cannot read the page. See the
project `AGENTS.md` rule.

## Environment

Run the browser outside Cake's own sandbox. On macOS, Chrome fails under the
agent sandbox at `bootstrap_check_in ... MachPortRendezvousServer`; the smoke
script handles this with a signed background LaunchServices helper app that
starts Chrome outside the sandbox. For a manual desktop run, launch Chrome from
a normal terminal or reuse that helper pattern.

Chrome inherits the launchd environment when it is started from Finder or
LaunchServices. Provider variables named in Cake's `settings.toml` may be
absent there. Store them in the host's private environment file before a manual
desktop run:

```sh
printf '%s' "$OPENCODE_ZEN_API_TOKEN" | \
  cake-chrome-host env set OPENCODE_ZEN_API_TOKEN
cake-chrome-host env list
```

The file is `<state>/env`, written `0600`, read before every turn, and the
extension never sees its values. A file value overrides the same name inherited
from Chrome. `CAKE_BIN` selects the Cake binary. After replacing the host
binary, the next native connection detects the old daemon build and replaces
it automatically; run `cake-chrome-host daemon stop` only to stop it manually.
