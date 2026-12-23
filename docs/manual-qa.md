# Manual QA

CI covers the host and extension with fake Cake, `just install-qa` covers the
offline install path, and `just smoke` / `just smoke-installed` cover the
repeatable options, layout, error, copy, attachment, page-question, scrolling,
Stop, history, and project-policy flow. This checklist covers the parts that need
a real Chrome UI: lifecycle recovery, workspace/tool authority, migration from
the retired approval bridge, and the native-messaging install boundary.

Use a disposable Chrome profile and temporary state/config directories. Never
load a development build into a desktop profile.

## Prerequisites

```sh
just build
just install                    # ~/bin/cake-chrome-host
just smoke-installed            # real model; Chrome for Testing
```

For the manual browser flow, `just dev-chrome` builds the extension and host,
writes the profile-local native manifest, and launches a dedicated Chrome
profile with an isolated state directory. Load `dist/extension` unpacked on the
first run, then reuse that profile. The manifest lives at:

```text
.dev-chrome/profile/NativeMessagingHosts/com.travisennis.cake_chrome.json
```

Its `allowed_origins` must name the exact extension ID Chrome shows. The page
question needs the provider environment Cake names in `settings.toml`; Chrome
launched from Finder does not inherit shell exports. Store each value in the
host-owned private environment file so the GUI path does not depend on the
terminal:

```sh
printf '%s' "$OPENCODE_ZEN_API_TOKEN" | \
  cake-chrome-host env set OPENCODE_ZEN_API_TOKEN
cake-chrome-host env list
```

The file is `<state>/env`, written `0600`, read before every turn, and never
exposed to the extension. A file value overrides the same inherited name. All
other checks can use a fake Cake and spend no model quota.

For project checks:

```sh
cake-chrome-host workspace add /path/to/disposable/project --name qa
```

Use a temporary `CAKE_CHROME_STATE_DIR` and `XDG_CONFIG_HOME` when you do not
want the checks to touch the desktop installation.

## Matrix

| ID | Check | Procedure | Pass criteria |
| --- | --- | --- | --- |
| 1 | Page attach | Open the fixture page, click the Cake toolbar icon, click **Attach page** in the composer, review the dialog, then **Use page**. | The panel reads nothing before the click. The dialog shows the page title and URL, an editable text area, the character count, and the fixture phrase. **Use page** closes it and shows the compact attachment chip; Cancel leaves nothing attached. |
| 2 | Page question | Attach the fixture and ask for the verification phrase. | The answer includes the phrase, the turn ends with a session footer showing **Done**, the short session id, and a copyable resume command. This is the only check that needs a model. |
| 3 | Stop / no orphan | Send a long prompt, wait for **Streaming**, then click **Stop**. | The transcript says **Stopped.**, status returns to **Connected**, and `pgrep -P "$(cat <state>/host.pid)"` lists no Cake child. |
| 4 | Panel close/reopen | Close the side panel, then click the toolbar icon again. | The new panel reconnects from its persisted view start and rebuilds the current view's transcript, including each user question from its `turn.accepted` event in order with no duplicate bubbles and with assistant and footer order preserved. Reopening during an active turn also restores **Stop**, disables Send with the running note, shows **Reconnecting to active turn…**, and displays the active question once. A committed attachment set is restored from memory-only session storage when its saved workspace matches the current selection. It can attach the page and answer a new prompt. **New session** clears the view; **Menu → History** can **View** a saved session read-only. |
| 5 | Service-worker restart | Close the panel. Stop `background.js` in `chrome://serviceworker-internals` or with DevTools, then click the toolbar icon. | Chrome restarts the extension service worker; the action still opens the side panel and the panel reaches **Connected**. |
| 6 | Daemon restart | While idle, send `SIGTERM` to the PID in `<state>/host.pid`, or use the panel's daemon debug flow. | The panel goes offline and reconnects; a new daemon PID appears; events missed while disconnected replay from `<state>/history.jsonl`, the sequence continues, and the next prompt works. A turn that finished during the restart replays its terminal event and returns to **Connected**; an active turn is closed with `turn.failed` and the reconnect state is idle. No reset/trim notice appears unless the history was trimmed or removed. |
| 7 | Project authority | Select the disposable project. Before sending, inspect the workspace header and the authority strip. | The badge reads **Project**; the strip reads **Tools on · Cake policy**; the display name and full canonical path are visible; the detail says Cake can edit files and run commands under its policy and Chrome does not prompt per tool. No approval tray exists. |
| 8 | Page authority | Select **Page only** and inspect the strip. | The badge reads **Page only**; the strip reads **No tools · no project config**; the path line is hidden; the detail says page text is untrusted. |
| 9 | Project tool policy | With a fake project Cake, send a prompt that emits one Bash call and output. | The project turn starts without an approval hook, streams the tool call and output, completes, and never renders an approval card or waits for a decision. |
| 10 | Old-host guard | Connect the current panel to a host that advertises only `pages`. Select a project and type a prompt. | The strip reads **Project unavailable · update host**; Send is disabled and its note names `cake-chrome-host`; selecting **Page only** restores send. No project prompt is posted. |
| 11 | Legacy hook migration | Seed `<config>/cake/hooks.json` with an unrelated `PreToolUse` entry plus the tagged Cake Chrome `approval` entry, then run `cake-chrome-host install`. Repeat with a clean config. | The tagged entry is gone, the unrelated hook remains, file mode stays `0600`, and the command reports the removal. A clean install creates no hooks file. |
| 12 | Long path / narrow panel | Add two projects with the same display name and long distinguishable paths. At a 280-320px side-panel width, switch between them. | Each full path is visible and wraps without hover; the two are distinguishable; no horizontal scrollbar appears; the authority text remains readable in dark and light mode. |
| 13 | Workspace rejection | Send a prompt naming a path that is not in `workspaces.json`. | The daemon returns `workspace_not_allowed`; no Cake process starts; the allowlist is unchanged. The panel shows a short message with **Open Settings** → Workspaces, a copyable `workspace list` command, and collapsed detail. The selector normally makes this hard by only offering allowlisted paths. |
| 14 | Uninstall/upgrade | Remove the native manifest and reconnect; restore/reinstall it and reconnect; repeat install and uninstall. | Missing manifest shows the setup card with install/doctor steps, **Open Settings**, **Copy setup commands**, **Retry**, and collapsed detail instead of a long raw error; reinstall reconnects; install is idempotent; uninstall removes this host's manifest and the tagged legacy hook without touching other hooks. `just install-qa` covers the CLI path offline. |
| 15 | Chrome stable | Run `just dev-chrome`, load `dist/extension` unpacked from `chrome://extensions`, and run checks 1, 2, 7, 9, and 12. | Same results as Chrome for Testing. Branded Chrome ignores `--load-extension`; the manual **Load unpacked** path is required. |
| 16 | Chrome for Testing | Run the automated smoke and the full matrix in a disposable profile. | `just smoke-installed` passes, including page question, Stop, project authority, project policy, and no orphan Cake. |
| 17 | Linux / Edge / Brave | Run the same matrix on each target when a machine is available. | Record the browser version and any platform-specific native-manifest path. These are manual-only until runners exist. |
| 18 | GUI provider credential | Launch Chrome from Finder or the Dock, not a shell. Store the provider variable with `cake-chrome-host env set NAME`, then ask a page question. | The answer succeeds without exporting the variable to the shell that launched Chrome. `cake-chrome-host env list` shows the name, not the value; `doctor` reports the file as present. |
| 19 | Markdown answer | Ask for a heading, bold and italic text, a bulleted list, inline code, a fenced code block, a table, and a link. Include a literal `<not-html>` token and a `javascript:` link. | The answer renders headings, lists, code, tables, and safe links; each fenced block has a **Copy** button; raw HTML and the unsafe link appear as text. No remote image is loaded or script executed. |
| 20 | History drawer | Complete a page or project turn, note its session id and resume command, then open **Menu → History**, refresh, and **View** that session. | The drawer is scoped to the selected workspace and opens with date, first prompt, and View; focus starts on the selector or Refresh. The transcript rebuilds from `cake replay` with the stored user/assistant messages and tools, status returns to **Connected**, and the read-only banner shows the matching `cd ... && cake --resume <id>` command with a working copy button. The drawer closes after loading; focus moves to **Start new session**; the composer and page controls are hidden and Send is disabled until **Start new session**. Viewing makes no model call and does not resume the session. |
| 21 | Environment diagnostics | Launch Chrome from Finder or the Dock with a disposable state. Open **Menu → Environment** with no private file, a process-only credential, and a private-file credential. Select page or project mode and press **Check environment**. | Settings reports page/project mode and host, Cake, env-file, model, and credential states. Shell-only and missing credentials warn with the `cake-chrome-host doctor` remediation. No credential name or value appears; the panel does not run diagnostics on startup; **Check environment** updates without a prompt and makes no model call. |
| 22 | New session | Complete a turn, then click **New session** in the header. | The transcript, usage, and session footer clear; the workspace, authority strip, and attached page remain; the memory-only draft remains; the prompt receives focus. The disabled-Send note reads **Type a question first.** Reloading the side panel does not replay the cleared turn. |
| 23 | Workspace persistence | Select a project workspace, close and reopen the side panel, then select **Page only**. | The project workspace and its full authority path survive the reload. Selecting **Page only** starts a clean page-mode view and clears any attached set with a visible notice; the attachment chip is gone. |
| 24 | Settings and workspaces | With a transcript on screen, open **Menu** and click each item. Then open **Menu → Workspaces**, compare the read-only list and current selection with `cake-chrome-host workspace list`, copy a path, refresh, then add a workspace from a terminal and refresh again. | The menu is opaque and stacks above the transcript with full-size item hit targets; **Workspaces** and **About** open the matching Settings section. Settings shows the same names and paths as the CLI, marks the panel's current selection, and provides copyable add/remove/list commands. The path copy button reports **Copied**; Refresh updates the list and an open panel's selector; Settings has no add, remove, or selection controls. |
| 25 | Scroll and copy | Ask for a long answer, scroll the transcript up while it streams, then click **Jump to latest**. Ask for a fenced code block and click its **Copy** button; do the same with a session footer and history resume command. | Scrolling up stops forced autoscroll and reveals **Jump to latest**; the reader position does not jump while tokens continue. Jump returns to the bottom and hides the control. Each copy action reports **Copied** and places the code, resume command, workspace path, or setup command on the clipboard. |
| 26 | Actionable errors and offline setup | Remove the native manifest and reopen the panel, then restore it and reconnect. Send a prompt with a path outside `workspaces.json`. | Offline shows the setup card with install/doctor steps, **Open Settings**, **Copy setup commands**, **Retry**, and collapsed technical detail. The workspace rejection shows a short message, **Open Settings** → Workspaces, a copyable `workspace list` command, and the daemon text collapsed under **Technical detail**. Settings shows its own offline callout and setup steps. |
| 27 | Accessibility and layout | Keyboard-only pass at a ~320-pixel side-panel width with dark mode and reduced motion. Tab through the header, authority strip, composer, dialogs, and history; screen-reader-check a streaming turn. | Focus rings are visible, icon-only buttons have names, dialogs restore focus, the transcript is keyboard-scrollable, and no horizontal scrollbar appears. The full workspace path is readable text, not color or hover. Dark colors and reduced motion apply. Streaming tokens are not announced; only state changes such as working, stopped, and complete are spoken. |
| 28 | Attachment lifetime | Attach and edit a page in page mode; click **New session**; close and reopen the side panel; then switch to a project and back to **Page only**. | **New session** keeps the chip and draft. Reopening in the same mode restores the chip from `chrome.storage.session`; a draft saved for a different workspace is discarded with a notice. A workspace or page/project switch with an attached set clears the chip immediately and shows a notice. No page text appears in `chrome.storage.local` or host history; a browser restart clears the session draft. |
| 29 | Follow-up conversation | Complete a page or project turn, then ask a follow-up that references the prior answer. Repeat after **New session**, a workspace switch, and a page/project mode change. | The follow-up uses the prior answer and the footer keeps the same session id. **New session**, a workspace switch, and a mode change each start a fresh session with a new id and no prior context. History stays read-only. |
| 30 | Reconnect mid-operation | With a fake Cake that pauses before `task_start` and again before completion, send a prompt and reopen the panel after **turn.accepted** and again after **turn.started**. Repeat while a saved-session replay is still loading. | The reconnecting panel gets the active turn or replay snapshot after the replayed events. Stop is visible and Send is disabled with the running note; status says **Reconnecting to active turn…** or **Reconnecting to active replay…**. The active question appears once from its `turn.accepted` event (a locally retained bubble for the same `request_id` is not duplicated), the live turn or replay continues, and a terminal event during the reconnect leaves one sent bubble with normal controls. History reconnect keeps the existing messages and banner and does not clear them. |
| 31 | Error redaction | With a fake Cake and synthetic credential names and values, exercise an unsafe private `env` file, a missing credential, Cake stderr/parser failure, a `task_complete` error, a session-list error, a replay failure, and malformed client JSON/message. Inspect the panel, `history.jsonl`, `host.log`, and `doctor`. | Extension responses, event errors, persisted history, and reconnect replay show only fixed safe messages; no credential name or value, path, mode, line, stderr, parser text, or replay detail enters the extension. `host.log` and `doctor` retain the raw detail and exact `env set` command; `stopped by user` remains intact. |
| 32 | Question recovery | With a fake Cake or a failing native port, send a question, type a newer draft, reject or fail the post, disconnect/reconnect with and without a replay match, and reset history. Use **Retry**, **Edit**, **Dismiss**, and **New session**; then fail a turn after acceptance. | The optimistic question shows **Sending…** and only matching `turn.accepted` promotes it and clears the composer when the draft is unchanged; a newer draft and attachment chip stay intact. Stop and the timer stay closed until acceptance, and Send stays disabled with a reason while pending or unconfirmed. Rejected, failed, and unconfirmed bubbles keep **Retry**, **Edit**, and **Dismiss** visible. Retry sends the stored prompt and attachment snapshot with a new request id on the same bubble; Edit restores them only when the composer is empty or unchanged, without writing page data to storage. Reconnect acceptance adds no second prompt, a no-match replay allows explicit retry, and a reset-dropped question stays unconfirmed without auto-resend until dismissed or a new session. Post-acceptance failures remain normal sent turns. |
| 33 | Multi-window scoping | Open two Chrome windows with the side panel open in each. Select different workspaces (page vs project is fine), send a prompt in window A, then interact in window B. Close and reopen each panel and run History replay in one window. | Window B shows **Cake is running in another window.**, disables Send and Retry, and cannot Stop window A's turn; its own transcript, workspace selection, and history view stay unchanged. Reopening each panel restores that window's workspace, transcript view, and attachment draft independently. Events and replayed history stay scoped to their window while `seq` remains global. After window A finishes, window B can send. |
| 34 | Project link attach | Select the disposable project, click **Attach link** on a fixture page and review the dialog, then send; repeat with **Attach pages…** and two tabs. | Page mode behavior is unchanged. The dialog shows only URL and title fields, and the chip uses link labels. The project prompt carries only URLs and titles; no page text or selection appears in the payload, session storage, or host history. A host without `project-links` shows update guidance for project attaches while page mode still reads page content. |

## Automated coverage

| Command | Covers |
| --- | --- |
| `just ci` | Formatting, vet, host tests, extension checks, build, version, and offline install QA. Extension checks include Markdown escaping, safe-link, and formatting tests; shared native-client hello, chunk-reassembly, disconnect, and post-disconnect tests; pure attachment-draft tests for workspace-scoped restore and bounded pages; panel tests for draft restore, New session retention, workspace/mode clearing, follow-up session isolation, per-window conversation IDs and storage, remote-busy isolation, live prompt deduplication, reopened question/answer ordering, reset and old-host replay, question recovery (failed posts, host rejection correlation, composer clearing with newer drafts, duplicate-send blocking, disconnect/reconnect acceptance, no-match retry, reset-dropped unconfirmed items, in-memory retry/edit attachment snapshots, and post-acceptance failures), compaction progress/results and cancellation, New session host requests with old-host fallback, idle owner session restoration, and reconnect state snapshot reconciliation (stale ignore, Stop/Send, replay banner, message preservation); and pure view-state tests for new sessions, workspace switches, history entry, reset, conversation filtering, remote-busy gates, send gating, pending submission gates, composer clearing, retry/edit availability, state freshness, near-bottom scrolling, and error guidance. Host tests cover private env parsing, `0600` enforcement, merge precedence, delivery to Cake, legacy approval-variable stripping, accepted prompt replay and restart persistence without page data, prompt byte bounds, durable history across daemon restart, corrupt-tail recovery, bounded compaction, interrupted-turn and interrupted-replay recovery, session listing and replay hydration, persistent serve-owner reuse and follow-up session isolation, workspace/mode/environment retirement, idle retirement and UUID resume, New session host retirement, owner failure recovery, Stop keeping the owner, serve ready validation and policy-preserving one-shot fallback, compaction progress/result and interruption events, replay rejection outside the workspace, replay failure events, busy serialization, per-conversation event broadcast and replay filtering, busy-state snapshots for other windows, stop scoping, reconnect snapshots for idle owners/accepted/started turns and active replays, terminal events around attach, trimmed-history reset state, pre-accept idle state, pinned stream-json schema/hash and fixture validation, serve-control dispatch separate from stream records, legacy hook removal and preservation, GUI diagnostics (page/project model, credential source, unsafe env file, and no credential name/value leakage), fixed safe request and event errors with host-log detail, legacy history error normalization, and no credential name/value leakage from errors or `doctor`. Fake Cake; no model calls. |
| `just integration` | Deterministic Chrome for Testing suite with fake Cake: no model calls. The fake Cake speaks the persistent `serve --stdio` protocol and records each synthetic turn for policy/session assertions. Covers page attachment and terminal handoff, fresh sessions and resume, page/project isolation across workspace/mode changes, rejected drafts (Edit/Retry), safe error surfaces, redaction across history/logs/storage/Cake records, history restore and read-only replay, reconnect during a slow turn, daemon restart sequence continuation, multiple windows and remote busy, and the picker matrix (optional-permission deny/allow, window/all-windows scope, groups, restricted/discarded/duplicate rows, search, 150,000-byte budget and Trim to fit, project link capture). Runs as a separate CI job under Xvfb; not part of `just ci`. |
| `just install-qa` | Native manifest install, clean install without a hooks file, repeat install, legacy approval-hook removal with unrelated-hook preservation, Cellar manifest repair, origin mismatch, stale host, scoped uninstall, repeated uninstall under a temporary HOME. |
| `just smoke` | Real Chrome for Testing menu hit-target and Workspaces/About pointer checks, settings workspace and environment checks, 320-pixel dark/reduced-motion layout, actionable workspace error with copy command and technical detail, workspace-path/setup-command/resume/code copy actions, page attachment preview and chip, page question, Markdown assistant body, reader-position scrolling and **Jump to latest**, New session, Stop, project authority strip, policy-based project tool streaming with no approval tray, read-only history drawer, panel reload with workspace and authority persistence, and no active Cake child. |
| `just smoke-installed` | Same flow against `~/bin/cake-chrome-host`; verifies the installed manifest and daemon. |

## Recorded runs

Recorded runs describe the UI and extension version at the time of the run.

Records through 2026-12-13 predate #035 and describe the retired approval
bridge (cards, allow/deny, timeouts, hook readiness). They are kept as history,
not as current expected behavior. The current matrix above replaces those
approval checks with workspace/tool authority, old-host gating, hook migration,
and long-path layout.

### 2026-12-16 — macOS host daemon and doctor error redaction QA

| Field | Value |
| --- | --- |
| OS | macOS 27.2.1 (arm64) |
| Host | `/Users/travisennis/Projects/cake/cake-chrome/dist/cake-chrome-host` (`dev`) |
| Extension | Not launched; panel guidance mapping is covered by `just ci` |
| Mode | Disposable state directories, real host daemon over Unix socket, deterministic fake Cake, no model calls |

The run drove the built host daemon over its owner-only Unix socket with
synthetic credential names, synthetic values, and synthetic stderr/replay
markers. It inspected live messages, `history.jsonl`, `host.log`, restart
replay, and `cake-chrome-host doctor --json`. No browser or model calls ran.

| Check | Result | Detail |
| --- | --- | --- |
| Malformed and unsafe env files | Pass | Prompt, sessions, and replay returned the same fixed `environment_unavailable` message; no synthetic name, value, path, line, or mode entered the extension and no Cake process started. `host.log` kept the parser/mode detail without the value. |
| Missing credential live, persisted, and restart replay | Pass | Live `turn.failed`, `history.jsonl`, and restart replay used the fixed credential message pointing to `doctor`; `host.log` retained the variable name, raw stderr, and exact `env set` command. |
| `task_complete` error and interrupt literal | Pass | A `task_complete` credential error became the fixed safe message host-side; an interrupted turn kept `stopped by user`. |
| Parser/stderr and start failures | Pass | Invalid stream JSON plus stderr and an unusable Cake binary produced fixed safe `turn.failed` errors; raw parser, stderr, and path detail stayed in `host.log`. |
| Session list and replay failures | Pass | List and replay requests returned fixed `sessions_unavailable` / `session.replay.failed` messages; raw child stderr and `replay_error` detail stayed in `host.log` and history stayed clean. |
| Workspace and protocol errors | Pass | Malformed JSON/message, unlisted workspace, and broken allowlist returned fixed safe responses; raw validation and path detail stayed in `host.log`, and the connection remained usable. |
| Doctor detail and no values | Pass | Doctor reported the malformed env-file name/line and exact `env set` command host-side without the synthetic credential value. |

7 checks, 0 failures. Results: `.smoke/qa-010/result.json`. The run covered
the host, daemon, and doctor surfaces with a fake Cake and made no model calls;
the panel guidance mapping remains covered by `just ci`.

### 2026-12-16 — question recovery panel QA

| Field | Value |
| --- | --- |
| OS | macOS 27.2.1 (arm64) |
| Extension | `extension/panel.js` and `extension/view-state.js` (`dev`) |
| Mode | Real extension modules with a deterministic fake native host and fake Cake event stream; no browser launched, no model calls |

The run loaded the real panel modules with a fake native port and exercised
failed posts, host rejection correlation, composer preservation, duplicate-send
blocking, reconnect replay acceptance, no-match retry, reset-dropped
evidence, in-memory attachment snapshots, and post-acceptance failures.

| Check | Result | Detail |
| --- | --- | --- |
| Failed post, retry, and acceptance | Pass | The failed optimistic bubble kept **Retry**/**Edit**, composer intact, and Stop/timer closed; Retry reused the bubble with a new request id; matching `turn.accepted` promoted it and cleared the unchanged composer. |
| Rejection isolation and newer draft | Pass | A `busy` rejection marked only the matching pending question; another connection's Stop and timer stayed visible, newer drafts were preserved, and duplicate Send was ignored while pending. |
| Disconnect replay acceptance | Pass | Disconnect marked the item `unconfirmed`; reconnect's replayed acceptance promoted the same bubble without a second prompt or auto-resend and cleared the unchanged composer. |
| No-match retry and reset dismissal | Pass | Replay reaching `hello.latest_seq` with no match enabled explicit retry; a reset that dropped evidence kept `unconfirmed` with Retry disabled until Dismiss, with no auto-resend. |
| Edit attachment snapshot, memory only | Pass | Edit restored the rejected prompt and attached page from panel memory only; no page data was written to session storage; a newer draft blocked Edit while Retry still used the stored attachment snapshot. |
| Post-acceptance failure | Pass | `turn.failed` after acceptance left a normal sent bubble with no Retry/Edit and an already cleared composer. |

6 checks, 0 failures. Results: `.smoke/qa-012/result.json`. This is the
no-model fake-host/fake-Cake run for row 32's automated portion; no desktop
Chrome run was recorded for that row.

### 2026-12-15 — macOS desktop Chrome rows 4 and 30 reopen QA

| Field | Value |
| --- | --- |
| OS | macOS 27.2.1 (arm64) |
| Browser | Google Chrome 159.0.8154.59 |
| Host | `/Users/travisennis/Projects/cake/cake-chrome/dist/cake-chrome-host` (`dev`) |
| Extension | `gaddbngefogempjehahjimdphmedijnb` |
| Mode | Desktop Chrome stable, disposable profile/state/config, LaunchServices helper, deterministic fake Cake |

The run used the real extension, host, native manifest, and desktop Chrome,
loaded through the DevTools `Extensions.loadUnpacked` development path in a
disposable profile. A deterministic fake Cake paused before `task_start` and
again before completion for row 30 and paused a saved-session `cake replay`
after its first message. The fake never called a model.

| Check | Result | Detail |
| --- | --- | --- |
| Row 4 initial state | Pass | Page-only mode reached Connected with the expected empty transcript placeholder. |
| Row 4 live turns | Pass | Two live turns produced user, assistant, and Done footer entries in order. |
| Row 4 close/reopen transcript | Pass | Reopening rebuilt both questions once from `turn.accepted` in order with their answers and Done footers; the persisted view start was unchanged. |
| Row 4 attachment restore | Pass | The edited fixture attachment set restored from `chrome.storage.session` after reopen, then reattached the page and answered a new prompt; page text, title, and markers stayed out of `chrome.storage.local` and host history. |
| Row 4 New session | Pass | New session cleared the transcript, persisted the latest view start, and remained empty after reopen. |
| Rows 4 and 30 saved-session replay reconnect | Pass | View paused after the first replay message; reopen showed **Reconnecting to active replay…**, kept the saved question and read-only banner, and completion added the answer and resume command. A later reopen rebuilt the read-only view with one question, one answer, and the banner. |
| Row 30 active-turn reconnect | Pass | With fake Cake paused before `task_start` and before completion, reopening after `turn.accepted` and after `turn.started` showed **Reconnecting to active turn…**, restored Stop, disabled Send with the running note, and displayed the active question once (and the partial answer once). Releasing completion during the reconnect left one sent bubble, one answer, one Done footer, and normal controls. |

7 checks, 0 failures. Results: `.smoke/qa-008/run/result.json`. The run made
no model calls; the fixture page and all turns used the deterministic fake
Cake.

### 2026-12-14 — macOS desktop Chrome multi-page picker

| Field | Value |
| --- | --- |
| OS | macOS 27.2.1 (arm64) |
| Browser | Google Chrome 159.0.8154.58 |
| Host | `.smoke/qa-039/release/cake-chrome-host` (`cake-chrome-host 0.2.0`; release tarball SHA-256 `73cf8d7d…`) |
| Extension | `gaddbngefogempjehahjimdphmedijnb` v0.2.0; 0.2.0 release code, code digest `1b04079e…` |
| Mode | Desktop Chrome stable, disposable profile/state/config, native manifest, deterministic fake Cake, no model calls |

The run used the 0.2.0 release host and the 0.2.0 release extension bytes from
the release tarball. Chrome loaded a test copy of the release extension whose
optional `tabGroups` and HTTP(S) host declarations were promoted to required
permissions; every other extension file was byte-identical to the release
package. This keeps the picker executable without a native permission prompt,
which is outside Chrome's CDP page surface. The denied-request branch was
exercised by injecting a false `chrome.permissions.request` result. The Chrome
Web Store listing currently resolves to an empty-title/draft page, so no
store-installed run was possible; that gap is follow-up #040.

| Check | Result | Detail |
| --- | --- | --- |
| Release identity | Pass | Host reported `cake-chrome-host 0.2.0`; extension reported v0.2.0 and the key-pinned ID; extension code digest matched the release package. |
| Desktop Chrome and native messaging | Pass | Google Chrome 159.0.8154.58 launched through LaunchServices; the panel reached **Connected** through the profile-local native manifest and the release host. |
| Optional permission denial | Pass | The panel showed **Chrome did not grant access to tab titles and groups. Attach page still works.**; the picker did not open. |
| Single-page path after denial | Pass | **Attach page** still opened the active-tab preview with `Picker Base`, its URL, the fixture marker, and a 31-character count. |
| No read before Read | Pass | The picker showed 15 rows with the active tab selected. `executeScript` count stayed 0 and no captured dialog or attachment chip appeared. |
| This window and checked subset | Pass | Default scope was this window, with the second-window tabs absent. Selecting only `Picker One` and `Picker Two` produced exactly two cards and two extraction calls. |
| All windows | Pass | Switching scope to all windows showed three window/group sections; `Picker One` plus `Window Two A` produced two cards across windows. |
| Tab group | Pass | A real tab group named `QA Group` was created; **Select group** selected 2 / 10 and produced two cards with the group source badge. |
| Restricted and discarded tabs | Pass | The Chrome Web Store and the extension settings tab were disabled with their reasons; a discarded tab was disabled with **Discarded tab** and did not fail the picker. |
| Closed tab | Pass | Closing a selected tab before **Read 1 page** still opened the preview with the healthy page; the failures block read `Not read: Closed Tab (No tab with id: …)` and the meta counted one unread tab. |
| Cancel batch | Pass | Selecting three large tabs, clicking **Read**, then **Cancel reading** left `Reading cancelled. No pages were kept.`, no captured dialog, and no chip. |
| Budget and trim | Pass | Three 60,000-byte pages showed `180,000 / 150,000 text bytes · over budget`; **Use pages** was disabled. **Trim to fit** clipped the last page by 30,000 characters, enabled the save, and committed exactly 150,000 text bytes. |
| Project reattach | Pass | Switching from the attached page set to the project cleared it with the scope notice; attaching again in project mode committed two pages under the project workspace. |
| Project approval unchanged | Pass | The project fake Cake received the indexed `PAGES JSON` block and its `PreToolUse` hook produced the 0.2.0 approval card; **Allow** completed the turn with **Project approval allowed**. |
| Native optional prompt | Not run | Chrome's native extension permission prompt cannot be clicked through the CDP page surface. The grant path used the test manifest; the denial branch used an injected false result. Follow-up #040 covers a manual click-through. |
| Web Store-installed package | Not run | The Web Store listing is not live (empty-title/draft page). Follow-up #040 installs the approved package and repeats the picker smoke. |

14 recorded checks passed, 0 failed, and 2 external gaps were recorded with
follow-up #040. Results: `.smoke/qa-039/run/result.json`. The run made no model
calls; the fake Cake is deterministic and no page turn was sent.

### 2026-12-13 — macOS desktop Chrome attachment lifetime

| Field | Value |
| --- | --- |
| OS | macOS 27.2.1 (arm64) |
| Browser | Google Chrome 159.0.8154.58 |
| Host | `/Users/travisennis/Projects/cake/cake-chrome/dist/cake-chrome-host` (`dev`) |
| Extension | `gaddbngefogempjehahjimdphmedijnb` |
| Mode | Desktop Chrome stable, disposable profile/state/config, LaunchServices helper, deterministic fake Cake |

The run used the real extension, host, native manifest, and desktop Chrome. The
extension was loaded through the DevTools `Extensions.loadUnpacked` development
path in a disposable profile. The fixture page was titled `Cake Chrome Row28`;
the page text was edited to add a unique marker before **Use page**. A
deterministic fake Cake received one page turn, so no model quota was spent.

| Check | Result | Detail |
| --- | --- | --- |
| Initial attach and edit | Pass | Page-only mode attached the fixture, appended a marker to the page text, and **Use page** showed the chip. The session draft carried workspace `""` and the edited marker. |
| New session retention | Pass | **New session** cleared the transcript to the page-only empty state; the chip stayed visible, and the preview still contained the edited marker and draft. |
| Persistence boundary | Pass | The fake Cake prompt contained the `PAGE JSON` block and edited marker. `history.jsonl` contained the turn events and fake answer but no page marker; `chrome.storage.local` contained the workspace selection but no page marker. |
| Panel reopen | Pass | Closing and reopening the same page-mode panel restored the chip and edited page text from `chrome.storage.session`. |
| Workspace and mode switch | Pass | Selecting the allowed project cleared the chip immediately, showed **Attachments cleared because the workspace or mode changed. Attach again in the new mode.**, and removed the session draft. Returning to **Page only** kept the chip hidden and did not restore a draft. |
| Cross-workspace draft | Pass | A page-mode draft reopened with the saved workspace set to the project showed **Attachments cleared because the panel reopened in a different workspace or mode.**, hid the chip, and removed the draft. |
| Browser restart | Pass | A same-profile desktop Chrome restart left `chrome.storage.session` empty: no chip, no draft, no page marker in `chrome.storage.local`, and no page marker in host history. |

9 checks, 0 failures. Results: `.smoke/row28/result.json`. This is the desktop
Chrome stable row 28 run; the extension was loaded through the development
DevTools path rather than a manual **Load unpacked** click-through.

### 2026-12-11 — macOS panel shell, options page, and history drawer

| Field | Value |
| --- | --- |
| OS | macOS (arm64) |
| Browser | Google Chrome for Testing 160.0.8195.19 |
| Host | `/Users/travisennis/Projects/cake/cake-chrome/dist/cake-chrome-host` (`dev`) |
| Extension | `gaddbngefogempjehahjimdphmedijnb` |
| Mode | Dist host, disposable profile/state, fake project Cake |

| Check | Result | Detail |
| --- | --- | --- |
| Panel shell | Pass | No diagnostics, sessions, or page cards above the transcript; the transcript scrolled independently and the composer stayed at the bottom. The side panel rendered at a 360-CSS-pixel width in dark mode. |
| Settings workspaces | Pass | **Menu → Workspaces** opened the options tab; the read-only list included the smoke project. Refresh added a second workspace and updated the open panel selector without changing the allowlist from the extension. |
| Settings environment | Pass | Page-only check reported Host, Private env file, Cake, Cake version, Model, and Credential as OK. No credential name or value appeared, and the panel did not run diagnostics on startup. |
| Page attach | Pass | **Attach page** opened the dialog with the title, URL, editable 144-character text, and count. **Use page** closed it and showed the chip; the chip reopened the preview, and **Remove page** cleared it. |
| Page question | Pass | Answer included `Cake walnut-orbit-42`; Markdown body and copyable session footer rendered. |
| Stop | Pass | **Stopped.**; no active Cake child remained under the smoke daemon. |
| History drawer | Pass | **Menu → History** listed the project session `55555555`; View loaded it read-only, closed the drawer, hid the compose dock, and **Start new session** restored the composer and advanced the view cursor. |
| Project approval | Pass | Fake project Cake produced one Bash card; **Allow once** completed the turn. |
| Panel reload | Pass | Project workspace and empty new session survived a side-panel reload. |

The real model ran only for the page question; the project turn used the fake
project Cake. `just smoke` passed repeatedly with the options, attachment,
history, and reload checks.

The original automated settings-workspaces check clicked menu items through DOM
events, which bypassed hit testing. A later manual test found the popup behind
the transcript for the lower items. The topbar now stacks above the app shell
and smoke hit-tests every menu item before dispatching pointer clicks to
**Workspaces** and **About**.

### 2026-12-11 — macOS panel polish, copy actions, and scrolling

| Field | Value |
| --- | --- |
| OS | macOS (arm64) |
| Browser | Google Chrome for Testing 160.0.8195.19 |
| Host | `/Users/travisennis/Projects/cake/cake-chrome/dist/cake-chrome-host` (`dev`) |
| Extension | `gaddbngefogempjehahjimdphmedijnb` |
| Mode | Dist host, disposable profile/state, fake project Cake |

| Check | Result | Detail |
| --- | --- | --- |
| Panel shell | Pass | The transcript had no live-region attribute, the polite announcer existed, the disabled Send explained **Type a question first.**, and Jump to latest was hidden at the bottom. |
| Narrow/dark/reduced motion | Pass | At 320px in dark mode with `prefers-reduced-motion: reduce`, computed colors changed to the dark palette, transitions collapsed to `1e-05s`, and there was no horizontal overflow. |
| Copy actions | Pass | Workspace path, setup commands, resume command, history resume command, and a generated code block all reported **Copied**. |
| Actionable error | Pass | A synthetic unallowlisted workspace prompt produced `This workspace is not in the host allowlist.`, **Open Settings** with the Workspaces target, a copyable `cake-chrome-host workspace list`, and `workspace_not_allowed` under **Technical detail**. |
| Scrolling | Pass | A streaming long answer was scrolled to the top; forced autoscroll stopped, **Jump to latest** appeared, and clicking it returned to the bottom and hid the control. |
| Pending approval | Pass | The project approval card stayed fully inside the viewport above the composer after the transcript was scrolled away. |
| Page attach/focus | Pass | The dialog focused the page text; **Use page** closed it, showed the chip, and restored focus to the chip. |
| History/focus | Pass | History loaded read-only, closed the drawer, moved focus to **Start new session**, and the banner command copied. |
| Page question | Pass | Answer `Cake walnut-orbit-42`; Markdown body and copyable footer rendered. |
| Stop/project/panel reload | Pass | **Stopped.**, no active Cake child, allow-once completed, and the workspace/empty session survived a panel reload. |

The real model ran only for the page question; the project turn used the fake
project Cake. `just smoke` passed with the new layout, error, copy, scrolling,
and approval-visibility assertions. `just smoke-installed` and the full manual
matrix were not rerun for this record.

### 2026-12-10 — macOS Chrome for Testing

| Field | Value |
| --- | --- |
| OS | macOS 27.2.1 (arm64) |
| Browser | Google Chrome for Testing 160.0.8195.19 |
| Host | `/Users/travisennis/bin/cake-chrome-host` (`dev`) |
| Extension | `pbmjjcgpdndponmanngommecopioaboc` |
| Mode | Installed host, disposable profile/state/config, fake Cake for the matrix |

| Check | Result | Detail |
| --- | --- | --- |
| Page attach | Pass | Title/URL and 67-character fixture preview. |
| Page question | Pass | Answer included `walnut-orbit-42`. |
| Stop / no orphan | Pass | **Stopped.**; daemon had no Cake child. |
| Panel close/reopen | Pass | Reopened, reattached, and answered a new prompt. |
| Service-worker restart | Pass | Worker target restarted; panel connected. |
| Daemon restart | Pass | PID changed; panel reconnected to the new daemon. |
| Allow once | Pass | **Allowed once.**; project turn completed. |
| Deny | Pass | **Denied.**; project turn completed. |
| Approval timeout | Pass | No answer for 45s; card and turn denied. |
| Stop during approval | Pass | Card denied; **Stopped.**; no Cake child. |
| Multiple pending approvals | Pass | Two cards; allow and deny resolved independently. |
| Hook missing | Pass | Rejected before Cake; page mode still answered. |
| Hook stale | Pass | Rejected before Cake; current hook restored. |
| Workspace rejection | Pass | Unallowlisted path rejected before Cake. |
| Manifest uninstall/reinstall | Pass | Offline state, then reconnect after restore. |

The matrix used a temporary fake Cake under `.smoke/qa` so it spent no model
quota. `just smoke-installed` was run separately against the real model and
passed: page answer `Cake walnut-orbit-42`, `Stop: Stopped.`, project approval
`allowed`, and daemon 6815 had no active Cake child.

### 2026-12-10 — macOS Chrome stable

| Field | Value |
| --- | --- |
| OS | macOS 27.2.1 (arm64) |
| Browser | Google Chrome 158.0.8127.108 |
| Host | `/Users/travisennis/bin/cake-chrome-host` (`dev`) |
| Extension | `pbmjjcgpdndponmanngommecopioaboc` |

Chrome stable passed page attach, page question, allow once, and deny through
a disposable profile and the same installed host. The extension was loaded with
the DevTools `Extensions.loadUnpacked` development path; a manual run should use
**Load unpacked** from `chrome://extensions`.

### 2026-12-10 — macOS private GUI environment

| Field | Value |
| --- | --- |
| OS | macOS 27.2.1 (arm64) |
| Browser | Google Chrome for Testing 160.0.8195.19 |
| Host | `/Users/travisennis/bin/cake-chrome-host` (`dev`, new env-file build) |
| Extension | `pbmjjcgpdndponmanngommecopioaboc` |
| Mode | LaunchServices helper, disposable profile/state, fake Cake |

The disposable state held `FAKE_QA_KEY=from-private-file` in the host's `env`
file, written `0600`; the value was not exported to the shell or Chrome
environment. The fake Cake exited with status 3 unless that variable reached
its process. All 15 matrix checks passed, including page question, Stop,
service-worker and daemon restarts, approvals, hooks, workspace rejection, and
manifest reinstall. Results: `.smoke/qa-env/qa-results-cft.json`. This run
spent no model quota.

### 2026-12-10 — macOS Chrome for Testing Markdown run

| Field | Value |
| --- | --- |
| OS | macOS 27.2.1 (arm64) |
| Browser | Google Chrome for Testing 160.0.8195.19 |
| Host | `/Users/travisennis/bin/cake-chrome-host` (`dev`) |
| Extension | `pbmjjcgpdndponmanngommecopioaboc` |
| Mode | Disposable profile/state/config, deterministic fake Cake |

The disposable QA driver added a Markdown answer to the page-mode flow and
checked the rendered DOM, not just the source text. The answer contained a
heading, bold and italic text, a bulleted list, inline and fenced code, a table,
a safe link, a literal `<not-html>` token, and a `javascript:` link. All 16
checks passed with 0 failures, including `markdown.render`:

```text
PASS markdown.render: h1, strong, em, 2 list items, inline/block code,
table, safe link; raw HTML and unsafe link stayed text
```

Results: `.smoke/qa/qa-results-cft.json`. The run used the real extension,
host, native messaging, and Chrome, and spent no model quota.

### 2026-12-11 — macOS desktop Chrome session picker

| Field | Value |
| --- | --- |
| OS | macOS 27.2.1 (arm64) |
| Browser | Google Chrome 159.0.8154.58 |
| Host | `dist/cake-chrome-host` (`dev`) |
| Extension | `pbmjjcgpdndponmanngommecopioaboc` |
| Mode | Desktop Chrome stable, disposable profile/state/config, real Cake |

The session-picker run used `dist/cake-chrome-host`, a disposable
`/tmp/cake-chrome-sp-state`, and the real extension, native manifest, and
desktop Chrome. One page turn asked Cake for a unique token; the run then
refreshed the Sessions card and loaded that session through the panel.

| Check | Result | Detail |
| --- | --- | --- |
| Session picker (row 20) | Pass | Page attach read 133 characters. The turn returned the exact token and session `bc86986e-7586-4e86-bbdb-248b67184c9a`. The Sessions card listed the session; **Load** rebuilt the stored user prompt (including the attached-page wrapper) and assistant token, returned to **Connected**, and showed the exact turn command `cd '/tmp/cake-chrome-sp-state/page-workspace' && cake --resume 'bc86986e-7586-4e86-bbdb-248b67184c9a'`. |

The session file stayed byte-identical during replay (7,450 bytes, SHA-256
`c216fd24…`), `cake sessions list` returned the same one session before and
after, the history gained `session.replay.started`, two `session.message`
events, and `session.replay.completed` but no new `turn.started`, and the
daemon had no Cake child after completion. The replay made no model call. The
one live page turn used the configured model; this page-only turn had no tool
calls, so tool-call replay remains covered by the fake-Cake host suite.
Results: `.smoke/session-picker-qa/session-picker-result.json`.

### 2026-12-11 — macOS Chrome for Testing GUI diagnostics

| Field | Value |
| --- | --- |
| OS | macOS 27.2.1 (arm64) |
| Browser | Google Chrome for Testing 160.0.8195.19 |
| Host | `dist/cake-chrome-host` (`dev`) |
| Extension | `pbmjjcgpdndponmanngommecopioaboc` |
| Mode | Disposable profile/state/config, deterministic fake Cake, no model calls |

The panel's **Environment** card ran on connect and after workspace changes.
The page-only check used a private env file with one fake credential and
reported `Page-only environment: OK`; the credential row said it was available
from the private environment file. No credential name or value appeared in the
Environment card. Selecting the project workspace reported
`Project environment: OK` with the approval hook installed. Uninstalling the
hook and pressing **Check** changed the summary to
`Project environment: Needs attention` and the approval row to "requires the
approval hook"; reinstalling and refreshing restored OK. The page-only state was
restored before the rest of the matrix. This run did not exercise the shell-only
or missing credential states; the separate credential-states run below covers
both.

| Check | Result | Detail |
| --- | --- | --- |
| Environment diagnostics (row 21) | Partial | Page-only and project checks, private-file credential, approval missing/restored, refresh, and no credential name/value in the card passed. Shell-only and missing credential states were not exercised in this run; the credential-states run below covers them. |

17 checks, 0 failures. Results:
`.smoke/diagnostics-qa/qa-results-cft.json`. The run used the real extension,
host, native messaging, and Chrome with a deterministic fake Cake; it spent no
model quota.

### 2026-12-11 — macOS Chrome for Testing credential states

| Field | Value |
| --- | --- |
| OS | macOS 27.2.1 (arm64) |
| Browser | Google Chrome for Testing 160.0.8195.19 |
| Host | `dist/cake-chrome-host` (`dev`) |
| Extension | `pbmjjcgpdndponmanngommecopioaboc` |
| Mode | Disposable profile/state/config, deterministic fake Cake, no model calls |

This run closed the row 21 gap left by the diagnostics run above. The same
temporary QA app bundle launched Chrome for Testing outside the Cake sandbox.
The page-only Environment card was checked with a private env file, with the
file removed, and after relaunching Chrome with `FAKE_QA_KEY` in the process
environment but no private file. The panel reported
`Page-only environment: OK` for the private-file state and
`Page-only environment: Warning` for both warning states. The missing state
named both sources and offered `cake-chrome-host doctor`; the process-only
state added the Finder-launch inheritance warning and the same remediation. No
credential name or value appeared in any card state.

| Check | Result | Detail |
| --- | --- | --- |
| Private env file (row 21) | Pass | Credential reported as available from the private environment file; the file check reported one value; no name or value leaked. |
| Missing credential (row 21) | Pass | With the private file removed, the credential row reported missing from both sources and the doctor remediation; no name or value leaked. |
| Shell-only credential (row 21) | Pass | Chrome relaunched with the variable in its process environment and no private file; the credential row reported process-only, the Finder-launch warning, and the doctor remediation; no name or value leaked. |

3 checks, 0 failures. Results:
`.smoke/diagnostics-qa/qa-results-credentials.json`. The run used the real
extension, host, native messaging, and Chrome with a deterministic fake Cake;
it spent no model quota. Row 21 now passes across this run and the diagnostics
run above.

### Not run in these records

Linux, Edge, Brave, and the Chrome Beta/Dev/Canary channels were not run. The
Chrome stable run covered the four UI checks above, not the full lifecycle and
approval matrix. Markdown row 19 passed the separate Chrome for Testing run
above. A visual check in desktop Chrome stable on 2026-12-10, after reloading
the unpacked extension, showed the Markdown answer rendered as formatted HTML;
that was a user report, not a scripted run, and did not exercise every item in
row 19. Session picker row 20 has fake-Cake host coverage and a desktop-Chrome
stable run on 2026-12-11 above; no Chrome for Testing session-picker run was
recorded. Environment diagnostics row 21 passed the browser portion across two
Chrome for Testing runs (page/project, private-file credential, approval
missing/restored, and the shell-only and missing credential states); no desktop
Chrome run was recorded for that row. Rows 25-27 have automated Chrome for
Testing coverage for scrolling, copy actions, error mapping, layout, focus
restoration, and the non-live transcript; no manual screen-reader pass or
desktop-browser run was recorded for those rows. Rows 4 and 30 now have a
desktop Chrome stable run above; row 28 has a desktop Chrome stable run above.
Row 32 has fake-Cake panel and view-state coverage and the no-model QA record
above; no desktop Chrome run was recorded for it.
