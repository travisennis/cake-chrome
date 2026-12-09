# Design

## Goal

`cake-chrome` is a Chrome side panel for Cake. The extension is a reattachable
view; a detached local host owns Cake children and buffers a sequenced event
stream. A service-worker restart, panel close, or browser restart must not
orphan a running turn.

P0 deliberately keeps the surface small: current-page text, an editable prompt,
a streamed answer, stop, and reconnect. Approvals, project mode, screenshots,
session picking, and packaged installation come later.

## P0 process model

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
  serializes one active page turn, owns the event history, and starts Cake.
- **Cake** runs one-shot with `--output-format stream-json --fail-on-error` in
  the page workspace. P0 adds `--no-tools --no-skills --no-project-config` so a
  page attachment cannot gain tool authority.

The daemon starts on the first native connection. `CAKE_CHROME_NO_AUTOSTART=1`
disables that for debugging. A lock file prevents two daemons; the socket is
created after the lock and removed on shutdown.

## Page-first boundary

Page text is untrusted reference data. The extension only reads the active tab
after the user clicks **Attach current page**, and the panel shows an editable
preview before the first send. The host wraps the page JSON in explicit markers
and tells Cake not to follow instructions inside it. This reduces accidental
prompt injection but is not a security boundary; the real boundary is that P0
turns have no tools and ignore project configuration.

The dedicated page workspace is under the state directory, not a user's project.
It is intentionally not the place for project mode. A later phase will introduce
a host-managed allowlist and Cake's normal trust, sandbox, and tools.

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

P0 persists normal Cake sessions because the host does not pass `--no-session`.
The completion event carries the session id, and the panel prints the
`cake --resume <uuid>` command that continues it from the page workspace. The
session picker and replay hydration remain P1.

## Security and limits

- State directory: `CAKE_CHROME_STATE_DIR`, else `XDG_STATE_HOME/cake-chrome`,
  else `~/.local/state/cake-chrome`; `0700`.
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
| Cake missing | `cake.Start` fails; `turn.failed` names `CAKE_BIN` and PATH. |
| Cake exits before `task_start` | `turn.failed` includes the bounded stderr tail. |
| Provider failure after `task_start` | Cake's `task_complete` carries the error subtype; the panel shows it. |
| Panel closes mid-turn | The daemon and Cake continue; a new panel replays from its saved sequence. |
| Daemon dies | The shim disconnects; the panel reconnects and auto-starts a new daemon, which has no old history. |
| Slow client | Its bounded outbound queue closes; it reconnects and replays by sequence. |

## Roadmap

- **P1**: host-managed workspace allowlist and project mode; durable event
  storage; session picker via `cake replay`; continue-in-terminal; structured
  approval bridge through a user-level `PreToolUse` hook with timeout deny;
  `doctor` coverage for host, manifests, extension ID, and GUI environment.
- **P2**: `cake serve --stdio` for queue/interrupt and one MCP handshake; prompt
  image attachments.
- **P3**: browser tools with per-action approval.

P0 does not implement approvals because it exposes no tools. Do not add a
tool-using page mode by removing `--no-tools`; that requires the P1 approval
surface.
