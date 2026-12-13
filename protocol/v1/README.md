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
workspace path 4,096; workspace name 120. Approval fields: approval id 128; tool name 128;
call id 128; tool input 32,000; reason 4,000. The JSON schema records the
per-field maxima; the host enforces them as bytes and also enforces the
aggregate limits.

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
{"v":1,"type":"approval","approval_id":"approval-1","decision":"allow"}
```

The panel sends `allow` or `deny` for a pending project-mode approval. The host
rejects a decision that is no longer pending. The host also enforces the
declared timeout and sends a sequenced `approval.resolved` event with decision
`timeout`.

```json
{"v":1,"type":"approval.request","token":"...","turn_id":"turn-1","call_id":"call-1","tool_name":"Bash","tool_input":"{\"command\":\"go test ./...\"}"}
```

`approval.request` is the internal Cake `PreToolUse` hook protocol. The hook
connects directly to the daemon and sends this message **before** `hello`; the
daemon does not attach the connection to the event stream. `token` is a random
per-turn value inherited from the project-mode Cake process. A missing or stale
token is rejected. Extension clients cannot use this message.

```json
{"v":1,"type":"ping","request_id":"ping-1"}
```

## Host to extension

```json
{"v":1,"type":"hello","protocol_version":1,"daemon_version":"0.1.0","capabilities":["pages"],"latest_seq":42}
```

`latest_seq` is the newest event sequence at attach time. Events with sequence
numbers greater than the extension's `last_seq` follow, then live events.
`capabilities` is optional. This host advertises `pages`; an extension must
treat a missing list or a missing `pages` entry as unsupported and keep the
single-page path. Unknown capabilities are ignored.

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
`cake-version`, `env-file`, `model`, `credential`, and (in project mode)
`approval`; status is `ok`, `warn`, or `fail`. `summary`, `detail`, and `action`
are bounded to 2,000 characters. Actions are operator instructions, not secret
data. A malformed private environment file is reported without the variable name
that caused the parse error; the host log keeps the detail.

```json
{"v":1,"type":"approval.pending","events":[{"type":"approval.request","turn_id":"turn-1","approval_id":"approval-1","tool_name":"Bash","tool_input":"{\"command\":\"go test ./...\"}","expires_at":"2026-12-10T18:30:45Z","timeout_ms":45000}]}
```

After replay, the host sends the approvals that are still pending so a
reconnected panel can re-enable their cards. This message is not sequenced.

```json
{"v":1,"type":"approval.response","approval_id":"approval-1","decision":"allow","reason":"Approved in Cake Chrome"}
```

`approval.response` goes only to an internal approval hook connection. Cake's
hook runner converts it to the hook decision JSON. A timeout is sent to the hook
as `deny`; the panel receives a sequenced `approval.resolved` event with
decision `timeout`.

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
{"v":1,"type":"error","request_id":"req-1","code":"busy","message":"a turn is already running"}
```

Errors are not turn events and do not consume a sequence. Codes currently
include `invalid_json`, `invalid_message`, `hello_required`, `already_attached`,
`busy`, `no_active_turn`, `turn_mismatch`, `request_mismatch`,
`workspace_not_allowed`, `workspaces_unavailable`, `sessions_unavailable`,
`session_not_found`, `environment_unavailable`, `approval_unavailable`,
`approval_unauthorized`, `approval_mismatch`, `approval_limit`, and
`approval_expired`. A project prompt is rejected with `approval_unavailable`
before `turn.accepted` when the tagged `PreToolUse` hook is missing, unreadable,
or points at a different host binary. A prompt is rejected with
`environment_unavailable` before `turn.accepted` when the private environment
file is malformed, unreadable, or not owner-only. In both cases no Cake process
starts. `sessions_unavailable` means Cake could not list sessions for the
workspace; `session_not_found` means the requested id was not in that list.

## Events

| Type | Required fields | Meaning |
| --- | --- | --- |
| `turn.accepted` | `turn_id`, `request_id`, `workspace` | The host accepted a prompt and is starting Cake. `mode` is `page` or `project`. |
| `turn.started` | `turn_id`, `session_id` | Cake emitted `task_start`; `model` and `model_config` may be present. |
| `assistant.delta` | `turn_id`, `text` | Incremental assistant text. `item_id` correlates the eventual message. |
| `assistant.message` | `turn_id` | Completed assistant text. It replaces accumulated deltas. |
| `assistant.aborted` | `turn_id` | Retract the partial item named by `item_id`, or the active item. |
| `tool.call` | `turn_id`, `call_id`, `name` | Cake requested a tool. `arguments` is the raw JSON string. |
| `tool.output` | `turn_id`, `call_id` | Tool result, capped at 64,000 characters. |
| `usage` | `turn_id`, `total_tokens` | Main-agent attempt usage; context fields are optional. |
| `approval.request` | `turn_id`, `approval_id`, `tool_name`, `expires_at` | Project-mode tool approval. `tool_input` is bounded JSON text; `timeout_ms` and `call_id` may be present. |
| `approval.resolved` | `turn_id`, `approval_id`, `decision` | Approval outcome: `allow`, `deny`, or `timeout`. `reason` may be present. |
| `turn.completed` | `turn_id`, `subtype` | Terminal Cake outcome. `is_error`, `result`, `error`, `resume_command`, counts, denials, and the session id may be present. |
| `turn.failed` | `turn_id`, `error` | The host could not run Cake or Cake exited without a terminal record. |
| `session.replay.started` | `session_id`, `workspace`, `mode` | A session picker load began. The extension clears the transcript; `resume_command` may be present. |
| `session.message` | `session_id`, `role` | One stored user or assistant message. `text` is bounded; raw prompt context and reasoning are omitted. |
| `session.tool_call` | `session_id`, `call_id`, `name` | One stored tool call. `arguments` is the raw bounded JSON text. |
| `session.tool_output` | `session_id`, `call_id` | One stored tool result, bounded like live tool output. |
| `session.replay.completed` | `session_id` | The stored transcript finished loading. `resume_command` may be present. |
| `session.replay.failed` | `session_id`, `error` | Cake replay failed or the host restarted mid-hydration. |

`task_complete.usage` remains the aggregate. `usage` events are per-attempt and
exist only to show context pressure. Session replay events are sequenced and
persisted like turn events, so an attached panel can deduplicate and reconnect
by `seq`.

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
