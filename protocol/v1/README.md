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
{"v":1,"type":"hello","last_seq":42}
```

`last_seq` is the highest event sequence the extension rendered. The host
replays newer events. The sequence continues across a daemon restart while the
persisted history exists. The host replays a `reset` first when the requested
sequence is ahead or has fallen out of the retained history.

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
`pages` carries 1–10 explicit attachments. The host rejects both fields, an
empty `pages` array, a `pages` entry with neither text nor a selection, and any
over-limit set with `invalid_message`. `prompt` is required.

`session_id` is optional. When present, the host rechecks that the id belongs
to the resolved workspace with `cake sessions list --json`, exactly as it does
for `replay`, and then runs the turn as `cake --resume <uuid> -` with the same
page/project flags. The extension only sends the id from the current view's
`turn.started` or `turn.completed` event. Omitting it starts a new Cake session;
**New session**, a workspace switch, and a page/project mode change all clear
the panel's live id. A resumed page turn still carries the prior explicitly
attached page text in its session context, even if the panel attachment set has
since changed.

Limits are UTF-8 bytes. URL 4,096; title 1,024; single `page` text 120,000 and
selection 20,000; each `pages` entry text 60,000 and selection 20,000; aggregate
`pages` text 150,000 and selection 40,000; prompt 120,000; session id 128;
workspace path 4,096; workspace name 120. The JSON schema records the per-field
maxima; the host enforces them as bytes and also enforces the aggregate limits.

The host wraps a normalized single page (legacy `page` or a one-entry `pages`
array) in `PAGE JSON`. For two or more pages, it emits one `PAGES JSON` array
with a prompt-only, 1-based `index` added to each page, and tells Cake that the
block is untrusted reference data. The wire `Page` shape is unchanged.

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
{"v":1,"type":"replay","request_id":"replay-1","workspace":"/Users/example/Projects/cake","session_id":"7d444840-9dc0-11d1-b245-5ffdce74fad2"}
```

The `replay` request hydrates one listed session through
`cake --output-format stream-json replay <uuid>`. The host rechecks that the
session belongs to the resolved workspace, rejects the request with `busy`
while a turn or another replay is active, and then emits sequenced
`session.replay.*` and `session.*` events. Loading is read-only; it does not
resume the session or call a model. The host rejects a session outside the
workspace with `session_not_found`.

```json
{"v":1,"type":"stop","request_id":"req-1","turn_id":"turn-1"}
```

Both identifiers are optional, but at least one is required. The host rejects a
stop that does not name the active turn. A stop sends SIGINT to the Cake process
group; Cake's normal interruption path emits `task_complete` with subtype
`interrupted`.

```json
{"v":1,"type":"ping","request_id":"ping-1"}
```

## Host to extension

```json
{"v":1,"type":"hello","protocol_version":1,"daemon_version":"0.1.0","capabilities":["pages","project-tools"],"latest_seq":42}
```

`latest_seq` is the newest event sequence at attach time. Events with sequence
numbers greater than the extension's `last_seq` follow, then a `state` snapshot,
then live events. `capabilities` is optional. This host advertises `pages` and `project-tools`;
an extension must treat a missing list or a missing `pages` entry as unsupported
and keep the single-page path. `project-tools` means project turns use Cake's
configured trust, sandbox, hooks, and tools without per-tool Chrome approval.
A panel must not send a `workspace` prompt to a host that does not advertise
`project-tools`; page mode still works. Unknown capabilities are ignored.

```json
{"v":1,"type":"state","as_of_seq":42,"operation":{"kind":"turn","turn_id":"turn-1","request_id":"req-1","workspace":"/Users/example/.local/state/cake-chrome/page-workspace","mode":"page","session_id":"7d444840-9dc0-11d1-b245-5ffdce74fad2"}}
```

After `hello` and any replayed events, the host sends one `state` message before
registering the connection for live events. `as_of_seq` is the newest event
sequence reflected by the snapshot. `operation.kind` is `idle`, `turn`, or
`replay`. A `turn` operation carries `turn_id`, `request_id`, `workspace`, and
`mode`, plus `session_id` once `turn.started` has been seen; it is reported only
after `turn.accepted` has been published. A `replay` operation carries
`request_id`, `session_id`, `workspace`, `mode`, and `resume_command`. An `idle`
operation has no other fields. `state` is not sequenced or persisted in event
history. The daemon captures the snapshot under the same lock order as operation
completion, so a terminal event is either in the replayed history or delivered
after `state`, never between them. The extension applies a snapshot only when
`as_of_seq` is at least its highest rendered sequence; it restores control state
(Stop/Send, current ids, workspace, and replay banner) without rebuilding or
clearing the transcript.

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
{"v":1,"type":"event","seq":43,"event":{"type":"assistant.delta","turn_id":"turn-1","item_id":"msg-1","text":"The page"}}
```

`seq` is a monotonically increasing sequence for the persisted host history. It
continues across daemon restarts while the history file exists, and it is not a
turn-local counter. Consumers must ignore a sequence they have already rendered
and must not assume gaps are deliverable.

```json
{"v":1,"type":"reset","oldest_seq":100,"latest_seq":140,"reason":"history_expired"}
```

`reset` means the retained event buffer no longer covers `last_seq`. The
extension clears the transcript, sets its cursor to `oldest_seq - 1`, and
renders the events that follow. Reasons are `history_expired` (the history was
trimmed or removed) and `sequence_ahead` (the extension held a sequence from a
history the host no longer has).

```json
{"v":1,"type":"error","request_id":"req-1","code":"busy","message":"a turn or session replay is already running"}
```

Errors are not turn events and do not consume a sequence. Codes currently
include `invalid_json`, `invalid_message`, `hello_required`, `already_attached`,
`busy`, `no_active_turn`, `turn_mismatch`, `request_mismatch`,
`workspace_not_allowed`, `workspaces_unavailable`, `sessions_unavailable`,
`session_not_found`, and `environment_unavailable`. Every error message is a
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
| `turn.completed` | `turn_id`, `subtype` | Terminal Cake outcome. `is_error`, `result`, `error`, `resume_command`, counts, denials, and the session id may be present. `is_error` failures carry a fixed safe `error`; `stopped by user` is preserved for interrupts. |
| `turn.failed` | `turn_id`, `error` | The host could not run Cake or Cake exited without a terminal record; `error` is a fixed safe message. |
| `session.replay.started` | `session_id`, `workspace`, `mode` | A session picker load began. The extension clears the transcript; `resume_command` may be present. |
| `session.message` | `session_id`, `role` | One stored user or assistant message. `text` is bounded; raw prompt context and reasoning are omitted. |
| `session.tool_call` | `session_id`, `call_id`, `name` | One stored tool call. `arguments` is the raw bounded JSON text. |
| `session.tool_output` | `session_id`, `call_id` | One stored tool result, bounded like live tool output. |
| `session.replay.completed` | `session_id` | The stored transcript finished loading. `resume_command` may be present. |
| `session.replay.failed` | `session_id`, `error` | Cake replay failed or the host restarted mid-hydration; `error` is a fixed safe message. |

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
exist only to show context pressure. Session replay events are sequenced and
persisted like turn events, so an attached panel can deduplicate and reconnect
by `seq`.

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
