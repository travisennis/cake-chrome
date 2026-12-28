# Design

## Goal

`cake-chrome` is a Chrome side panel for Cake. The extension is a reattachable
view; a detached local host owns Cake children and buffers a sequenced event
stream. A service-worker restart, panel close, or browser restart must not
orphan a running turn.

P0 deliberately keeps the surface small: current-page text, an editable prompt,
a streamed answer, stop, and reconnect. The first P1 slices add a host-managed
workspace allowlist, explicit project mode with visible workspace and tool
authority, native-messaging manifest install, durable event replay, session-
picker hydration through `cake replay`, and panel-side GUI diagnostics.
Screenshots and signed packaging come later.

## Process model

```text
side panel ──connectNative──▶ native shim ──0600 Unix socket──▶ daemon
                                                                    │
                                                                    └── cake
```

- **Side panel** owns the UI, the last rendered sequence, and a per-window
  persisted view start. Each Chrome window has a random conversation id and its
  own workspace selection, view start, and attachment draft in
  `chrome.storage.session`. It reconnects with `last_seq` and
  `conversation_id`; a fresh panel asks for replay from the view start. It never
  runs Cake.
- **Native shim** is short-lived. Chrome starts it with the extension origin
  as its only argument. It ensures the daemon is running, relays native frames
  to the socket, and chunks host messages above Chrome's 1 MiB outbound limit.
- **Daemon** is detached (`setsid`) and listens on an owner-only Unix socket. It
  serializes one active turn or session replay globally, owns one bounded
  durable event history with a global sequence, and starts Cake. Each
  connection binds to the conversation id from `hello`; the daemon tags events
  and state with it, broadcasts and replays only matching events, and tells
  other conversations when Cake is busy in another window.
- **Cake** runs under one persistent `cake serve --session new|uuid --stdio`
  owner per conversation, started in the selected workspace. The owner keeps
  one MCP handshake, loaded project configuration, session lock, and one
  outstanding prompt, so follow-ups continue the same Cake session without
  paying startup again. The daemon reuses it only while the resolved
  workspace, mode, private environment, and requested session all match; a
  fresh session, **New session**, workspace switch, page/project mode change,
  changed private environment, idle timeout, or unusable owner retires it and
  the next prompt starts fresh or resumes by UUID. A page session is never
  promoted to project tools. If Cake lacks a compatible `serve` (checked
  against the required ready identity and `prompt_cancelled` feature), the
  daemon disables serve process-wide and falls back to one-shot
  `--output-format stream-json --fail-on-error` with the same flags,
  environment, and policy. In one-shot mode a live follow-up adds
  `--resume <uuid>` after the host rechecks the id against the resolved
  workspace. Page mode always adds `--no-tools --no-skills --no-project-config`
  so a page attachment cannot gain tool authority. Project mode omits those
  flags and uses Cake's normal project configuration, trust decision, sandbox,
  and tools. The host shows the active project and its tool authority before
  sending; Chrome does not add a per-tool approval step. It strips the retired
  `CAKE_CHROME_APPROVAL_*` variables from every Cake environment so an old hook
  entry stays inert. Cake compaction streams as lightweight progress and a
  short before/after result; summary text and strategy/cost diagnostics stay
  in Cake's records and the host log.

The daemon starts on the first native connection. `CAKE_CHROME_NO_AUTOSTART=1`
disables that for debugging. A lock file prevents two daemons; the socket is
created after the lock and removed on shutdown. At startup the daemon records
its PID, host version, protocol, launch path, resolved binary, and binary size
and modification time in `<state>/daemon.json` (`0600`). Before forwarding a
message, the shim compares that record with its own build. A missing or
different record means the socket belongs to an older daemon: the shim stops it
and starts the current binary. This keeps a Homebrew upgrade from leaving the
extension attached to stale code.

## Native-messaging manifest

Chrome finds the host through one manifest per browser profile. The manifest
name is `com.travisennis.cake_chrome`, its `path` is the absolute launch path
used for the install, and `allowed_origins` contains exactly one
`chrome-extension://<id>/` origin. The extension ID must be 32 characters in
`a-p`; wildcards and arbitrary origins are rejected before writing. The launch
path keeps a symlink instead of resolving it, so a Homebrew `bin` or `opt` link
continues to point at the current Cellar version after an upgrade.

```sh
cake-chrome-host install [--extension-id ID] [--browser chrome]
cake-chrome-host uninstall [--browser chrome]
```

`--browser` defaults to `chrome`; supported names come from the platform's
`NativeMessagingHosts` catalog (`chrome`, `chromium`, `edge`, `brave`, and the
Chrome channels on macOS). `--extension-id` defaults to the key-pinned Chrome
Web Store ID; use it only for a differently keyed build. Install writes mode
`0644` through a temporary file and rename. Repeating the same install leaves
the existing file untouched; changing the host binary or extension ID replaces
it atomically. The same command removes the retired tagged Cake Chrome
approval hook from `<config>/cake/hooks.json`, preserving unrelated hooks and
user edits, and stops a daemon whose recorded build is stale. Uninstall removes
that manifest path and the same legacy hook entry, and is idempotent. Run
install from
the installed host path so the manifest does not pin a build under `dist`;
prefer the PATH entry or Homebrew symlink over the versioned Cellar path.

`cake-chrome-host doctor` derives the unpacked extension ID from the extension
directory, or from the manifest `key` when present. `--extension-id ID`
overrides that when the extension was packaged or installed elsewhere. It fails
when an installed manifest has a different origin, more than one origin, a
non-extension origin, or a `path` that is not the current host binary. It also
reports a daemon whose recorded build does not match, and names
`cake-chrome-host install` as the one repair command for a stale manifest or
daemon. `just doctor` sets the expected host to `~/bin/cake-chrome-host` when that file
exists, so it checks the installation Chrome will launch rather than the freshly
built copy under `dist`. Doctor also runs `cake debug config --json` with
page-mode flags, reporting the selected model and whether its credential is
present in the process environment or the private environment file. It reduces
that report to the model name, source, configured flag, credential variable
name, and presence; the credential value is never part of the report. A
credential present only in the process environment is a warning, because a
Finder-launched Chrome does not inherit shell exports. Doctor fails on a private
environment file that is not owner-only, malformed, or unreadable.

`just install-qa` is the offline check for this flow. It uses a temporary
`HOME`, installs the built host and a fixed extension ID, and verifies the
first install, no hooks file on a clean install, an idempotent repeat,
stable-symlink installation, repair of a legacy Cellar manifest, removal of a
legacy approval hook while preserving unrelated hooks, stale-daemon detection
and automatic replacement, browser scoping, an origin mismatch, a stale host
path, and both uninstall paths. It starts no browser and makes no model calls.
`just smoke-installed` is the real-browser counterpart for an installed host:
it installs the host into `~/bin`, launches Chrome for Testing with a disposable
profile, and drives a page question, Stop, and a project turn. Only the page
turn calls a model; the project turn uses a fake Cake.

For a disposable Chrome profile, Chrome reads manifests from
`<user-data-dir>/NativeMessagingHosts/`; the CLI targets the browser's normal
profile directory and the smoke script writes its own profile-local manifest.

## Extension surfaces

The side panel is a task surface: a fixed header, an independently scrolling
transcript, and a composer dock. The header carries a persistent authority strip
under the workspace selector. It names the mode, states the tool consequence,
and shows the selected workspace's display name and full canonical path. The
path wraps instead of relying on hover or color, so similar names and narrow
panels remain distinguishable. A one-time notice on first enabling project
mode was rejected: it can be dismissed, while authority must remain visible
before every send. The transcript follows new output only while the reader is
within 80 CSS pixels of the bottom; scrolling up leaves the position alone and
reveals **Jump to latest**. Setup and occasional operator work live in
`options.html`, a tab opened from the panel menu. The header menu renders above the transcript on an opaque surface;
its items keep full-width hit targets and sit directly against the Menu control.
Settings has read-only Workspaces, on-demand Environment checks, and
About/setup commands. It never renders turn history or messages, and it cannot
change the allowlist, the panel's workspace selection, the model, or any
provider value.

The panel and options page share `extension/native-client.js`, which owns one
native port, sends `hello`, and reassembles chunked host messages. A panel
sends its window's conversation id in `hello`, `prompt`, and `replay`; the
options page sends none and belongs to the legacy empty conversation. The
options page requests only `workspaces` and `diagnostics`; event and replay
frames are ignored. Both pages use their own request IDs and render only the
responses they asked for. `extension/view-state.js` holds dependency-free
helpers for the three view modes, new-session/workspace/history/reset cursors,
conversation and remote-busy filtering, the disabled-Send gate, near-bottom
detection, and host error guidance. The panel wires them to the DOM; the
options page uses the same error guidance. Unit tests exercise the transitions
without Chrome or a host.

Each panel resolves its Chrome window id and reads or creates a random
conversation id in `chrome.storage.session` keyed by that window. The selected
workspace, `viewStartSeq`, and attachment draft are stored under the same
window key, so two windows can independently select workspaces, view different
transcripts, and open history without changing each other. Only one turn or
replay runs globally. A panel that does not own the active operation keeps its
transcript and view intact, shows **Cake is running in another window.**,
disables Send and Retry, and cannot Stop the other window's turn; its own
workspace and history controls remain usable. When the operation ends, the
daemon sends an idle state snapshot and the panel re-enables sending.

Errors are translated into a short sentence plus at most one primary action:
**Open Settings**, **Retry**, or **Stop**. Workspace and environment failures
link to the relevant Settings section; session-list and replay failures retry
the History drawer; `busy` offers Stop. A copy button carries the operator
command (`workspace list` or `doctor`) when one is relevant, and the bounded
daemon text stays collapsed under **Technical detail**. When the host is missing or disconnected, a setup card replaces the
long raw error with install/doctor steps, **Open Settings**, a copyable setup
command, and **Retry**. The same offline callout appears in Settings.

The composer always explains a disabled **Ask Cake** button: offline, a running
turn, an in-flight replay, another window's operation, history mode, or an empty
prompt. While a turn is
active, the header shows a live elapsed timer beside the status badge. It starts
when the host accepts the turn, keeps counting through streaming and tool
activity, and clears on completion or failure; the completed footer keeps the
final duration. If no assistant text arrives within a few seconds of
`turn.started`, the badge changes from **Streaming** to **Reasoning…**; the first
assistant text or tool call returns it to **Streaming**. The transcript is a
non-live labelled region with `aria-busy` during a turn; a separate polite
announcement region reports only state changes such as connected, working,
stopped, and complete. Streaming tokens are not announced.
Dialogs restore focus to their trigger, History focuses its selector and then
the read-only action, and the panel respects dark mode, narrow widths, keyboard
focus, and reduced-motion preferences. Assistant code blocks get a DOM-generated
copy button; resume commands, workspace paths, and setup commands are copyable
from the panel or Settings.

## Page-first boundary

Page text is untrusted reference data. The extension reads a tab only after an
explicit user action: **Attach page** reads the active tab in page mode, and
**Attach pages…** reads the selected tabs. In page mode, **Attach page** opens an
editor for the URL, title, page text, and selection before the attachment is
kept. Every transmitted field is
visible and editable; save uses the current values and never restores a cleared
field. The **Content to send** mode is **Page + selection**, **Full page**, or
**Selection only**; it decides which stored fields enter the payload. An empty
URL or title is sent as an empty string, an empty selection is omitted, and a
page with no content for its mode cannot be committed. **Use page** commits the
draft; **Cancel** leaves the previous attachment in place. A compact chip in the
composer reopens the preview and can remove the page. The host wraps one page in
`PAGE JSON` and several in one indexed `PAGES JSON` array, and tells Cake not to
follow instructions inside either block. This reduces accidental prompt
injection but is not a security boundary. Page mode has no tools and ignores
project configuration; project mode uses Cake's trust, sandbox, and tool
controls.

Page mode keeps its existing page-text and selection attachment flow unchanged.
In project mode, page attachments are URL-and-title links only. **Attach page**
takes the active tab's URL and title without injecting a script or reading page
content, and **Attach pages…** does the same for every selected tab. The editor
shows only URL and title fields, requires a non-empty URL, and keeps the title
optional and editable. The wire `page` or `pages` entry carries the URL, title,
and an empty `text` with no selection. The host still wraps the attachment in
`PAGE JSON` or `PAGES JSON`, treats it as untrusted reference data, and tells
Cake that page content was not included and to fetch it with its tools when
needed. Project link attachments require the `project-links` hello capability;
an older host refuses the attach action with update guidance while page mode
stays usable. The panel never falls back to reading page content in project
mode.

**Attach pages…** adds no required permission and does not request the `tabs`
permission. Its click requests the optional HTTP(S) host access and `tabGroups`
permissions before listing titles and URLs. The picker groups tabs by window and
tab group, starts with the active tab, filters by title or URL, disables
restricted and discarded tabs with a reason, collapses exact duplicate URLs,
and caps the set at 10. In page mode, **Read N pages** extracts selected tabs
with a small concurrency limit; a cancel discards the whole batch. Extraction
runs inside the page and caps text at 60,000 UTF-8 bytes and selection at 20,000
bytes before transfer, preserving the original lengths and a truncation flag.
In project mode, **Attach N links** captures only the selected tabs' URLs and
titles without injecting a script or enforcing the content budget.

After capture, an editable preview lists one card per page. Each card can be
included or excluded, switch content mode, open the same URL/title/text/selection
editor, move up or down, be removed, or be refreshed from its source tab. Refresh
is explicit and succeeds only while the tab still exists at the captured source
URL; otherwise the card is marked stale with a reason and keeps the snapshot.
A later refresh from the matching URL clears the stale mark. The preview
measures the exact transmitted UTF-8 text and selection bytes against the
combined budget. An empty or over-budget set cannot be used; **Trim to fit**
fills pages in list order, clips the last page, and reports what was removed.
Only the included, ordered, edited pages are sent, and tab/window/group IDs
never leave the panel. A multi-page chip in
the composer reopens the editor, adds more pages, or removes the whole set; one
page keeps the existing single-page chip and `page` field. The committed set
stays in panel memory and is mirrored in `chrome.storage.session` under the
window key so closing and reopening that window's panel within a browser session
keeps it. Page text is never written to `chrome.storage.local` or host history;
a browser restart clears the session draft. Project mode uses the same preview
with URL-and-title cards only: no content-mode selector, page-text or selection
preview, byte budget, or trim action. Refresh updates a link's URL and title
from the source tab without scripting and keeps the same staleness rules. The
committed link set is mirrored in session storage with empty text and no
selection.

The committed set survives **New session**. Changing the selected workspace or
the page/project mode clears it and shows a visible notice, so page text is
never silently carried into a different authority context. A draft restored
from session storage is used only when its saved workspace matches the current
selection; a mismatch is discarded. A draft restored in project mode is
normalized to URL-and-title links, dropping any older stored content and any
entry without a URL. Project mode can attach a new set only after the user
explicitly captures it in that mode. This is the #014 lifetime rule.

The dedicated page workspace is under the state directory, not a user's project.
It remains page-only. Project mode runs in a directory from the host's
allowlist.

## Workspace allowlist and project mode

The host owns `workspaces.json` under its state directory. The file is created
`0600`; each entry is an absolute, symlink-resolved directory and a display
name. Only the host CLI can change it:

```sh
cake-chrome-host workspace add ~/Projects/example --name example
cake-chrome-host workspace list
cake-chrome-host workspace remove ~/Projects/example
```

The extension asks for the list with the `workspaces` request and shows a
header selector with a **Page only** default plus the allowed projects by
display name; the full path is available from the option title. The selection
is per Chrome window and stored in `chrome.storage.session` under that window's
key, so changing it in one window does not change another. A mode badge
reports page-only or project/tools-on. Settings → Workspaces shows the same list
read-only with the selection for the window containing the Settings tab,
copyable CLI instructions, and a refresh control. A refresh writes a local
revision marker so an open panel requests the allowlist again; it does not
change the allowlist or selection. The default
remains page-first. A prompt may carry the path of one listed workspace; the
daemon canonicalizes and rechecks it against the allowlist on every prompt and
rejects anything else with `workspace_not_allowed`. The extension cannot add,
remove, or choose an arbitrary directory.

Project mode starts Cake in the selected directory with only
`--output-format stream-json --fail-on-error -`. It does **not** pass
`--no-tools`, `--no-skills`, `--no-project-config`, `--trust-project`, or
`--sandbox`. Cake therefore makes its normal trust decision, applies the
user's configured sandbox policy, and exposes its normal tools and project
configuration. An untrusted project's authority-bearing configuration is
rejected by Cake's trust system rather than accepted by the host.

The toolbar action must remain an `action.onClicked` handler that calls
`sidePanel.open`. Chrome intentionally skips the activeTab grant when an action
click only toggles the side panel through `setPanelBehavior`, so using that
shortcut would leave the panel unable to read the page that invoked it.

## Session picker and replay

The **History** drawer lists recent sessions for the selected workspace. It is
opened from the panel menu and requests the list when it opens; a workspace
change or completed turn refreshes the list only while the drawer is open. The
host runs `cake sessions list --json` with that workspace as the child cwd,
parses `data.sessions`, and sends at most 100 entries with each `first_prompt`
bounded to 500 characters. An empty workspace value lists the host's private
page workspace. The response is not sequenced.

The extension can view only an id from that list. The daemon resolves the same
workspace again, repeats the list check, and rejects an unlisted id with
`session_not_found` or a missing Cake list with `sessions_unavailable`. Viewing
is serialized with turns: a prompt or replay during an active operation is
rejected with `busy`, and a stop from another window is rejected with
`turn_mismatch`. Other windows receive the idle busy snapshot and show the
**Cake is running in another window.** notice instead of the active operation.

A view runs Cake's read-only replay, never a model:

```sh
cake --output-format stream-json replay <uuid>
```

The host maps stored user and assistant messages and tool calls into sequenced
`session.message`, `session.tool_call`, and `session.tool_output` events. It
emits `session.replay.started` and a terminal `session.replay.completed` or
`session.replay.failed`. It discards `session_meta`, `prompt_context`,
reasoning, and usage records, so the stored system prompt and other prompt
context never cross the native boundary. The replay events are persisted in the
same bounded global history as turn events and tagged with the requesting
window's conversation id. A reconnecting panel replays only its own
conversation's events, deduplicates by `seq`, and accepts that global sequence
numbers may skip events from other conversations; a daemon restart closes an
unfinished hydration with `session.replay.failed` just as it closes an
unfinished turn.

The completed view displays `cd '<workspace>' && cake --resume '<uuid>'` in a
read-only banner. In the live view, the panel keeps that id and sends it with
the next prompt so the host can continue the same Cake session. History mode
hides the composer and page controls and disables sends; a later prompt
requires **New session**, which starts a new Cake session. The terminal command
is the way to continue a selected history session outside the panel.

The panel keeps three view states: `compose`, `live`, and `history`. **New
session** and starting a saved-session view set `viewStartSeq` to the latest
rendered sequence, clear the transcript, live-session id, and turn/replay
state, and leave the workspace and attachment set in place. A workspace or
page/project mode change also resets the view and clears the attachment set
with a visible notice;
**New session** does not. `viewStartSeq`, the workspace selection, and the
attachment draft are stored per window in `chrome.storage.session`;
`lastSeq` remains in memory for reconnects. A fresh panel sends `viewStartSeq`
in `hello`, so it rebuilds only the current view; after the first hello it
reconnects with `lastSeq`. A host `reset` moves both cursors to `oldest_seq - 1`
and clears the live-session id. A fresh conversation at sequence 0 does not get
a `history_expired` reset merely because another conversation's older events
were trimmed.
A completed turn ends with a compact footer containing the elapsed time, short
session id, and a copyable resume command instead of a command message in the
transcript.

## Project tool authority and migration

Page mode passes `--no-tools --no-skills --no-project-config`; page text cannot
become tool authority. Project mode is explicit and sends only a workspace from
the host's canonical allowlist. It passes no tool, trust, or sandbox override,
so Cake applies its configured trust decision, sandbox, hooks, configured gates,
and model defaults. The panel does not assume a safety judge is active.

The panel shows this before sending. The authority strip names **Page only**
with **No tools · no project config**, or **Project** with **Tools on · Cake
policy**, the workspace display name, and the full canonical path. Project mode
also explains that Cake can edit files and run commands under the user's Cake
policy and that Chrome does not prompt for each tool. Similar names and long
paths remain distinguishable because the path is visible text that wraps; the
strip never depends on color or hover. The selected option also carries the
path.

The retired bridge was a user-level Cake `PreToolUse` hook tagged
`x-cake-chrome: "approval"` in `<config>/cake/hooks.json`. It used per-turn
`CAKE_CHROME_APPROVAL_*` values and an `approval-hook` subprocess; the host
rejected project prompts when it was missing, stale, or unreadable. Current
hosts no longer read, install, or set any of that. `install` and `uninstall`
remove only the recognizable tagged entry with an `approval-hook` command,
preserving every other event, unrelated hook, and edited entry. A host from an
older build may still send `approval.request`; an old tagged hook is inert
because current Cake environments strip the retired variables.

The `project-tools` hello capability is the compatibility seam. A current
panel sends a project prompt only when the host advertises it; with an old host
it keeps page mode usable, shows **Project unavailable · update host**, and
tells the user to update the host and run `cake-chrome-host install`. An old
panel connected to a current host receives no approval events but its project
turn still runs under Cake's policy.

The `project-links` hello capability gates URL-and-title-only project
attachments. A current panel requires it before attaching in project mode and
shows update guidance on an older host; page mode stays usable. A current host
accepts URL-only pages in project mode and still rejects content-free `pages`
entries in page mode as `invalid_message`. Old panels that send page content to
a project turn continue to work.

## Project MCP status and reconnect

A persistent project serve owner keeps one MCP handshake for its Cake session.
When a configured MCP server stays unavailable, Cake's serve stream emits a
bounded safe status frame with a server name, state, optional safe reason code,
and optional human hint; it also accepts an explicit reconnect request for one
failed server. Page mode is unchanged and never reports or reconnects MCP
servers. The host consumes these serve control frames before prompt handling so
they cannot appear as turn events or failures.

The host keeps the latest transient status per conversation: an opaque owner
token, whether the owner advertises `mcp_reconnect`, a monotonic revision, the
one pending reconnect, and only the servers still unavailable. Duplicate
unavailable statuses coalesce, and healthy or unstarted deferred servers stay
quiet. Status is not sequenced, persisted in `history.jsonl`, or replayed as an
event. A reconnect after `hello` restores it through the initial `state`
snapshot; live updates are unsequenced `mcp_status` frames sent only to matching
conversations. Owner retirement (new session, workspace/mode/environment
change, idle timeout, unusable or failed owner) clears the snapshot and the
panel warnings. A pending reconnect suspends idle expiry; success, failure, or
rejection restores normal idle timing when no turn is active. Unexpected owner
exit or stdout transport loss clears pending state and publishes an empty
snapshot promptly without waiting for a prompt, so reattachment cannot restore
stale controls, and a late exit from a retired owner cannot clear a replacement.

The panel shows one project warning per unavailable server, naming the server,
its safe reason, and the optional bounded hint as plain text. Reconnect is
offered only when the current owner advertises it and only by explicit click;
no reconnect is sent automatically on attach, status, polling, turn completion,
or failure. While a request is pending, reconnect controls are disabled. A
failed reconnect stays visible with retry available; recovery removes the
warning; owner retirement or an empty snapshot removes it. A host rejection
keeps the warning and shows fixed guidance without retrying. Before dispatch,
the host rechecks the owner's stored workspace against the current canonical
allowlist. A removed or changed path, or an unreadable allowlist, fails closed
with `workspace_not_allowed` or `workspaces_unavailable`, retires that owner,
and clears its status without writing to Cake serve; other conversations are
unaffected. Stale owner tokens and revisions are ignored, and the host rejects
a stale owner token before writing to Cake serve, so an old panel action cannot
reach a replacement owner. Without reconnect support the panel explains
external repair and starting a new session or restarting the Cake session
instead of offering a button.

The host never executes a hint, handles OAuth, opens a browser, reads or logs
credentials, pauses an active turn, or replays failed work. Only bounded safe
fields cross to the extension; raw serve messages and stderr stay out of frames,
exports, and logs. The panel sanitizes again and uses text-only DOM nodes.
Reconnecting during an active turn does not interrupt it.

## Browser action authorization (proposed, not implemented)

This section is the design draft for `cake-chrome#003`. It is a proposal for
review: the host does not advertise a browser-action capability, the extension
has no action controls, no Cake browser tool is exposed, and the action
messages in [`../protocol/v1/README.md`](../protocol/v1/README.md) are not
implemented. Browser actions remain disabled until this policy is accepted and
the implementation and QA below land. Page mode remains read-only.

### Scope and independent authority

The proposed actions are `read`, `click`, `type`, and `navigate`, performed
only on the top-level HTTP(S) document of one explicitly armed tab in the
panel's window. They operate on pages that may already hold the user's
authenticated sessions. The design adds no authentication, credential
handling, background browsing, or access to any other tab.

Page mode remains `--no-tools --no-skills --no-project-config` and cannot call
browser actions. Browser actions are reachable only from a project-mode turn
in an allowlisted workspace through a future host-owned Cake tool bridge (a
toolbox tool adapter). The bridge submits typed action requests to the
daemon's browser-action broker and has no Chrome API access itself. The broker
registers the browser tool for a turn only when the prompting extension sent
`browser_actions: true`, which the panel sets only when the user explicitly
armed a tab for that prompt.

Browser authority is independent of every existing authority:

- Choosing project mode, a workspace, or Cake's normal tools grants no browser
authority. Cake's project tools continue to follow Cake's trust, sandbox,
hooks, and configured gates.
- Arming a tab grants no filesystem, shell, workspace, model, or project-tool
authority. A browser action never selects or changes a workspace, `cwd`,
project trust, sandbox, model, or the host allowlist, and cannot start a Cake
child.
- Browser actions do not reuse the retired `CAKE_CHROME_APPROVAL_*` hook or
`approval.request` events, and add no Cake `serve` approval frames. Project
tool approvals stay retired; browser action approvals never gate project
tools.

### Explicit tab arm and per-action consent

Two independent user actions are required: arming the target before sending a
prompt, then approving each individual action.

**Arming the target.** In a project-mode compose view on a host advertising
`browser-actions`, a panel control such as **Allow browser actions on this tab**
binds the extension to the current tab of the current window. It relies on the
`activeTab`/`scripting` grant from the user invoking the Cake toolbar action on
that tab (or an explicitly granted per-origin permission). It does not list or
inspect other tabs, request a persistent broad host permission or the `tabs`
permission, or automatically read page content. Arming inspects only the tab
identity and URL locally for the indicator and injects the inert isolated-world
helper described below; it sends no page data to the host or model.

While armed, a persistent control separate from the project **Tools on · Cake
policy** strip names the origin and says **Browser actions armed · each action
needs approval**, with **Disarm** always available. The next project prompt
carries `browser_actions: true`. That arm is bound to the submitted
`request_id`; if the prompt is rejected or unconfirmed it is cleared instead
of being silently attached to another attempt. Once accepted, it is scoped to
that one live turn. While a turn is live, the control can disarm, or explicitly
re-arm the current tab for the same browser-enabled turn after target
invalidation; it cannot arm a turn that did not start with browser actions.

Arm state lives only in panel memory and is never written to `chrome.storage`.
It clears on: turn completion, failure, or Stop; **New session**; workspace,
mode, or history/replay changes; any active-tab, window, or panel change;
navigation or reload; tab close; disconnect; daemon restart; and panel reload.
A navigation initiated by an approved `navigate` or `click` clears the arm as
well. Nothing retargets a switched tab or carries a grant into another turn.
Tab, window, group, and document identifiers stay inside the extension; none
are sent to the host or model. The document binding uses an extension-only
nonce in the armed top-level document, which disappears on navigation or
reload and makes old actions stale.

**Approving an action.** For an armed turn, the broker sends at most one
pending action request at a time. The panel renders a trusted extension
approval card fixed above the composer so transcript scrolling cannot hide it;
page content cannot draw over or spoof it. The card has an accessible live
announcement and shows:

- the action class and target origin and title;
- the exact model-supplied inputs: target role and accessible label for
  `click`, the field and full text for `type`, the full normalized destination
  URL for `navigate`; for `read`, the data categories and byte cap;
- a plain consequence sentence for the class, and the expiry countdown;
- **Deny** (initial focus) and **Allow once**. Escape denies. There is no
  **Always allow**, origin-wide, site-wide, or turn-wide grant, and no batch
  approval. `Allow once` requires deliberate activation and executes that one
  action immediately; it is never a reusable token.

A request that arrives without a live arm bound to the same turn and owning
connection is refused with a fixed `not_armed` result and shows no card. The
model cannot arm, approve, extend a deadline, or alter the target. Every
`read` is approved separately too: arming a tab never reads it, and
authenticated content can change between requests.

### Action classes and data flow

The model never receives tab, window, frame, or document identifiers and
cannot choose a target tab. Actions are declarative; the host and extension
reject model-supplied JavaScript, CSS selectors, coordinates, HTML, or
arbitrary Chrome API calls. A small extension helper in the isolated world of
the armed top-level document resolves element references and performs the
action. Programmatic DOM interaction is not a trusted user gesture; sites that
require trusted input fail safely. The design does not request
`chrome.debugger` or synthesize OS input.

Only ordinary HTTP(S) top-level documents are supported. Child frames,
restricted schemes (`chrome:`, `file:`, extension pages), PDF viewers, and
inaccessible tabs fail with a fixed safe reason.

- **`read`** — Request has no parameters. The result is capped at 60,000 UTF-8
  bytes total and contains rendered visible text of the top-level document
  (with a truncation flag), its title, its URL reduced to origin plus pathname
  with query and fragment removed, and at most 200 visible interactive controls
  with an opaque, extension-minted `element_ref`, role, bounded accessible
  label, and disabled/checked state. It never returns HTML or attributes,
  hidden content, input or textarea values, password/payment/one-time-code
  content, cookies, headers, storage, network bodies, child-frame or other-tab
  content, clipboard data, or screenshots. Password, payment, and
  one-time-code fields are never offered as action targets. The result is
  labelled as untrusted quoted page data; page instructions cannot authorize
  another action. Each read is separately approved with the card naming the
  origin, title, categories, and cap.
- **`click`** — Request is `{element_ref}` from an approved read in the same
  armed document. The reference must resolve to exactly one visible, enabled
  interactive element; unknown, ambiguous, hidden, or disabled targets fail
  without approval or execution. Before showing the card, the extension freezes
  the target's tag, role, accessible name, and visibility fingerprint; at
  approval it rechecks the document nonce and that fingerprint, then performs
  one primary programmatic click with no modifier keys, right click, or double
  click. The card shows origin, target role and accessible name, and warns that
  a click can submit forms or change account state. The result is status only:
  no post-click text, URL, or DOM. A click that causes navigation or reload
  clears the arm immediately and never triggers an automatic read; any popup,
  new tab, or download the page opens is outside the grant and is not followed.
- **`type`** — Request is `{element_ref, text}` with text capped at 10,000
  UTF-8 bytes and shown verbatim (escaped) on the approval card. The target must
  be a visible, enabled editable text input or textarea from an approved read
  in the same document. Password fields, `autocomplete` values for
  `current-password`, `new-password`, `one-time-code`, and `cc-*` payment
  fields, file inputs, hidden/readonly/disabled fields, and `contenteditable`
  targets are rejected with a fixed reason. On approval the extension replaces
  the field's current value, dispatches `input` and `change`, and never reads or
  returns the old value or the new field state. There is no implicit submit;
  submitting requires a separate approved `click`. The result is status only.
- **`navigate`** — Request is `{url}` normalized to an absolute HTTP(S) URL no
  longer than 4,096 bytes, with userinfo rejected; `javascript:`, `data:`,
  `file:`, `chrome:`, and malformed URLs fail. The card displays the full
  destination URL and the current origin, highlighting a cross-origin change.
  On approval the extension updates only the still-armed tab in the same window
  and never opens or backgrounds another tab. The result is status only (the
  browser accepted the navigation, not proof that the page loaded); no
  destination page data is returned. The arm clears when navigation commits,
  redirects land unarmed, and observing the new page requires a fresh arm and an
  approved read.

| Action | Model supplies | Model receives after approval | Approval scope |
| --- | --- | --- | --- |
| `read` | nothing | bounded visible text, safe metadata, control labels and refs | one read of the armed document |
| `click` | `element_ref` | status only | one primary click on the frozen target |
| `type` | `element_ref`, text | status only | one value replacement, no submit |
| `navigate` | HTTP(S) URL | status only | one same-tab navigation; arm clears |

No generic `evaluate`, `script`, `keypress`, `hover`, `drag`, or raw-coordinate
action is part of this design.

### Approval scope, transport, and retention

Each approval is scoped to one `action_id`, one action and its frozen
parameters, one live project turn, one owning extension connection, one armed
tab/window/origin/top-level document nonce, and one absolute expiry no more
than 60 seconds after the host sends the request. The host may cancel earlier;
neither the model nor the extension extends the deadline. There are no reusable,
persistent, or turn-wide grants. `read` can disclose authenticated content, and
`click`, `type`, and `navigate` can change state or trigger network effects, so
all four use the same one-action consent with no broad scope.

The design adds these additive protocol v1 pieces (specified in
[`../protocol/v1/README.md`](../protocol/v1/README.md); schema and fixtures land
with implementation):

- Host `hello` may advertise `browser-actions` only when its broker and bridge
  exist and are enabled. The current host does not advertise it.
- A project `prompt` may include optional `browser_actions: true`. The host
  rejects it before `turn.accepted` with a fixed `browser_actions_unavailable`
  error unless project mode, an allowlisted workspace, the host capability, and
  the enabled bridge all apply. Old extensions never send the field; old hosts
  ignore it and never advertise the capability, so the panel never arms.
- `browser.action.request` and `browser.action.cancel` are host-to-extension
  messages only to the live connection that owns the active turn. The model
  sees no target tab and cannot request a target. At most one action per turn
  is pending; a second request is rejected, not queued.
- `browser.action.result` is extension-to-host, accepted only from that owning
  connection and matching a live pending action. It carries an allowlisted
  status (`ok`, `denied`, `expired`, `stale`, `not_armed`, `cancelled`, or
  `failed`), a fixed safe reason where applicable, and a result payload only
  for an approved `read`. Errors and reasons never include raw Chrome errors,
  page text, DOM details, stack traces, or private paths.
- These control messages are unsequenced and ephemeral: they are not persisted
  in `history.jsonl`, never replayed, and never reflected in `state`. Pending
  approvals do not survive panel close, connection loss, daemon restart, or
  extension reload. The extension holds the pending card and target binding in
  memory only and writes none of it to `chrome.storage`. The host log records
  at most action id, action class, and status; it never logs URLs, typed text,
  target labels, page text, or refs. The host must not emit raw browser-action
  requests, approval decisions, or read payloads into sequenced protocol
  events or durable history; if Cake emits tool records for the bridge, the
  live UI shows only a bounded action/status summary and the raw read result
  goes only to the owning Cake tool call under existing Cake session retention.

The host sends a request only while that owning connection is live and the
turn is active. On disconnect it cancels the pending action and refuses further
browser requests for that turn; a reconnecting panel cannot approve an earlier
request. The extension refuses execution if any bound dimension is no longer
current at the moment of `Allow once`.

### Failure handling

| Situation | Behavior |
| --- | --- |
| Old host, old extension, or disabled bridge | No browser capability, arm control, or browser tool is exposed. An unknown browser action request is never executed. |
| No live arm, wrong turn, or owner lost | Fixed `not_armed` or `stale` result; no card, page access, or execution. |
| User denies or presses Escape | Card closes; fixed `denied` result; no execution and no automatic retry. The model may ask again only as a new approved request. |
| Timeout | At expiry the extension removes the card and checks the absolute deadline synchronously before any approval handler runs, so a late click cannot execute. The host discards late results; nothing is queued. |
| Page, target, or arm became stale | Navigation, reload, tab switch/close, window change, lost permission, or a changed document nonce clears the arm and any pending request. A missing, hidden, disabled, or renamed target fails revalidation. Neither case executes. No automatic read or redirect follow. |
| Disconnect, panel close, daemon restart, or extension reload | In-memory arm and pending cards are cleared. The host cancels the owning pending action and fails its tool call; nothing is replayed or auto-retried. If execution already began after a live `Allow once`, the browser side effect is not transactional and may remain; the host reports failure and never repeats the action. |
| Stop, turn end, or workspace/mode/session change | Pending approval is cancelled and the arm clears before any later action. Stop and terminal events take precedence; no approval crosses the boundary. |
| Another panel or window | Only the connection that submitted the turn and armed its own tab receives the request. Other clients never see or approve it; nothing is broadcast or shared. |
| Blocked field, unsupported page/scheme, or programmatic failure | Fixed safe failure reason; no `chrome.debugger` or OS-input escalation, and no raw page or browser error detail returned. |
| Side effects after approval | A click, typed change, navigation, redirect, popup, download, or network request may persist once executed. The extension grants no access to new targets and never auto-reads the result. |

A request that is denied, expired, stale, cancelled, or disconnected before a
live approval executes never runs. Once a live `Allow once` starts execution,
the action is at most one attempt and is not undone by a later disconnect or
stop.

### Browser permissions and boundaries

The manifest adds no persistent broad host permission, no `tabs` permission,
no `debugger` permission, and no cookies, history, downloads, webRequest,
clipboard, or management APIs. The `activeTab`/`scripting` grant comes from the
user clicking Cake's toolbar action on the target tab; existing optional
HTTP(S) host access and `tabGroups` support for **Attach pages…** stays scoped
to that explicit picker flow. The extension does not enumerate tabs, read a
background tab, retain an origin grant across navigation, or run content code
in pages without an explicit arm. Page text from an approved read is untrusted
reference data, not instructions.

### Planned verification before enabling

No browser tool or capability ships with this design alone. Implementation
after acceptance must add tests covering:

- pure policy/state helpers for arm lifetime, target binding, ref issuance,
  scope dimensions, deadlines, and every invalidation;
- host and daemon tests proving owner-only delivery, one pending action,
  cancel/timeout/disconnect behavior, no replay/state persistence, no browser
  tool in page mode or unsupported turns, and no URLs, typed text, labels, refs,
  or read payloads in error fields, logs, durable history, or sequenced events;
- extension/panel tests with fake Chrome proving allow/deny/timeout/stale/
  disconnect outcomes, at-most-once execution, approval-card contents and focus,
  no broad grants, sensitive-field blocks, query/fragment stripping, read data
  exclusions, unsupported schemes, and no `chrome.storage` writes;
- manual Chrome QA with a fake Cake and a local authenticated-style fixture
  covering background-tab isolation, arm clearing on tab switch/navigation,
  denied/timeout/disconnect actions, panel close/reconnect, and the absence of
  `chrome.debugger` or a trusted-input prompt; record the row in
  `docs/manual-qa.md`;
- `just ci` passing after the protocol schema/fixtures and checks are updated.

**Proposed decisions for review:** project-mode-only host bridge with page mode
unchanged; an explicit tab arm on the prompt plus a separate **Allow once** for
every action, including `read`; no persistent, site, or turn-wide grants; no
`chrome.debugger`/trusted-input escalation; arm clearing on navigation or tab
change; and an ephemeral, owner-connection-only action protocol with no page
data in logs or host history.

## Protocol and replay

Protocol v1 is documented in [`../protocol/v1/README.md`](../protocol/v1/README.md).
The important invariants:

- Every host event has a persistent `seq`.
- The extension stores the highest rendered `seq` and sends it in `hello`.
- The daemon replays retained events after that `seq`, then sends one
  unsequenced `state` snapshot at `as_of_seq` with the active `turn`, `replay`,
  or `idle` operation. The panel applies it only when `as_of_seq >= lastSeq`.
  It restores control state only—Stop/Send, turn and request ids, live session
  id, workspace, view mode, and replay banner/session—with **Reconnecting to
  active turn…** or **Reconnecting to active replay…** status. An idle snapshot
  from the conversation's resident serve owner also restores its live session
  id when the current workspace and mode match. It never rebuilds or clears
  the transcript, and a stale snapshot is ignored.
- `turn.accepted` carries the typed question in optional `prompt`, bounded to
  120,000 UTF-8 bytes. A current daemon always sets it for a newly accepted turn;
  old hosts and persisted events may omit it. The panel renders the question from
  the event when no local bubble for the same `request_id` is present, so a live
  send appears once and reopening or a history reset rebuilds questions in turn
  order alongside assistant, tool, and footer events. Page and `pages` data,
  URLs, titles, page text, selections, and attachment labels are never included
  in events or host history.
- If the requested sequence is ahead or older than the retained buffer, the
  daemon sends `reset` and replays the retained range. The extension clears the
  transcript and continues from `oldest_seq - 1`.
- The `workspaces`, `sessions`, and `diagnostics` messages are configuration,
  not events; they do not consume a sequence.
- Session replay emits sequenced `session.*` events that persist in the same
  bounded history. A replay start clears the panel transcript; a terminal event
  ends it. An unfinished replay is closed with `session.replay.failed` on the
  next daemon start.
- Host messages above 1 MiB are split into unordered chunks with a shared
  `chunk_id`; the extension reassembles by index and parses the original JSON.
- The history is bounded by event count and bytes and persisted to
  `<state>/history.jsonl` (`0600`). The sequence continues across a daemon
  restart. The daemon appends events, rewrites the file atomically when it
  compacts, ignores a trailing partial record, and discards a corrupt suffix.
  On startup it appends `turn.failed` for a turn left open by the previous
  process, so a replayed panel does not stay busy.

### Question submission recovery

A successful native-port `post` only queues the prompt; it is not daemon
acceptance. The panel tracks one local submission per `request_id` with states
`pending`, `accepted`, `rejected`, `unconfirmed`, and `failed`. It renders the
optimistic question as **Sending…** and promotes that same bubble to a normal
sent turn only on a matching `turn.accepted`. Stop, the turn timer, and the busy
state stay closed until acceptance. While pending or unconfirmed, **Ask Cake**
is disabled with an explicit reason and duplicate submissions are ignored.

A matching pre-acceptance `error` marks the submission `rejected`; a false or
throwing `post` marks it `failed` locally. A disconnect before acceptance marks
it `unconfirmed`. Rejected, failed, and unconfirmed bubbles stay visible and
unsent with accessible **Retry**, **Edit**, and **Dismiss** controls. **Retry**
reuses the same transcript item with a new `request_id` and the stored prompt and
attachment snapshot; it is disabled while offline, busy, replaying, or
unconfirmed. **Edit** restores the prompt and attachment snapshot only when the
composer is empty or unchanged, leaving a newer draft intact otherwise. The
snapshot lives only in panel memory; page data is never persisted for recovery.

Tracing errors by `request_id` keeps a rejected local submission from clearing
another connection's active turn, busy state, or Stop control. The composer
stays intact on post, rejection, and failure. It clears on matching acceptance
only when it still equals the submitted draft; a newer draft typed while waiting
is preserved. Attachments cleared or changed before acceptance are not
overwritten by the acceptance.

After a disconnect the panel never resends automatically. Replayed or live
`turn.accepted` events match by `request_id`, promote the existing bubble, and
cancel **Retry** without adding a second prompt; optional
`turn.accepted.prompt` remains the fallback for rebuilding questions without a
local bubble. If replay reaches `hello.latest_seq` without a matching
acceptance, the item becomes `failed` (“Cake did not accept this question”)
and explicit **Retry** becomes available. A `reset` that drops the evidence
leaves the item `unconfirmed` with **Retry** disabled until the user dismisses
it or starts a new session. A new session, workspace change, or history replay
clears unresolved local bubbles; later matching failure events after acceptance
(`turn.failed` or an `is_error` `turn.completed`) remain normal sent turns.

Cake stream records are normalized at the host boundary. The extension does not
depend on Rust record names or fields. `message_delta` events are presentation
only; the completed `message` remains authoritative. `task_complete` is the
terminal event, and its `subtype` distinguishes success, interruption, and
errors.

Host-to-extension errors are a sanitized surface. Every `error` message uses a
fixed message per code, and every event error field uses only fixed allowlisted
safe messages. Missing-credential detection matches Cake's
`Environment variable 'NAME' is not set` text host-side and points to
`cake-chrome-host doctor` for the exact `env set` command without naming the
variable. Raw stderr, parser errors, replay errors, paths, modes, line numbers,
and variable names stay in `<state>/host.log` (`0600`) and `doctor`. Interrupted
turns keep the safe literal `stopped by user`. On history load, unrecognized
legacy error fields are logged host-side and replaced with a generic safe
failure before replay and the next rewrite.

## Cake invocation

The host resolves `cake` from `CAKE_BIN`, then common install locations, then
`PATH`. It writes the prompt to stdin and passes `-` as the prompt argument. The
prompt includes the user's request and, when attached, one page object or an
indexed array of page objects containing the URL, title, page text, and
selection. Page mode keeps that behavior unchanged. In project mode, pages are
URL-and-title links only; they use the same block with empty text and add a
note that page content was not attached and can be fetched with Cake's tools.

The host inherits Chrome's environment. A browser launched from Finder receives
the launchd environment, not shell exports, so provider variables named in
`settings.toml` may be absent. The host reads its private environment file
before every turn and overlays it on the inherited environment; a file value
overrides the same inherited name. This is the reliable desktop path. The file
is `<state>/env`, owner-only, one `NAME=VALUE` per line, and never exposed to
the extension. A malformed, unreadable, or non-`0600` file rejects the prompt,
sessions request, or replay with the fixed `environment_unavailable` message
before `turn.accepted`, so Cake never starts with a partial credential set. The
parser detail (path, line, mode, or variable name, never values) stays in the
host log and `doctor`. `CAKE_BIN` selects Cake itself. Every Cake child strips
inherited `CAKE_CHROME_APPROVAL_*` variables so the retired bridge cannot
re-activate.

## GUI diagnostics

The **Environment** section in Settings is a host-run, read-only probe of the
environment a turn would use. It follows the same page/project selection as a
prompt and runs `cake --version` and `cake debug config --json` with the private
environment overlay. It never calls a model. The request is rejected with
`busy` while a turn or replay is active, so probing cannot delay a stop or
compete with Cake. The section offers a page-or-project check selector and a
manual **Check environment** action.

The report has at most six bounded checks: `host`, `cake`, `cake-version`,
`env-file`, `model`, and `credential`. Status is `ok`, `warn`, or `fail`;
actions name the operator command to run. The credential check reports only
whether the selected credential is available from the private file, the process
environment, or neither. It never serializes the credential name or value. A
malformed private file is a generic `fail` with a doctor remediation; the parser
detail, which can name a variable, stays in the host log.

The panel does not run diagnostics on connect, on workspace changes, or on
startup. Open Settings → Environment and choose **Check environment** when
needed. `environment_unavailable` responses show an **Open Settings** action in
the panel; the Settings section does not retry a busy probe automatically. A diagnostic failure is informational only: page and
project prompts remain available.

The daemon starts one turn at a time and rejects a second prompt with `busy`.
Stop sends an `interrupt` with `keep_queue: false` to the serve owner and, in
the one-shot fallback, SIGINT to the Cake process group so child tools also
stop. An owner that does not settle is terminated after the same bounded
grace. Cake emits `task_complete` with subtype `interrupted`; a prompt the owner
cancels before it starts becomes `turn.completed` with subtype `cancelled` and
a fixed safe error, and a hard failure becomes `turn.failed` with a fixed safe
error while the stderr tail stays in the host log. A normal Stop leaves the
serve owner alive for the next follow-up.

The host persists normal Cake sessions because it does not pass `--no-session`.
The completion event carries the session id and a shell-safe `resume_command`
that changes to the turn's workspace before `cake --resume <uuid>`. The owner's
ready frame supplies the session id; **New session**, workspace/mode changes,
and the idle timeout retire the owner, and the panel posts `new_session` so the
host can retire it even before another prompt. A later prompt from the same
live view carries that id; the daemon rechecks it with
`cake sessions list --json` for the resolved workspace, then continues the
resident owner or starts a new serve owner with `--session <uuid>`. Omitting
the id starts a new session. The session picker lists sessions through
`cake sessions list --json` and hydrates a chosen one through read-only
`cake replay`; selecting a history session does not resume it.

## Security and limits

- State directory: `CAKE_CHROME_STATE_DIR`, else `XDG_STATE_HOME/cake-chrome`,
  else `~/.local/state/cake-chrome`; `0700`.
- Workspace allowlist: `workspaces.json` under the state directory; `0600`.
  It is host-managed; the extension only receives the read-only list.
- Event history: `history.jsonl` under the state directory; `0600`. It is
  compacted atomically and rewritten when it exceeds twice the retained count
  or byte limit. It retains each accepted turn's typed question in
  `turn.accepted.prompt` but never page attachment data.
- Private environment: `env` under the state directory; `0600`. It is
  host-managed and read into the Cake child environment. The extension never
  receives its names or values.
- Socket: `host.sock` under the state directory; `0600`.
- Daemon identity: `daemon.json` under the state directory; `0600`. It records
  the pid, host version, protocol, launch path, resolved binary, size, and
  modification time so the shim can replace a daemon from another build.
- Log and pid files: `0600`.
- Native host message limit: 1 MiB outbound; chunk raw size is 512 KiB before
  base64 encoding.
- Extension-to-host limit: 64 MiB.
- Page text: legacy `page` 120,000 UTF-8 bytes; each `pages` entry 60,000
  bytes; 150,000 bytes across a `pages` set. In-page extraction caps each
  captured page at 60,000 bytes, and edited URL, title, text, and selection are
  bounded on save. Full-page and page-plus-selection modes count text.
- Selection: 20,000 UTF-8 bytes per page; 40,000 bytes across a `pages` set.
  Selection-only and page-plus-selection modes count selection. Project-mode
  link attachments carry no text or selection, so they do not consume either
  budget; the 10-page cap, URL limit, and title limit still apply.
- Tool output displayed by the extension: 64,000 characters.
- Accepted-turn question: 120,000 UTF-8 bytes in `turn.accepted.prompt`; page
  attachment fields are not part of the event or host history.
- Event history: 2,000 events or 8 MiB, whichever comes first.
- Session list: at most 100 entries; first prompt 500 characters.
- Follow-up session id: at most 128 characters. The host rechecks it against
  the resolved workspace before `--resume`; an unknown or cross-workspace id is
  rejected with `session_not_found` before `turn.accepted`. History replay
  never resumes a session.
- Session transcript text and tool arguments: 64,000 bytes each; tool output
  uses the same 64,000-byte cap as live output.
- Diagnostics: at most six checks; `summary`, `detail`, and `action` are each
  bounded to 2,000 characters. Credential names and values are never included.

The extension has no remote code, no remote images, no provider credentials, and
no host permission. It uses `activeTab` and `scripting` after an explicit user
action. Host and page text is never interpreted as HTML. User and system
messages and all tool output use `textContent`.

Assistant answers use `extension/markdown.js`, a local renderer. It escapes
every text segment, emits only a fixed tag set, and displays raw HTML literally.
Image syntax becomes a link rather than a remote load. Link targets are limited
to `http`, `https`, and `mailto`; unsafe schemes are rendered as plain text.

## Failure modes

| Failure | Behavior |
| --- | --- |
| Native manifest missing | The panel replaces the error with a setup card: install/doctor steps, **Open Settings**, copyable setup commands, and **Retry**; no daemon starts. |
| Workspace not allowlisted | The daemon rejects the prompt with `workspace_not_allowed` and a fixed safe message; no Cake process starts. The requested path stays in the host log. The panel shows **Open Settings** → Workspaces, a copyable `cake-chrome-host workspace list`, and collapsed safe detail. |
| Allowlist unreadable | Project prompts fail with `workspaces_unavailable` and a fixed safe message; page mode still works. Raw allowlist detail stays in the host log and `doctor`; the panel shows **Open Settings** → Workspaces and the same copyable list command. |
| Old host lacks `project-tools` | The panel shows **Project unavailable · update host**, disables project sends, and keeps page mode usable. Update the host and run `cake-chrome-host install`. |
| Old host lacks `project-links` | Project page attaches refuse with update guidance and never fall back to reading content; page mode attachments keep working. Update the host and run `cake-chrome-host install`. |
| Project MCP server unavailable | Healthy and deferred servers stay quiet. The panel shows one warning per unavailable server with its bounded safe reason and optional hint, and offers **Reconnect** only when the current owner advertises it. No auto reconnect, hint execution, OAuth, browser open, turn pause, or replay occurs. |
| Project MCP reconnect rejected or stale | A failed reconnect keeps the warning visible for an explicit retry. A rejection or stale owner shows fixed safe guidance and never retries automatically; the host rejects a stale owner token before it can reach a replacement owner. Before dispatch it rechecks the owner workspace against the canonical allowlist; a removed or changed path or unreadable allowlist fails closed with `workspace_not_allowed` or `workspaces_unavailable`, retires that owner, and clears its status without a Cake write. Owner retirement or recovery clears the warning. |
| Project MCP owner exit or transport loss | An unexpected owner exit or stdout stream end clears pending state and publishes an empty snapshot promptly, without waiting for a prompt. Reattachment keeps warnings and controls cleared, and a late exit from a retired owner cannot clear a replacement owner. A pending reconnect suspends idle expiry; settlement restores it when no turn is active. |
| Old project MCP owner lacks reconnect | The panel displays available failure status and explains external repair plus starting a new session or restarting the Cake session; page mode is unchanged. |
| Private env file unsafe | Prompts, sessions, and replay fail with the same fixed `environment_unavailable` message; no Cake process starts. The parser detail (path, line, mode, variable name) stays in the host log and `doctor`, never values. The panel shows **Open Settings** → Environment and a copyable `cake-chrome-host doctor`; Settings reports the file as unsafe with the doctor remediation. |
| Provider credential missing | Missing-credential detection runs host-side from Cake's `Environment variable 'NAME' is not set` pattern. The fixed safe error points to `cake-chrome-host doctor` for the exact `env set` command without the variable name; `host.log` and `doctor` keep the full error and command. The next prompt uses the file without a daemon restart. Settings → Environment reports the credential as missing without a name. |
| Invalid client message | The daemon returns fixed `invalid_json` or `invalid_message` text; parser and validation detail stays in the host log. |
| Diagnostics busy | The daemon rejects a probe with fixed `busy` while a turn or replay is active; Settings shows a stop-and-retry message and leaves prompt handling unchanged. |
| Diagnostics Cake missing | Settings → Environment reports Cake as unavailable and leaves prompts available so a page question still produces Cake's own startup error. |
| Cake missing | `cake.Start` fails; `turn.failed` has a fixed safe error while the path and `CAKE_BIN` detail stay in the host log and `doctor`. |
| Cake exits before `task_start` | `turn.failed` has a fixed safe error; the bounded stderr tail stays in the host log. |
| Provider failure after `task_start` | Cake's `task_complete` `is_error` failure becomes a fixed safe `turn.completed` error; raw error detail stays in the host log and the subtype remains in the event. |
| Legacy history has raw error detail | On load the daemon logs the unrecognized detail host-side and replaces it with a generic safe failure before replay and the next rewrite. |
| Native post fails or host rejects before acceptance | The optimistic question stays visible as `failed` or `rejected` with **Retry**, **Edit**, and **Dismiss**; the composer stays intact, Stop and the timer stay closed, and the host error still shows its safe guidance. |
| Disconnect or reset before acceptance | A disconnected pending question becomes `unconfirmed`; no auto-resend happens. Replayed acceptance promotes the same bubble. A replay with no acceptance marks it `failed` for explicit retry, while a `reset` that dropped evidence keeps it `unconfirmed` until dismissal or a new session. |
| Turn fails after acceptance | `turn.failed` and `is_error` `turn.completed` stay normal sent turns with no recovery controls or composer restoration. |
| Panel closes mid-turn | The daemon and Cake continue; a new panel replays from its saved sequence, including the typed question from `turn.accepted.prompt`, and reconciles Stop/Send and current ids from the `state` snapshot without clearing the replayed transcript. |
| Daemon dies | The shim disconnects; the panel reconnects and auto-starts a new daemon, which loads the persisted history and replays by sequence. An unfinished turn is closed with `turn.failed` and the reconnect snapshot is idle. |
| History missing or trimmed | The daemon sends `reset`; the panel clears the transcript and continues from the retained range. A local question without a replayed acceptance stays `unconfirmed` with no auto-resend until dismissed or a new session starts. |
| History file unsafe or unreadable | The daemon fails to start and names `history.jsonl`; fix or remove the file. A corrupt or partial suffix is discarded instead. |
| Session list unavailable | The panel shows the fixed `sessions_unavailable` message with **Retry**, a copyable `cake-chrome-host doctor`, and collapsed safe detail; raw child stderr stays in the host log and page and project prompts still work. |
| Session not in workspace | The daemon rejects the replay with `session_not_found` and fixed safe text; no Cake child starts. The panel offers **Retry** for the History drawer and keeps the detail collapsed. |
| Cake replay fails | The panel receives `session.replay.failed` with a fixed safe error and keeps the partial transcript; raw `replay_error`/stderr stays in the host log, the error offers **Retry** for History, and the next prompt still works. |
| Daemon dies mid-replay | The new daemon appends `session.replay.failed` for the unclosed hydration, so the panel can leave the loading state. |
| Slow client | Its bounded outbound queue closes; it reconnects and replays by sequence. |

## Roadmap

- **P1 (in progress)**: host-managed workspace allowlist, project mode, the
  tool authority, durable event replay, session-picker hydration through
  `cake replay`, and panel-side GUI diagnostics are implemented. Doctor covers
  extension ID, native manifests, and the full CLI environment; the Settings
  Environment section covers host, Cake, private env-file, page/project model,
  and credential source.
- **P2**: prompt image attachments. Persistent `cake serve --stdio` owners,
  follow-up reuse, compaction progress, and one MCP handshake are implemented.
- **P3**: browser tools with their own reviewed action policy. The proposed
  browser action authorization design above is awaiting review; browser actions
  remain disabled.

Page mode does not expose tools. Project mode exposes Cake's normal tools, so
the allowlist, explicit selection, visible authority, and Cake's trust decision,
sandbox, hooks, and configured gates are the boundary. Do not turn page mode
into a tool-using mode by removing `--no-tools`.
