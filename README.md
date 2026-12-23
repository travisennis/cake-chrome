# cake-chrome

Ask Cake about the page in front of you from a Chrome side panel.

`cake-chrome` is a Chrome Manifest V3 extension plus a detached local host. The
extension is a reattachable view. The host owns Cake children, buffers sequenced
events, and survives a Chrome service-worker restart or a daemon restart.

> **Status: P0 plus the first P1 slices.** Page text, selection, streaming
> Markdown-rendered answers, stop, reconnect, durable replay across a daemon
> restart, a host-managed workspace allowlist, explicit project mode with visible
> workspace/tool authority, session listing and replay hydration,
> native-messaging manifest install, doctor model/credential checks, and offline
> install QA work.
> Screenshot input and signed packaging are not implemented yet. The host
> installs from the `travisennis/tap` Homebrew formula; the extension installs
> from the Chrome Web Store, and load-unpacked remains the development path.

## How it works

```text
Chrome side panel
      │  chrome.runtime.connectNative
      ▼
cake-chrome-host native   (short-lived shim)
      │  0600 Unix socket, NDJSON
      ▼
cake-chrome-host daemon   (detached, owns Cake)
      │  exec
      ▼
cake --output-format stream-json --no-tools --no-skills --no-project-config -
```

The extension sends an explicit page attachment or an explicitly selected set of
tabs and a prompt. The host starts one Cake invocation in a dedicated page
workspace, translates Cake's stream-json records into protocol-v1 events, and
streams them back. A follow-up in the same live view carries the session id
from the completed turn; the host rechecks it against the resolved workspace
and continues that Cake session with `--resume`. **New session**, a workspace
switch, or a page/project mode change clears the id and starts fresh. Stop sends
SIGINT to the Cake process group. The daemon keeps a bounded event history in
`<state>/history.jsonl` (`0600`), so a reconnecting panel can replay what it
missed, including after a daemon restart. The history also retains each accepted
turn's typed question in `turn.accepted.prompt` (never raw page attachments), so
reopening the panel rebuilds questions and answers in order without duplicating
the immediate local send.

The extension has no provider keys and makes no model calls. It cannot choose
an arbitrary directory, model, profile, or sandbox. Page mode runs in the
host-managed page workspace with no tools; project mode can select only a
directory from the host's allowlist. Each Chrome window has its own
conversation, workspace selection, view cursor, and history; the daemon runs
one turn or replay at a time and shows other windows **Cake is running in
another window.** until it finishes.

The **History** drawer lists recent sessions for the selected workspace using
`cake sessions list --json`; open it from the panel menu. **View** runs the
read-only `cake --output-format stream-json replay <uuid>` and renders the stored
user and assistant messages and tool calls. It never resumes the session or
calls a model; the read-only history banner offers the
`cd ... && cake --resume <uuid>` command for continuing in a terminal. Page-only
sessions live in the host's private page workspace. **New session** in the panel
header clears the current view without changing the workspace or the attached
pages. Changing the workspace or page/project mode clears the attachment set
with a notice; the committed set is mirrored only in memory-only session
storage, never local storage or host history. The transcript follows streaming
output only while you are near the
bottom; scroll up to read and it stays put, with **Jump to latest** to return.
A live timer beside the status shows how long the current turn has been
running, including silent reasoning. If no assistant text arrives within a few
seconds of Cake starting, the status reads **Reasoning…** until text or a tool
call arrives; the completed-turn footer keeps the final duration. The header's
authority strip shows the mode, the tool consequence, and the selected
workspace's full path before sending. Assistant code blocks and resume commands
have copy buttons.

**Attach pages…** is the explicit multi-page path. It requests optional HTTP(S)
host access and `tabGroups` from the click, lists open tabs grouped by window
and tab group, and reads only the selected tabs after **Read N pages**. The
picker disables restricted and discarded tabs with a reason, collapses exact
duplicate URLs, filters by title or URL, and caps a set at 10 pages. The
editable preview shows every page, its content mode, and the combined budget.
Include or exclude pages, edit URL/title/text/selection, reorder, refresh from
the source tab, or trim the set to fit before **Use pages**; over-budget sets
cannot be sent. A multi-page chip reopens the editor, adds pages, or removes the
set. **Attach page** remains the fast activeTab path, and a one-page capture
keeps sending the single `page` field.

Page mode is unchanged: **Attach page** and **Attach pages…** still read and
send page text and selections, with the same editor, content modes, and
budgets. In project mode, page attachments are URL-and-title links only. The
extension does not read or send page content: **Attach page** and
**Attach pages…** capture only the tab URL and title, the preview omits content
controls and budgets, and the host tells Cake that content was not attached so
it can fetch the page with its tools when needed. Project link attachments need
the host's `project-links` capability; a panel connected to an older host asks
you to update it instead, while page mode remains usable.

Host errors are reduced to a short message with **Open Settings**, **Retry**,
**Stop**, or a copyable operator command when one applies. The daemon text stays
under **Technical detail**. If the host is missing or offline, the panel shows
install/doctor steps with **Open Settings**, a copyable setup command, and
**Retry** instead of a long raw error; Settings shows the same offline callout.
A disabled **Ask Cake** button explains whether it is waiting for a connection,
a running turn, a replay, history mode, or a question. Posting to the native
port is not acceptance: the optimistic user bubble shows **Sending…** and the
composer stays intact until a matching `turn.accepted`. Only an unchanged draft
clears on acceptance; a newer draft typed while waiting is preserved. Failed,
rejected, or unconfirmed bubbles stay visible with **Retry**, **Edit**, and
**Dismiss**; **Retry** reuses the same bubble with a new request id, while
**Edit** restores the prompt and in-memory attachment snapshot only when the
composer is empty or unchanged. A disconnected question becomes unconfirmed and
is never resent automatically; replay either promotes it from `turn.accepted` or
marks it failed for explicit retry. A history reset that drops the evidence
keeps it unconfirmed until dismissal or **New session**.

Assistant answers are rendered as Markdown by a local, dependency-free
renderer. It escapes all text, never interprets raw HTML, does not load remote
images, and only makes `http`, `https`, and `mailto` links clickable.

## Project mode

Add a project once, then choose it in the side panel's **Workspace** selector.
The read-only **Workspaces** settings section shows the allowlist and the
panel's current selection:

```sh
cake-chrome-host workspace add ~/Projects/example --name example
cake-chrome-host workspace list
cake-chrome-host workspace remove ~/Projects/example
```

The allowlist is `workspaces.json` in the host state directory, written `0600`.
The host canonicalizes each path, checks it on every prompt, and rejects paths
outside the list. The extension cannot add or remove entries.

Project mode runs Cake in the selected directory with only
`--output-format stream-json --fail-on-error -`. It does not pass
`--no-tools`, `--no-skills`, `--no-project-config`, `--trust-project`, or
`--sandbox`: Cake's normal project trust decision, configured sandbox, hooks,
configured gates, and tools apply. Select **Page only** to return to the
page-first default.

Before sending, the authority strip under the workspace selector shows
**Project**, **Tools on · Cake policy**, the workspace name, and the full
canonical path. It explains that Cake can edit files and run commands under the
user's Cake policy and that Chrome does not prompt for each tool. The path is
visible text that wraps, so similar names and narrow panels remain
distinguishable without hover or color. Page-only shows **No tools · no project
config**. Attached pages in project mode send only their URL and title; Cake can
fetch page content with its tools.

Older installs may still have the retired tagged `PreToolUse` approval hook in
Cake's global `hooks.json`. Run `cake-chrome-host install` once after upgrading;
it removes only the recognizable Cake Chrome entry, preserves every unrelated
hook and user edit, and is safe to repeat. New hosts never install or read that
hook. A panel connected to an older host that lacks the `project-tools`
capability disables project sends and tells you to update the host; page mode
continues to work. Project page links similarly require the host's
`project-links` capability; without it, project attaches explain how to update
the host and page mode still works.

## History

The **History** drawer follows the header's **Workspace** selection and requests
sessions only when it opens. The host lists at most 100 sessions whose recorded
working directory is that workspace, with each first prompt bounded to 500
characters. Selecting one and clicking **View** hydrates it through Cake's
read-only replay. History mode hides the composer and page controls: the panel
does not resume the history session, and you must start a new session before
asking again. The command shown in the history banner resumes the selected
session in a terminal.

```sh
# The panel runs this read-only hydrate; no model call is made.
cake --output-format stream-json replay <uuid>
```

Only ids returned for the current workspace are accepted. Page-only sessions
are listed from the host's private page workspace, not from a project
allowlist entry.

## Install from Homebrew

```sh
brew install travisennis/tap/cake-chrome-host
```

The formula installs the host binary. Install the extension from the Chrome
Web Store, then register the native host for Chrome once. Homebrew does not
write the per-user manifest in `post_install` because its sandbox has no access
to that directory:

1. Add [Cake for Chrome](https://chromewebstore.google.com/detail/gaddbngefogempjehahjimdphmedijnb)
   to Chrome. The store package updates through Chrome; **Load unpacked** is a
   development path only.
2. Register the host and restart Chrome so it reads the manifest:

```sh
cake-chrome-host install --browser chrome
```

3. Click the Cake toolbar icon on a page and choose **Attach page** in the
   composer.

To upgrade:

```sh
brew upgrade travisennis/tap/cake-chrome-host
```

The manifest records the stable `cake-chrome-host` path, so a Homebrew upgrade
can replace the Cellar version underneath it. The next Chrome connection stops
a daemon started by the previous build and starts the new one. If an older
install still names a Cellar path, run `cake-chrome-host install` once: it
repairs the manifest, removes the retired approval hook, and stops a stale
daemon.

For a browser other than Chrome, or on Linux, use its browser name:

```sh
cake-chrome-host install --browser brave
```

The install defaults to the key-pinned Chrome Web Store ID. Use
`--extension-id ID` only for a differently keyed build.

For project mode, add a workspace:

```sh
cake-chrome-host workspace add ~/Projects/example --name example
```

Provider variables for a Finder-launched Chrome go in the private host
environment file; see [GUI environment](#gui-environment).

```sh
printf '%s' "$OPENCODE_ZEN_API_TOKEN" | \
  cake-chrome-host env set OPENCODE_ZEN_API_TOKEN
```

The direct release archives contain the same `extension/` directory and the
`cake-chrome-host` binary.

## Build and check

```sh
just hooks
just build
just ci
just integration
just install-qa
just dev-chrome
just dev-chrome-test
just doctor
just smoke
just smoke-installed

cake-chrome-host install [--extension-id ID] [--browser chrome]
cake-chrome-host uninstall [--browser chrome]
cake-chrome-host daemon stop
cake-chrome-host doctor [--json] [--extension-id ID]
cake-chrome-host env set NAME
cake-chrome-host env list [--json]
cake-chrome-host env unset NAME
cake-chrome-host env path
```

`cake-chrome-host install` writes the native-messaging manifest for one browser
and the host binary that runs it; repeating the same install leaves the file
unchanged. It keeps the launch path it was invoked through instead of resolving
a Homebrew symlink into the Cellar. The same command removes the retired Cake
Chrome approval hook entry and stops a daemon left by an older build.
`uninstall` removes Cake Chrome's manifest and that legacy hook entry.
`--browser`
defaults to `chrome`; use `chromium`, `edge`, or `brave`, or a Chrome channel
name on macOS. Run the command from the installed host path so the manifest
does not pin a build in `dist`.

`cake-chrome-host doctor` derives the extension ID from the manifest `key` when
present, or from the unpacked extension path otherwise (or accepts
`--extension-id`), then fails when an installed manifest names a different
origin, more than one origin, a non-extension origin, or a host path that is not
the current binary. It also reports a daemon left by another build and names
`cake-chrome-host install` as the repair. `just doctor` checks
`~/bin/cake-chrome-host` when it exists. Doctor also runs
`cake debug config --json` with page-mode flags
and reports the selected model and whether its credential is present in the
process environment or the private host environment file. It fails on an
unsafe private env file and warns when a credential exists only in the shell,
because a Finder-launched Chrome will not inherit it. It never prints a value.

`just build` writes `dist/cake-chrome-host` and copies the extension to
`dist/extension`. `just ci` runs formatting, vet, Go tests, extension checks,
build, a version check, and the offline install QA. CI tests use a fake Cake
binary and never call a model. Extension tests also cover the pure view-state
helpers for new sessions, workspace switches, history entry, reset, send gating,
near-bottom scrolling, and error guidance. `just install-qa` alone exercises
install, repeat install, stable-symlink installation, repair of a legacy Cellar
manifest, removal of a legacy approval hook while preserving unrelated hooks,
stale-daemon detection and replacement, origin mismatch, stale host path,
scoped uninstall, and repeated uninstall under a temporary `HOME`; it starts no
browser and makes no model calls.

`just integration` is the deterministic Chrome for Testing suite: it drives the
side panel against a fake Cake that records argv, environment, and stdin and
emits fixture streams, so it makes no model calls and needs no provider keys. It
covers reconnect, daemon restart, page/project isolation, fresh sessions,
history restore, terminal handoff, rejected drafts, redaction, Unicode, multiple
windows, and the tab picker matrix. It uses `.integration/` for throwaway
profiles and state, runs as a separate CI job under Xvfb, and is not part of
`just ci`.

`just smoke` is a separate developer check that drives a real Chrome for
Testing side panel through Settings workspace/environment checks, narrow dark
and reduced-motion layout, actionable workspace errors, copy actions, the
page-attachment preview, a page question, reader-position scrolling and **Jump
to latest**, a Stop, history, and a project-mode authority strip. It downloads
Chrome for Testing into `.smoke/browsers` and uses a throwaway profile and
profile-local native manifest. On macOS it launches Chrome through a signed
LaunchServices helper app, so it can run inside Cake's sandbox; it writes the
shell's configured `api_key_env` values into the smoke host's private
environment file. On other platforms run it from a normal terminal. It still
needs the provider environment Cake needs and is intentionally not part of
`just ci`.

`just smoke-installed` builds and installs the host into `~/bin`, then repeats
the same layout, error, copy, attachment, page-question, scrolling, Stop,
history, and project-policy checks against that installed host.
It still uses a throwaway Chrome profile and temporary state/config directories,
links the real Cake settings for the page-mode model, and verifies that the
native manifest and daemon point at the installed binary. Only the page turn
calls a model. The full desktop-browser matrix, including lifecycle recovery
and recorded macOS runs, is in [docs/manual-qa.md](docs/manual-qa.md).

## Try it

For the repeatable version of the options, layout, error, copy, attachment,
page-question, scrolling, Stop, history, and project-policy check, run:

```sh
just smoke
```

It builds the extension and host, uses a disposable Chrome for Testing profile,
serves a fixture page, opens Settings to check the workspace list and page-mode
environment, checks a 320-pixel dark/reduced-motion layout, rejects an
unallowlisted workspace and verifies the actionable error, and copies a
workspace path and setup commands. It previews and attaches the page, asks a
real question, starts a second turn, checks that scrolling up stops forced
autoscroll and that **Jump to latest** returns, and clicks **Stop**. It then
selects a fake project workspace and verifies the visible authority strip and
full path, a policy-based project turn with no approval tray, a copyable code
block, and completion. Success requires the environment checks to pass without
exposing a credential name or value, the attachment dialog and chip, the phrase
`walnut-orbit-42`, a copyable session footer, `Stopped.`, a read-only history
view, workspace and authority persistence across a panel reload, and no active
Cake child under the smoke daemon. See
[docs/extension-development.md](docs/extension-development.md) for prerequisites
and the manual debugging workflow.

### Desktop Chrome development profile

`just dev-chrome` builds the host and extension, writes
`.dev-chrome/profile/NativeMessagingHosts/com.travisennis.cake_chrome.json`
pointing at `dist/cake-chrome-host`, and launches desktop Chrome with
`CAKE_CHROME_STATE_DIR=.dev-chrome/state`. The profile and state directory are
gitignored and independent of your normal Chrome profile.

On the first run, open `chrome://extensions`, enable Developer mode, choose
**Load unpacked**, and select `dist/extension`. Branded Chrome ignores
`--load-extension`, so that one click cannot be automated. Later runs reuse the
profile; reload the extension after extension changes. Re-running the recipe
while the profile is open does not start a second browser. Set
`CAKE_CHROME_DEV_BROWSER=/path/to/chrome` to use Chromium or another channel.

Stop the development daemon with:

```sh
CAKE_CHROME_STATE_DIR="$PWD/.dev-chrome/state" ./dist/cake-chrome-host daemon stop
```

Remove `.dev-chrome/` to reset the profile and state.

For the installed desktop-Chrome flow:

1. Install the extension from the Chrome Web Store.
2. Run `cake-chrome-host install --browser chrome`. It defaults to the
   key-pinned Chrome Web Store ID; use `--extension-id ID` only for a
   differently keyed build. Use the installed host (`~/bin/cake-chrome-host`
   after `just install`) so the manifest does not point into `dist`.
   `cake-chrome-host uninstall` removes that manifest and the retired hook entry. See
   [packaging/README.md](packaging/README.md).
3. Store any provider variable named by `settings.toml` in the host's private
   environment file:
   ```sh
   printf '%s' "$OPENCODE_ZEN_API_TOKEN" | \
     "$HOME/bin/cake-chrome-host" env set OPENCODE_ZEN_API_TOKEN
   ```
   This is the reliable path for a Finder-launched Chrome. The file is
   `<state>/env`, written `0600`; the daemon reads it before every turn, and a
   value in it overrides the same name inherited from Chrome. See
   [GUI environment](#gui-environment).
4. Click the Cake toolbar icon on a page. The action click grants one-tab
   access and opens the side panel; choose **Attach page** in the composer,
   review or edit the URL, title, text, and selection, and choose **Use page**.
   To compare several tabs, choose **Attach pages…**, grant the optional access,
   select up to 10 tabs, and edit, reorder, or trim the capture before
   **Use pages**.
5. Ask a question. Use **Stop** to interrupt; close and reopen the panel to test
   reconnect. **Menu → History** lists saved sessions for the selected
   workspace; **View** hydrates one through read-only `cake replay` and shows
   the command to continue it in the terminal. **New session** clears the view
   and keeps the workspace and attached page. Changing the workspace or
   page/project mode clears the attached set with a notice.
6. For project mode, add a workspace with the host CLI. Open **Menu →
   Workspaces**, refresh, then choose the project in the panel's **Workspace**
   selector. The authority strip shows the full path and **Tools on · Cake
   policy** before sending. Project mode uses Cake's normal trust, sandbox,
   hooks, configured gates, and tools; page mode remains the default.

The native host starts on the first extension connection. `CAKE_BIN` overrides
Cake discovery for a GUI-launched Chrome. After a host upgrade, the next panel
connection detects the old daemon and replaces it automatically; run
`cake-chrome-host daemon stop` only to stop it manually.

### GUI environment

Chrome launched from Finder inherits the launchd environment, not your shell.
Provider variables named by Cake's `settings.toml` therefore need a path that
does not depend on the shell that launched Chrome. The host-owned private
environment file is that path:

```sh
printf '%s' "$OPENCODE_ZEN_API_TOKEN" | \
  cake-chrome-host env set OPENCODE_ZEN_API_TOKEN
cake-chrome-host env list
cake-chrome-host env path
cake-chrome-host env unset OPENCODE_ZEN_API_TOKEN
```

The value is read from stdin so it does not enter shell history or the process
argument list. `env list` prints names only. The file lives under the host state
directory as `env`, is written `0600`, and is read before every turn; the daemon
does not need a restart after an update. A value in the file overrides the same
name inherited from Chrome. The extension never receives the file, its names,
or its values.

The **Environment** section in Settings checks the same GUI path on demand. It
runs `cake --version` and `cake debug config --json` with the selected page or
project mode, never a model, and reports the host, Cake, private env-file, model,
and credential source. A shell-only or missing credential
is a warning with the `cake-chrome-host doctor` remediation; credential names and
values never enter the extension. The panel does not run diagnostics on startup;
open **Menu → Environment** and choose **Check environment** after `env set` or a
workspace change.

Launching Chrome from a shell that exports the variable, or installing it in
launchd, still works. Doctor reports both sources: a credential present only in
the process environment is a warning because Finder-launched Chrome cannot see
it.

## Layout

| Path | Purpose |
| --- | --- |
| `extension/` | MV3 background worker, side panel, shared native client and view-state helpers, and read-only options page. No build step. |
| `host/cmd/cake-chrome-host/` | Host binary entry point. |
| `host/internal/native/` | Native framing, chunking, daemon autostart. |
| `host/internal/config/` | State paths, Cake discovery, workspace allowlist, private environment file, and legacy approval-hook removal. |
| `host/internal/daemon/` | Unix socket server, durable event history, turn ownership. |
| `host/internal/cake/` | Cake process lifecycle, session listing, replay hydration, and stream-json translation. |
| `host/internal/protocol/` | Protocol v1 Go types and tests. |
| `protocol/v1/` | Schema, fixtures, and the wire contract. |
| `docs/design.md` | Process model, security boundaries, and phase plan. |
| `docs/extension-development.md` | Repeatable Chrome for Testing, deterministic integration, and side-panel smoke workflow. |
| `docs/manual-qa.md` | Desktop Chrome QA matrix, expected results, and recorded runs. |
| `scripts/chrome-harness.mjs` | Shared Chrome for Testing, CDP, LaunchServices, fixture-server, and process helpers used by smoke and integration. |
| `scripts/integration-chrome.mjs` | Deterministic `just integration` browser suite with fake Cake; no model calls. |
| `scripts/integration/fake-cake.mjs` | Recording fake Cake for the deterministic browser suite. |
| `scripts/smoke-chrome.mjs` | Automated `just smoke` and `just smoke-installed` driver for options, layout, error mappings, copy actions, attachment, page question, scrolling, Stop, history, and project-policy checks. |
| `packaging/` | Native-messaging manifest installer documentation and template. |

## Security

- The socket is owner-only (`0600`) under an owner-only state directory.
- The event history is owner-only (`0600`) in the owner-only state directory
  and is bounded by event count and bytes. It records the typed question in
  `turn.accepted.prompt` but never page attachments, URLs, titles, page text,
  selections, or attachment labels.
- Session listing is scoped to the selected host-resolved workspace. Hydration
  rechecks that scope with `cake sessions list --json`, runs only read-only
  `cake replay`, discards the stored system prompt and prompt context, and never
  resumes the history session. A live follow-up id is rechecked against the
  same scope before the host continues it through the persistent serve owner
  or passes `--resume` to the one-shot fallback; an unknown or cross-workspace
  id is rejected before `turn.accepted`.
- The workspace allowlist is owner-only (`0600`), canonicalized, and validated
  on every prompt. The extension cannot change it.
- The private environment file is owner-only (`0600`) in the owner-only state
  directory. It is host-managed and read into the Cake child environment; the
  extension never receives its values.
- The native manifest names one absolute host path and exact extension origins;
  wildcards are rejected.
- Page text is explicit, previewable, and wrapped as untrusted reference data in
  the prompt. Page mode uses no tools and ignores project configuration.
- Project mode is explicit and allowlisted; Cake's trust decision, configured
  sandbox, hooks, configured gates, and normal tools apply. Chrome shows the
  workspace and tool authority before sending and does not add a per-tool
  prompt. The host strips retired `CAKE_CHROME_APPROVAL_*` variables.
- The retired global approval hook was tagged and owner-only. Install and
  uninstall remove only the recognizable Cake Chrome entry, preserving
  unrelated hooks and user edits; a clean install creates no hooks file.
- No automatic tab reads, no remote scripts, no provider credentials in the
  extension.
- The host is Unix-only.

Read [docs/design.md](docs/design.md) before changing the process model or the
protocol. Future work belongs in ahm; do not add a `TODO.md`.
