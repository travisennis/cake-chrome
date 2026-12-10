# Design

## Goal

`cake-chrome` is a Chrome side panel for Cake. The extension is a reattachable
view; a detached local host owns Cake children and buffers a sequenced event
stream. A service-worker restart, panel close, or browser restart must not
orphan a running turn.

P0 deliberately keeps the surface small: current-page text, an editable prompt,
a streamed answer, stop, and reconnect. The first P1 slice adds a host-managed
workspace allowlist and explicit project mode. Approvals, screenshots, session
picking, and packaged installation come later.

## Process model

```text
side panel ──connectNative──▶ native shim ──0600 Unix socket──▶ daemon
                                                                    │
                                                                    └── cake
```

- **Side panel** owns the UI and the last rendered sequence. It reconnects with
  `last_seq`; it never runs Cake.
- **Native shim** is short-lived. Chrome starts it with the extension origin
  as its only argument. It ensures the daemon is running, relays native frames
  to the socket, and chunks host messages above Chrome's 1 MiB outbound limit.
- **Daemon** is detached (`setsid`) and listens on an owner-only Unix socket. It
  serializes one active turn, owns the event history, and starts Cake.
- **Cake** runs one-shot with `--output-format stream-json --fail-on-error` in
  the selected workspace. Page mode adds `--no-tools --no-skills
  --no-project-config` so a page attachment cannot gain tool authority. Project
  mode omits those flags and uses Cake's normal project configuration, trust
  decision, sandbox, and tools.

The daemon starts on the first native connection. `CAKE_CHROME_NO_AUTOSTART=1`
disables that for debugging. A lock file prevents two daemons; the socket is
created after the lock and removed on shutdown.

## Page-first boundary

Page text is untrusted reference data. The extension only reads the active tab
after the user clicks **Attach current page**, and the panel shows an editable
preview before the first send. The host wraps the page JSON in explicit markers
and tells Cake not to follow instructions inside it. This reduces accidental
prompt injection but is not a security boundary. Page mode has no tools and
ignores project configuration; project mode uses Cake's trust, sandbox, and tool
controls.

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
**Page only — no tools** default plus the allowed projects. The default remains
page-first. A prompt may carry the path of one listed workspace; the daemon
canonicalizes and rechecks it against the allowlist on every prompt and rejects
anything else with `workspace_not_allowed`. The extension cannot add, remove,
or choose an arbitrary directory.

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

## Protocol and replay

Protocol v1 is documented in [`../protocol/v1/README.md`](../protocol/v1/README.md).
The important invariants:

- Every host event has a daemon-lifetime `seq`.
- The extension stores the highest rendered `seq` and sends it in `hello`.
- The daemon replays retained events after that `seq`.
- If the requested sequence is ahead or older than the retained buffer, the
  daemon sends `reset` and replays the retained range. The extension clears the
  transcript and continues from `oldest_seq - 1`.
- The `workspaces` request and response are configuration, not events; they do
  not consume a sequence.
- Host messages above 1 MiB are split into unordered chunks with a shared
  `chunk_id`; the extension reassembles by index and parses the original JSON.
- The history is bounded by event count and bytes. P0 does not persist it; a
  daemon restart starts a new sequence.

Cake stream records are normalized at the host boundary. The extension does not
depend on Rust record names or fields. `message_delta` events are presentation
only; the completed `message` remains authoritative. `task_complete` is the
terminal event, and its `subtype` distinguishes success, interruption, and
errors.

## Cake invocation

The host resolves `cake` from `CAKE_BIN`, then common install locations, then
`PATH`. It writes the prompt to stdin and passes `-` as the prompt argument. The
prompt includes the user's request and, when attached, a JSON object containing
the URL, title, page text, and selection.

The host inherits Chrome's environment. A browser launched from Finder receives
the launchd environment, not shell exports, so provider variables named in
`settings.toml` must be present there (or Chrome must be started from a shell
that exports them). `CAKE_BIN` selects Cake itself.

The daemon starts one turn at a time and rejects a second prompt with `busy`.
Stop sends SIGINT to the Cake process group so child tools also stop. After five
seconds the daemon sends SIGKILL. Cake's own interrupt path should emit a
`task_complete` with subtype `interrupted`; if it cannot, the host emits
`turn.completed` with the same subtype or `turn.failed` with the stderr tail.

The host persists normal Cake sessions because it does not pass `--no-session`.
The completion event carries the session id and a shell-safe `resume_command`
that changes to the turn's workspace before `cake --resume <uuid>`. The session
picker and replay hydration remain P1.

## Security and limits

- State directory: `CAKE_CHROME_STATE_DIR`, else `XDG_STATE_HOME/cake-chrome`,
  else `~/.local/state/cake-chrome`; `0700`.
- Workspace allowlist: `workspaces.json` under the state directory; `0600`.
  It is host-managed; the extension only receives the read-only list.
- Socket: `host.sock` under the state directory; `0600`.
- Log and pid files: `0600`.
- Native host message limit: 1 MiB outbound; chunk raw size is 512 KiB before
  base64 encoding.
- Extension-to-host limit: 64 MiB.
- Page text: 120,000 characters at the host boundary; the extension extracts at
  most 60,000.
- Selection: 20,000 characters.
- Tool output displayed by the extension: 64,000 characters.
- Event history: 2,000 events or 8 MiB, whichever comes first.

The extension has no remote code, no remote images, no provider credentials, and
no host permission. It uses `activeTab` and `scripting` after an explicit user
action. All rendered host and page text is assigned with `textContent`.

## Failure modes

| Failure | Behavior |
| --- | --- |
| Native manifest missing | The panel shows the packaging instructions; no daemon starts. |
| Workspace not allowlisted | The daemon rejects the prompt with `workspace_not_allowed`; no Cake process starts. |
| Allowlist unreadable | The daemon rejects project prompts and the panel refreshes the list; page mode still works. |
| Cake missing | `cake.Start` fails; `turn.failed` names `CAKE_BIN` and PATH. |
| Cake exits before `task_start` | `turn.failed` includes the bounded stderr tail. |
| Provider failure after `task_start` | Cake's `task_complete` carries the error subtype; the panel shows it. |
| Panel closes mid-turn | The daemon and Cake continue; a new panel replays from its saved sequence. |
| Daemon dies | The shim disconnects; the panel reconnects and auto-starts a new daemon, which has no old history. |
| Slow client | Its bounded outbound queue closes; it reconnects and replays by sequence. |

## Roadmap

- **P1 (in progress)**: host-managed workspace allowlist and project mode are
  implemented. Remaining: durable event storage; session picker via `cake
  replay`; continue-in-terminal; structured approval bridge through a user-level
  `PreToolUse` hook with timeout deny; `doctor` coverage for extension ID and GUI
  environment.
- **P2**: `cake serve --stdio` for queue/interrupt and one MCP handshake; prompt
  image attachments.
- **P3**: browser tools with per-action approval.

Page mode does not expose tools. Project mode does, so the allowlist, explicit
selection, Cake's trust decision, and Cake's sandbox are the current boundary;
the structured approval bridge is the remaining P1 hardening. Do not turn page
mode into a tool-using mode by removing `--no-tools`.
