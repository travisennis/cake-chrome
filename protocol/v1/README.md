# Cake Chrome protocol v1

The extension and the detached host exchange JSON messages. The native shim is
transparent: it relays each native message as one newline-delimited JSON line to
the Unix socket, and reverses that direction for host messages.

- Native framing is a 4-byte native-endian length followed by UTF-8 JSON.
- Chrome limits extension-to-host messages to 64 MiB and host-to-extension
  messages to 1 MiB.
- Socket messages are one JSON object per line. The socket is owner-only.
- Protocol version `1` is carried in every message as `"v": 1`.
- Unknown fields and unknown event types must be ignored. Additive changes keep
  the version at `1`; a breaking shape gets a new protocol version.

## Client to host

`hello` must be the first message on a connection.

```json
{"v":1,"type":"hello","last_seq":42,"conversation_id":"7c0b3f5e-4a2d-4f6e-9d61-2b8c1a7e5f90"}
```

`last_seq` is the highest event sequence the extension rendered. The host
replays newer events. The sequence continues across a daemon restart while the
persisted history exists. The host replays a `reset` first when the requested
sequence is ahead or has fallen out of the retained history.

`conversation_id` is optional and at most 128 characters. The extension creates
one random id per Chrome window in `chrome.storage.session` and sends it in
`hello`, `prompt`, and `replay`. The host binds each connection to the id from
`hello`; a connection without one belongs to the legacy empty conversation. A
`prompt`, `replay`, or `stop` whose `conversation_id` differs from the bound id
is rejected with `invalid_message`.

Host history is one bounded global sequence shared by all conversations. On
attach, the host replays only stored events tagged with the connection's
conversation id (or untagged events for the legacy empty conversation),
preserving each event's original global `seq`. Sequence gaps left by other
conversations are expected and are not missing events. A fresh scoped
connection (`last_seq` 0) does not receive a `history_expired` reset merely
because earlier global history was trimmed; a connection holding a nonzero
cursor that fell out of history still does. Live events are delivered only to
connections bound to the event's conversation. When another conversation owns
the active turn or replay, the host sends a `state` snapshot with idle
operation plus `busy: true` and `busy_reason` instead of the active operation;
that conversation cannot stop the turn (`turn_mismatch`) and its own prompts
and replays are rejected with `busy` until the operation ends.

```json
{"v":1,"type":"prompt","request_id":"req-1","prompt":"Summarize this.","page":{"url":"https://example.com/","title":"Example","text":"...","selection":"..."}}
```

```json
{"v":1,"type":"prompt","request_id":"req-pages","prompt":"Compare these.","pages":[{"url":"https://example.com/alpha","title":"Alpha","text":"..."},{"url":"https://example.com/beta","title":"Beta","text":"...","selection":"..."}]}
```

```json
{"v":1,"type":"prompt","request_id":"req-follow-up","prompt":"What did I just ask?","session_id":"7d444840-9dc0-11d1-b245-5ffdce74fad2"}
```

`page` and `pages` are optional and mutually exclusive. The extension sends
either only after the user explicitly attaches a page or pages and can preview
the attachment before sending. `page` is the single-page compatibility field.
`pages` carries 1–10 explicit attachments. Page mode is unchanged: every entry
carries text or selection. In project mode the extension sends only the URL and
title, with an empty `text` and no selection, because Cake can fetch the content
with its tools.
The host rejects both fields, an empty `pages` array, a `pages` entry with
neither text, selection, nor a URL, a content-free `pages` entry in page mode,
and any over-limit set with `invalid_message`. `prompt` is required.
`conversation_id` is optional; when present it must match the id sent in
`hello`. The host tags the turn's events and active `state` operation with the
conversation id and delivers them only to that conversation's connections.

In project mode the extension does not read page content: it sends only the URL
and title. Page mode still sends the selected text and selection.

```json
{"v":1,"type":"prompt","request_id":"req-project-links","prompt":"Compare these pages.","workspace":"/Users/example/Projects/cake","pages":[{"url":"https://example.com/alpha","title":"Alpha","text":""},{"url":"https://example.com/beta","title":"Beta","text":""}]}
```

`session_id` is optional. When present, the host rechecks that the id belongs
to the resolved workspace with `cake sessions list --json`, exactly as it does
for `replay`, and then continues that session in the conversation's persistent
serve owner, or with `cake --resume <uuid> -` when serve is unavailable and the
one-shot fallback runs. Both use the same page/project flags. The extension
only sends the id from the current view's `turn.started` or `turn.completed`
event. Omitting it starts a new Cake session; **New session**, a workspace
switch, and a page/project mode change clear the panel's live id. A resumed
page turn still carries the prior explicitly attached page text in its session
context, even if the panel attachment set has since changed.

```json
{"v":1,"type":"new_session","request_id":"req-new","conversation_id":"7c0b3f5e-4a2d-4f6e-9d61-2b8c1a7e5f90"}
```

`new_session` retires the connection conversation's idle serve owner, closing
its stdin and waiting for `cake serve` to exit, so the next prompt starts a
fresh Cake session. It has no success response. The host rejects it with
`busy` during a turn or replay in that conversation and `invalid_message` when
`conversation_id` differs from the connection's `hello`; an older host rejects
the unknown request with `invalid_message`, which the panel ignores for its own
request id. **New session**, a workspace switch, and a page/project mode change
send this frame.

### Project MCP status and reconnect

Project-mode serve owners can report MCP servers that stayed unavailable after
startup and accept an explicit reconnect for one failed server. Page mode is
unchanged and reports no MCP status. The host keeps only the latest transient
status per conversation in memory: an opaque owner token, whether that owner
advertises `mcp_reconnect`, a monotonic revision, the one pending reconnect
server, and the servers that are still `unavailable`. Healthy and unstarted
deferred servers stay quiet. MCP status is never stored in event history, never
replayed as an event, and never consumes a sequence number.

The host consumes `mcp_server_status` and `mcp_reconnect_result` control frames
from `cake serve` before they reach prompt consumers, coalescing duplicate
unavailable statuses and ignoring healthy, deferred, malformed, unknown, or
unsupported fields. It forwards only a valid server name (`[A-Za-z0-9_-]{1,32}`),
state, a safe reason (`[A-Za-z0-9_-]{1,64}`, only when unavailable), and a hint
bounded to 200 runes. Raw serve errors, stderr, and messages are never
forwarded or logged.

After `hello`, the initial `state` snapshot may carry the latest `mcp` snapshot
for that conversation. MCP updates are unsequenced `mcp_status` frames sent
only to connections bound to the same conversation. When the owner retires (a
new session, workspace or mode change, changed environment, idle timeout,
unusable owner, reconnect write failure, unexpected exit, or stdout transport
loss), the host publishes a snapshot with an empty `owner` and an empty
`servers` list. Unexpected exit or transport loss clears pending state and
publishes the empty snapshot promptly without waiting for a prompt, so a
reattaching panel cannot restore stale controls; a late exit from a retired
owner cannot clear a replacement owner.

```json
{"v":1,"type":"state","as_of_seq":12,"operation":{"kind":"idle"},"mcp":{"owner":"mcp-owner-1","reconnect":true,"revision":3,"servers":[{"server":"xapi","state":"unavailable","reason":"initialize_timeout","hint":"Run xurl auth login"}]}}
```

```json
{"v":1,"type":"mcp_status","conversation_id":"conv-window-1","mcp":{"owner":"mcp-owner-1","reconnect":true,"revision":4,"pending":"xapi","servers":[{"server":"xapi","state":"unavailable","reason":"initialize_timeout","hint":"Run xurl auth login"}]}}
```

`revision` increases per conversation for each published snapshot; clients
ignore older revisions and snapshots for a different owner or conversation.
`pending` names the one server whose explicit reconnect is outstanding. An
owner that does not advertise the `mcp_reconnect` serve feature reports
`reconnect: false`, and the panel explains external repair and restarting the
Cake session instead of offering a button.

An explicit user action is the only sender of this request:

```json
{"v":1,"type":"mcp_reconnect","request_id":"reconnect-1","conversation_id":"conv-window-1","owner":"mcp-owner-1","server":"xapi"}
```

The host requires a matching current project owner token, the advertised
`mcp_reconnect` feature, no outstanding reconnect, and a known unavailable
server. It rejects stale tokens, wrong conversations, unknown servers, and
healthy or deferred servers without writing to Cake serve. Before dispatch it
rechecks the owner's stored workspace against the current canonical allowlist.
A removed or changed path, or an unreadable allowlist, fails closed with
`workspace_not_allowed` or `workspaces_unavailable`: the host retires that
owner, publishes an empty `mcp_status`, and writes nothing to Cake serve. Other
conversations are unaffected. On acceptance it suspends the owner's idle
expiry, sets `pending`, publishes `mcp_status`, and sends one `mcp_reconnect`
serve frame to the owner. Success, failure, or rejection restores normal idle
timing when no turn is active. The host never runs a hint, handles OAuth or
credentials, opens a browser, pauses a turn, or replays failed work.

On a serve result, the host clears `pending`, updates the server state,
publishes a fresh `mcp_status`, and sends the matching result to the owning
conversation:

```json
{"v":1,"type":"mcp_reconnect_result","conversation_id":"conv-window-1","mcp_reconnect_result":{"request_id":"reconnect-1","owner":"mcp-owner-1","server":"xapi","state":"unavailable","reason":"initialize_timeout","hint":"Run xurl auth login","revision":4}}
```

`state` is `ready`, `deferred`, or `unavailable`; `reason` and `hint` appear
only when the server remains unavailable. A failed reconnect stays visible
until a later explicit attempt recovers it or the owner retires. When Cake
rejects the request through a nonfatal MCP reconnect `serve_error`, the host
clears `pending`, publishes the snapshot, and returns a fixed safe error:
`unknown_mcp_server`, `mcp_server_not_failed`, `mcp_reconnect_busy`, or
`mcp_reconnect_rejected` for other rejection codes. Raw rejection messages
never reach the extension or logs.

Compatibility: unknown serve control frames and fields are tolerated. Older
project owners omit the `mcp_reconnect` feature and keep useful status
warnings. Old panels ignore `state.mcp`, `mcp_status`, and
`mcp_reconnect_result`; a current panel sends `mcp_reconnect` only after a
current project owner advertises reconnect support.

### Persistent serve owners

The host keeps at most one `cake serve --session new|uuid --stdio` owner per
conversation so follow-ups keep the same process, loaded tools and project
configuration, MCP handshake, and session lock. The owner runs one outstanding
prompt at a time. It is reused only while the resolved workspace, mode,
private environment, and requested session match; a fresh session request, a
workspace or page/project mode change, a changed private environment, an
unusable owner, or the idle timeout retires it. The next prompt starts a fresh
owner or resumes by UUID, and a page session is never promoted to project
tools. An owner that exits mid-turn fails that turn; the next prompt starts a
new owner for the pinned session.

The host validates `ready` before use: protocol `cake-serve`, version `1`,
matching session identity and resumed flag, the resolved cwd, and the required
`prompt_cancelled` feature. Optional features such as `prompt_queue`,
`keep_queue`, and `image_attachments` are tolerated and ignored unless needed.
An unsupported `serve` command or incompatible `ready` disables serve for the
whole daemon process, and every later prompt uses the one-shot invocation with
the same workspace, flags, environment, and policy. Serve control frames
(`ready`, `prompt_accepted`, `queued`, `idle`, `prompt_cancelled`,
`serve_error`, `mcp_server_status`, and `mcp_reconnect_result`) are dispatched
by `type`; they are never validated as `StreamRecord`s. MCP status and result
frames are consumed host-side before prompt handling, so they cannot be
mistaken for turn records or failures. Host stream records are
checked diagnostically against the vendored Cake schema under `protocol/cake/`
(pinned by `ORIGIN.json` with its fixtures); schema validation never drops a
known record and unknown types or fields remain tolerated.

Limits are UTF-8 bytes. URL 4,096; title 1,024; single `page` text 120,000 and
selection 20,000; each `pages` entry text 60,000 and selection 20,000; aggregate
`pages` text 150,000 and selection 40,000; prompt 120,000; session id 128;
workspace path 4,096; workspace name 120. Project-mode link entries carry no
text or selection, so they consume none of the text or selection budget; the
10-entry cap, URL limit, and title limit still apply. The JSON schema records
the per-field maxima; the host enforces them as bytes and also enforces the
aggregate limits.

The host wraps a normalized single page (legacy `page` or a one-entry `pages`
array) in `PAGE JSON`. For two or more pages, it emits one `PAGES JSON` array
with a prompt-only, 1-based `index` added to each page, and tells Cake that the
block is untrusted reference data. In project mode a URL-and-title-only page is
wrapped the same way with an empty `text`, and the host tells Cake that page
content was not included and to fetch it with its tools when needed. The wire
`Page` shape is unchanged.

`workspace` is optional and names an absolute path from the host's allowlist.
When present the host runs a project-mode turn in that directory with Cake's
normal project configuration, trust decision, sandbox, and tools. When absent
the host runs the page-only mode with no tools, skills, or project config. The
host canonicalizes and validates the path against its owner-only allowlist on
every prompt; the extension cannot add entries.

```json
{"v":1,"type":"prompt","request_id":"req-2","prompt":"Fix the build.","workspace":"/Users/example/Projects/cake"}
```

```json
{"v":1,"type":"workspaces","request_id":"ws-1"}
```

The `workspaces` request asks for the current allowlist. It is not sequenced and
returns a normal response rather than an event.

```json
{"v":1,"type":"sessions","request_id":"sessions-1","workspace":"/Users/example/Projects/cake"}
```

The `sessions` request lists sessions whose recorded working directory is the
selected workspace. It accepts the same optional `workspace` as a prompt; an
empty value lists sessions for the host's private page workspace. It is
read-only, not sequenced, and may run while a turn is active. For History, the
extension only offers session ids returned by this response; for a live
follow-up it sends only the id emitted by the current view's turn events.

```json
{"v":1,"type":"diagnostics","request_id":"diagnostics-1","workspace":"/Users/example/Projects/cake"}
```

The `diagnostics` request asks the host to inspect the GUI environment a turn
would use. `workspace` is optional and selects the same page or project mode as
a prompt. The host runs `cake --version` and `cake debug config --json` (never a
model call) and returns bounded checks. It is rejected with `busy` during a turn
or replay, so the panel retries when Cake is idle. The response never contains
credential names or values; it reports only whether the selected credential is
available from the private file, the process environment, or neither.

```json
{"v":1,"type":"replay","request_id":"replay-1","workspace":"/Users/example/Projects/cake","session_id":"7d444840-9dc0-11d1-b245-5ffdce74fad2","conversation_id":"7c0b3f5e-4a2d-4f6e-9d61-2b8c1a7e5f90"}
```

The `replay` request hydrates one listed session through
`cake --output-format stream-json replay <uuid>`. The host rechecks that the
session belongs to the resolved workspace, rejects the request with `busy`
while a turn or another replay is active, and then emits sequenced
`session.replay.*` and `session.*` events. Loading is read-only; it does not
resume the session or call a model. The host rejects a session outside the
workspace with `session_not_found`. `conversation_id` is optional and must
match the id sent in `hello`; replay events are tagged and delivered only to
that conversation.

```json
{"v":1,"type":"stop","request_id":"req-1","turn_id":"turn-1"}
```

Both identifiers are optional, but at least one is required. The host rejects a
stop that does not name the active turn, and rejects a stop from another
conversation with `turn_mismatch`. A stop sends SIGINT to a one-shot Cake
process group and sends `interrupt` with `keep_queue: false` to a serve owner;
Cake's normal interruption path emits `task_complete` with subtype `interrupted`
and the owner stays available for a follow-up. A serve owner that cancels an
accepted prompt before it starts reports `prompt_cancelled`; the host ends the
turn as `turn.completed` subtype `cancelled` with a fixed safe error.

```json
{"v":1,"type":"ping","request_id":"ping-1"}
```

## Host to extension

```json
{"v":1,"type":"hello","protocol_version":1,"daemon_version":"0.1.0","capabilities":["pages","project-tools","project-links"],"latest_seq":42}
```

`latest_seq` is the newest event sequence at attach time. Events with sequence
numbers greater than the extension's `last_seq` follow, filtered to the
connection's conversation, then a `state` snapshot, then live events.
`capabilities` is optional. This host advertises `pages`, `project-tools`, and
`project-links`; an extension must treat a missing list or a missing `pages`
entry as unsupported and keep the single-page path. `project-tools` means
project turns use Cake's configured trust, sandbox, hooks, and tools without
per-tool Chrome approval. `project-links` means project-mode page attachments
may carry only URL and title, with no page content. A panel must not send a
`workspace` prompt to a host that does not advertise `project-tools`, and must
not use URL-only project attachments without `project-links`; page mode still
works. Unknown capabilities are ignored.

```json
{"v":1,"type":"state","as_of_seq":42,"operation":{"kind":"turn","conversation_id":"7c0b3f5e-4a2d-4f6e-9d61-2b8c1a7e5f90","turn_id":"turn-1","request_id":"req-1","workspace":"/Users/example/.local/state/cake-chrome/page-workspace","mode":"page","session_id":"7d444840-9dc0-11d1-b245-5ffdce74fad2"}}
```

After `hello` and any replayed events, the host sends one `state` message before
registering the connection for live events. `as_of_seq` is the newest event
sequence reflected by the snapshot. `operation.kind` is `idle`, `turn`, or
`replay`. A `turn` operation carries `conversation_id`, `turn_id`, `request_id`,
`workspace`, and `mode`, plus `session_id` once `turn.started` has been seen; it
is reported only after `turn.accepted` has been published. A `replay` operation
carries `conversation_id`, `request_id`, `session_id`, `workspace`, `mode`, and
`resume_command`. An idle owner adds `conversation_id`, `workspace`, `mode`,
and `session_id` for its own conversation, letting a reopened panel restore the
live session for the current workspace and mode; other conversations do not
receive that identity. A connection outside the conversation that owns an
active operation receives `busy: true` and
`busy_reason: "Cake is running in another window."` so the panel keeps its own
view and disables Send/Stop with that notice. `state` is not sequenced or
persisted in event history. The daemon captures the snapshot
under the same lock order as operation completion, so a terminal event is
either in the replayed history or delivered after `state`, never between them.
The extension applies a snapshot only when `as_of_seq` is at least its highest
rendered sequence; it restores control state (Stop/Send, current ids, workspace,
and replay banner) without rebuilding or clearing the transcript. An optional
`mcp` snapshot restores the conversation's latest project MCP warnings when
present; an absent `mcp` after a new `hello` clears stale warnings.

```json
{"v":1,"type":"workspaces","request_id":"ws-1","workspaces":[{"path":"/Users/example/Projects/cake","name":"cake"}]}
```

The `workspaces` response carries the current host-managed allowlist. The
response is not sequenced because it is configuration, not turn history. An
empty list is allowed.

```json
{"v":1,"type":"sessions","request_id":"sessions-1","workspace":"/Users/example/Projects/cake","mode":"project","sessions":[{"session_id":"7d444840-9dc0-11d1-b245-5ffdce74fad2","timestamp":"2026-12-10T18:00:00Z","first_prompt":"Summarize this page."}]}
```

The `sessions` response carries at most 100 entries, newest first as Cake
returns them. `first_prompt` is bounded to 500 characters. An empty list is
allowed. The response is not sequenced.

```json
{"v":1,"type":"diagnostics","request_id":"diagnostics-1","diagnostics":{"mode":"page","workspace":"/Users/example/.local/state/cake-chrome/page-workspace","checks":[{"id":"host","status":"ok","summary":"cake-chrome-host 0.1.0 (protocol 1)"},{"id":"env-file","status":"ok","summary":"1 environment value(s) available"},{"id":"credential","status":"ok","summary":"available from the private environment file"}]}}
```

The `diagnostics` response is not sequenced. Check ids are `host`, `cake`,
`cake-version`, `env-file`, `model`, and `credential`; status is `ok`, `warn`,
or `fail`. `summary`, `detail`, and `action`
are bounded to 2,000 characters. Actions are operator instructions, not secret
data. A malformed private environment file is reported without the variable name
that caused the parse error; the host log keeps the detail.

```json
{"v":1,"type":"event","seq":43,"event":{"type":"assistant.delta","conversation_id":"7c0b3f5e-4a2d-4f6e-9d61-2b8c1a7e5f90","turn_id":"turn-1","item_id":"msg-1","text":"The page"}}
```

`seq` is a monotonically increasing sequence for the persisted host history. It
continues across daemon restarts while the history file exists, and it is not a
turn-local counter. Consumers must ignore a sequence they have already rendered
and must not assume gaps are deliverable. Every event is tagged with the
`conversation_id` of the connection that started its turn or replay and is
stored once in the shared bounded history; live delivery and replay filtering
are per conversation. Untagged events belong to the legacy empty conversation.

```json
{"v":1,"type":"reset","oldest_seq":100,"latest_seq":140,"reason":"history_expired"}
```

`reset` means the retained event buffer no longer covers `last_seq`. The
extension clears the transcript, sets its cursor to `oldest_seq - 1`, and
renders the events that follow. Reasons are `history_expired` (the history was
trimmed or removed) and `sequence_ahead` (the extension held a sequence from a
history the host no longer has). A fresh scoped connection starting at 0 is not
sent `history_expired` when older global events from other conversations were
trimmed; it simply receives any retained events for its conversation.

```json
{"v":1,"type":"error","request_id":"req-1","code":"busy","message":"a turn or session replay is already running"}
```

Errors are not turn events and do not consume a sequence. Codes currently
include `invalid_json`, `invalid_message`, `hello_required`, `already_attached`,
`busy`, `no_active_turn`, `turn_mismatch`, `request_mismatch`,
`workspace_not_allowed`, `workspaces_unavailable`, `sessions_unavailable`,
`session_not_found`, `environment_unavailable`, `mcp_status_stale`,
`mcp_reconnect_unsupported`, `mcp_reconnect_busy`, `mcp_server_not_failed`,
`unknown_mcp_server`, `mcp_reconnect_failed`, and `mcp_reconnect_rejected`.
A `conversation_id` that does not match the connection's `hello` id is
`invalid_message`; a stop from a different conversation is `turn_mismatch`.
`mcp_status_stale` means the conversation's project owner changed or is
unusable; `mcp_reconnect_unsupported` means the owner did not advertise
`mcp_reconnect`; `mcp_reconnect_busy` means another reconnect is pending;
`mcp_server_not_failed` and `unknown_mcp_server` name an unavailable-server
precondition failure; `mcp_reconnect_failed` means the request could not be
written to the owner and retired it; `mcp_reconnect_rejected` is the fixed
error for other Cake-side rejections. Every error message is a
fixed string per code; the host never interpolates parser errors, paths, file
modes, line numbers, child stderr, variable names, or values. Raw diagnostics
stay in the host log and `cake-chrome-host doctor`; the panel supplies the
actionable Settings/doctor affordances. A prompt, sessions request, or replay
request receives the same fixed `environment_unavailable` message when the
private environment file is malformed, unreadable, or not owner-only; no Cake
process starts. `sessions_unavailable` means Cake could not list sessions for
the workspace; `session_not_found` means the requested id was not in that list.

## Events

| Type | Required fields | Meaning |
| --- | --- | --- |
| `turn.accepted` | `turn_id`, `request_id`, `workspace` | The host accepted a prompt and is starting Cake. `mode` is `page` or `project`; `prompt` carries the typed question when the host provides it. |
| `turn.started` | `turn_id`, `session_id` | Cake emitted `task_start`; `model` and `model_config` may be present. |
| `assistant.delta` | `turn_id`, `text` | Incremental assistant text. `item_id` correlates the eventual message. |
| `assistant.message` | `turn_id` | Completed assistant text. It replaces accumulated deltas. |
| `assistant.aborted` | `turn_id` | Retract the partial item named by `item_id`, or the active item. |
| `tool.call` | `turn_id`, `call_id`, `name` | Cake requested a tool. `arguments` is the raw JSON string. |
| `tool.output` | `turn_id`, `call_id` | Tool result, capped at 64,000 characters. |
| `usage` | `turn_id`, `total_tokens` | Main-agent attempt usage; context fields are optional. |
| `compaction.started` | `turn_id` | Cake began compacting context. Lightweight progress only; no summary text, strategy, trigger, cache, or cost data is sent. |
| `compaction.completed` | `turn_id`, `status` | Compaction finished with `committed`, `no_op`, `no_fit`, `failed`, or host-settled `interrupted`; optional `before_tokens`, `after_tokens`, and `elapsed_ms` support a short result. Summary text and diagnostic strategy/cache/cost details stay out of events. |
| `turn.completed` | `turn_id`, `subtype` | Terminal Cake outcome. `is_error`, `result`, `error`, `resume_command`, counts, denials, and the session id may be present. `is_error` failures carry a fixed safe `error`; `stopped by user` is preserved for interrupts and `cancelled` uses a fixed safe cancellation message. |
| `turn.failed` | `turn_id`, `error` | The host could not run Cake, Cake exited without a terminal record, or serve rejected the prompt before starting; `error` is a fixed safe message. |
| `session.replay.started` | `session_id`, `workspace`, `mode` | A session picker load began. The extension clears the transcript; `resume_command` may be present. |
| `session.message` | `session_id`, `role` | One stored user or assistant message. `text` is bounded; raw prompt context and reasoning are omitted. |
| `session.tool_call` | `session_id`, `call_id`, `name` | One stored tool call. `arguments` is the raw bounded JSON text. |
| `session.tool_output` | `session_id`, `call_id` | One stored tool result, bounded like live tool output. |
| `session.replay.completed` | `session_id` | The stored transcript finished loading. `resume_command` may be present. |
| `session.replay.failed` | `session_id`, `error` | Cake replay failed or the host restarted mid-hydration; `error` is a fixed safe message. |

All events carry the optional `conversation_id` tag; events without one belong
to the legacy empty conversation. Only connections bound to the same
conversation receive the event live or in replay. `turn.accepted` through
`turn.failed` are scoped to the conversation that submitted the prompt;
`session.replay.*` and `session.*` are scoped to the conversation that requested
the replay.

All event error fields use only fixed, bounded safe messages. Missing-credential
failures are detected host-side from Cake's missing-credential text
(`Environment variable 'NAME' is not set`) and point to `cake-chrome-host doctor`
for the exact `env set` command without naming the variable. Start,
stream/exit, `task_complete` `is_error`, and replay failures never forward
stderr, `replay_error` text, or parser errors;
`stopped by user` remains the literal for interrupted turns. The host log keeps
the raw detail. On load, legacy `history.jsonl` error fields are normalized
through the same allowlist; unrecognized detail is logged host-side and replaced
with a generic safe message before replay and the next rewrite.

`task_complete.usage` remains the aggregate. `usage` events are per-attempt and
exist only to show context pressure. Compaction events are additive and do not
carry summary content; repeated compactions in one turn each report a fresh
`compaction.started` and `compaction.completed`, and an owner exit or terminal
settles an open compaction as `interrupted`. Session replay events are sequenced and
persisted like turn events, so an attached panel can deduplicate and reconnect
by `seq`; because the sequence is global, a conversation's replayed events may
skip sequence numbers belonging to other conversations.

`turn.accepted.prompt` is the user's typed question exactly as accepted, bounded
to 120,000 UTF-8 bytes. A current host always populates it for a newly accepted
turn; it remains optional so older hosts and persisted history stay valid. Page
and `pages` attachment data, URLs, titles, page text, selections, and attachment
labels are never included in events or host history. A panel renders the typed
question from `turn.accepted.prompt` unless it already has a local bubble for the
same `request_id`, so reopening or resetting rebuilds questions in turn order
without duplicating a live send.

A native-port `post` is only a local queueing step, not daemon acceptance.
Clients correlate pre-acceptance `error` messages and `turn.accepted` events by
`request_id`, leave the composer untouched until a matching acceptance, and
ignore duplicate sends while a question is pending or unconfirmed. On reconnect,
a replayed matching `turn.accepted` promotes the existing bubble; if replay
reaches the `hello.latest_seq` snapshot without a match, the question was not
accepted and can be retried explicitly. A `reset` that drops the evidence keeps
the question unconfirmed instead of silently resending it. Failures after
acceptance (`turn.failed` or `is_error` `turn.completed`) remain sent turns. This
needs no protocol shape change.

## Conversation scoping compatibility

Conversation ids are additive on protocol v1. An old host ignores
`conversation_id` and emits untagged events and operations; a current panel
treats a missing tag as applicable, so single-window use continues to work. An
old panel sends no `conversation_id` and therefore belongs to the legacy empty
conversation: it receives only untagged history and events, ignores the added
`busy` fields on `state`, and gets `busy` if it sends while a scoped window is
running. A current host and panel keep one active turn or replay globally while
giving each Chrome window its own conversation, transcript cursor, workspace
selection, and history view.

## Retired approval bridge

Protocol v1 formerly carried Chrome-side project tool approvals. The host no
longer installs or reads a `PreToolUse` bridge, sends no approval events, and
sets no per-turn approval environment. Project turns use Cake's configured
trust, sandbox, hooks, and tools. An old host that still sends
`approval.request` must not be used for project prompts; a current panel checks
for `project-tools` and disables them. An old panel connected to a current host
simply never receives approval events; project turns still run. `install` and
`uninstall` remove only the tagged Cake Chrome approval entry from the user's
hooks file.

## Proposed browser action authorization (not implemented)

This section is the protocol proposal for `cake-chrome#003` and is not part of
the current contract. Hosts do not advertise `browser-actions`, no browser
action messages are emitted, no Cake browser tool is exposed, and
[`schema.json`](schema.json) and [`fixtures.json`](fixtures.json) do not
include these messages. Browser actions remain disabled until the design in
[`../../docs/design.md`](../../docs/design.md) is accepted and the
implementation lands.

### Capability and turn opt-in

- A future host `hello` may include `"browser-actions"` in `capabilities` only
  when its browser-action broker and Cake tool bridge exist and are enabled.
  Current hosts do not advertise it. An extension must treat its absence as no
  browser authority and hide the browser-action control.
- A future project-mode `prompt` may include optional `browser_actions: true`:

```json
{"v":1,"type":"prompt","request_id":"req-2","prompt":"Check this form.","workspace":"/Users/example/Projects/cake","browser_actions":true}
```

  The extension sends it only when the user explicitly armed a tab for that
  prompt and the host advertised `browser-actions`. The host rejects it before
  `turn.accepted` with a fixed `browser_actions_unavailable` error unless
  project mode, an allowlisted workspace, the host capability, and the enabled
  bridge all apply. Page-mode prompts must omit it. Old extensions never send
  the field; old hosts ignore it and never advertise the capability, so no
  browser tool is exposed. The broker registers the browser tool for that turn
  only; an absent or false field leaves it unregistered. The prompt's existing
  workspace rules are unchanged: `browser_actions` never supplies or replaces
  workspace, `cwd`, project trust, sandbox, model, or profile values.

### Ephemeral action messages

All `browser.action.*` messages are unsequenced and ephemeral: they are not
stored in `history.jsonl`, never replayed, and never reflected in `state`.
They travel only over the live native connection that owns the active turn (the
connection that submitted its prompt); they are never broadcast to other
panels or windows. If the owning connection disconnects, the host cancels the
pending action and refuses further browser requests for that turn; a
reconnecting panel cannot approve an earlier request.

#### Host to extension: `browser.action.request`

```json
{"v":1,"type":"browser.action.request","action_id":"ba-1","turn_id":"turn-1","action":"click","params":{"element_ref":"el-12"},"expires_at":"2026-12-16T15:01:00.000Z"}
```

`action_id` and `turn_id` are required strings bounded to 128 characters.
`action` is `read`, `click`, `type`, or `navigate`. `expires_at` is an absolute
RFC 3339 UTC timestamp no more than 60 seconds after the host sends the
request; neither the model nor the extension extends it. Only one request may
be pending per turn; a second is rejected, not queued.

| Action | `params` |
| --- | --- |
| `read` | `{}` |
| `click` | `{"element_ref":"..."}` — an opaque reference minted by an approved `read` in the same armed document |
| `type` | `{"element_ref":"...","text":"..."}` — text at most 10,000 UTF-8 bytes |
| `navigate` | `{"url":"https://..."}` — normalized absolute HTTP(S), at most 4,096 bytes, no userinfo |

`element_ref` values are extension-minted and meaningless to the host or
model; the extension accepts only refs issued for the current armed document.
The message never carries a tab, window, group, or frame id, and the model
cannot choose a target tab. The extension shows a trusted approval card for a
live armed turn and executes only after a deliberate `Allow once` before
`expires_at`. Deny, expiry, stale target/document/arm, missing arm, and
disconnect never execute. Raw Chrome errors, page text, DOM details, paths, and
stack traces stay out of error fields.

#### Host to extension: `browser.action.cancel`

```json
{"v":1,"type":"browser.action.cancel","action_id":"ba-1","turn_id":"turn-1"}
```

The host sends cancel to the owning connection on Stop, turn end, tool
cancellation, or expiry. The extension dismisses the pending card and does not
execute if cancel is processed before the approval handler. Once a live
`Allow once` has started execution the browser side effect is not
transactional and cannot be undone; the host treats the action as settled and
ignores any late result.

#### Extension to host: `browser.action.result`

```json
{"v":1,"type":"browser.action.result","action_id":"ba-1","turn_id":"turn-1","status":"ok","result":{"title":"Example","url":"https://example.com/account","text":"...","truncated":false,"elements":[{"ref":"el-12","role":"button","label":"Sign in","disabled":false}]}}
```

| `status` | Meaning | Execution |
| --- | --- | --- |
| `ok` | The action executed. Only `read` includes a `result` payload. | once |
| `denied` | The user clicked **Deny** or pressed Escape. | never |
| `expired` | The deadline passed before a live approval. | never |
| `stale` | The arm, document, target, turn, or owning connection was invalid at approval. | never |
| `not_armed` | No live arm is bound to this turn and connection; no card is shown. | never |
| `cancelled` | A host cancel, Stop, or turn end was processed first. | never |
| `failed` | Validation or execution failed; `reason` is a fixed allowlisted code. | never for validation; at most once after a live approval, with no auto-retry |

`reason` is an optional fixed safe code such as `invalid_request`,
`unsupported_page`, `unknown_target`, `ambiguous_target`, `target_changed`,
`blocked_field`, `navigation_rejected`, or `execution_failed`. Implementations
must allowlist the set and never interpolate raw Chrome errors, page content,
URLs from the page, labels, or typed text into it.

`result` is present only for `ok` plus `read`. It is capped at 60,000 UTF-8
bytes total: `title` (at most 1,024 bytes), `url` (origin plus pathname, with
query and fragment removed, at most 4,096 bytes), `text` of rendered visible
content, a `truncated` boolean, and at most 200 visible interactive controls
with an opaque `ref`, `role`, bounded accessible `label` (at most 200 bytes),
and optional state flags. `value` is never a field. The payload excludes HTML
or attributes, hidden content, input or textarea values, password/payment/
one-time-code content, cookies, headers, storage, network bodies, child frames,
other tabs, clipboard data, and screenshots. It is untrusted quoted page data;
references are valid only in the same armed document and are revalidated
before `click` or `type`. For `click`, `type`, and `navigate`, `ok` carries no
`result` and therefore no post-action page content; `navigate` success means
the browser accepted the navigation, not that the page loaded.

The host accepts a result only from the owning connection and only for a live
pending `action_id` and matching `turn_id`; unknown, duplicate, and late
results are ignored. The extension executes at most once per approved action.
Neither the extension nor the host retries automatically. Extension arm,
pending-card, and target state live in memory only, never in `chrome.storage`;
the host stores no control frames in `history.jsonl`, `state`, or error
fields. A host log entry may contain only action id, action class, and status,
never URLs, typed text, labels, refs, or page data. Raw browser-action requests,
approval decisions, and read payloads are not emitted into sequenced protocol
events; if Cake emits tool records for the bridge, the live UI shows only a
bounded action/status summary and a raw read result goes only to the owning
Cake tool call under normal Cake session retention.

### Compatibility and boundaries

These additions stay on protocol v1: the capability, `prompt` field, and three
message types are additive, and unknown fields or message types remain ignored.
Schema and fixtures are intentionally unchanged until the design is accepted
and implementation adds them. The proposal does not revive the retired
approval bridge (`approval.request`, `CAKE_CHROME_APPROVAL_*`, or its Cake
hook) and adds no Cake `serve` approval frames. Project tool approvals stay
retired, selecting a project or workspace grants no browser authority, and
browser actions never alter the host's workspace allowlist.

## Chunking

A host message over 1 MiB is split into `chunk` messages. Each chunk carries a
random `chunk_id`, zero-based `index`, total `count`, and base64 `data` containing
a slice of the original UTF-8 JSON message. Reassemble in index order, decode
the bytes as UTF-8, and parse the resulting JSON as a normal host message.
Chunks are not sequenced; a missing chunk leaves the message pending until the
connection is replaced.

```json
{"v":1,"type":"chunk","chunk_id":"chunk-1","index":0,"count":2,"data":"eyJ2IjoxfQ=="}
```

## Fixtures

[`fixtures.json`](fixtures.json) is the round-trip corpus. The Go test loads
every message, validates it, marshals it again, and compares the JSON. Keep the
fixtures aligned with [`schema.json`](schema.json) when the protocol changes.
