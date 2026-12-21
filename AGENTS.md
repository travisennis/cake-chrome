# cake-chrome

Chrome MV3 side-panel front end for Cake. The extension is a disposable view; a
detached Go host owns Cake children and the sequenced event stream. Read
`docs/design.md` and `protocol/v1/README.md` before changing the process model,
the wire shape, or the page-first boundary.

## Boundaries

- Page-first is the default. Page text is attached only by an explicit user
  action, previewable, and editable. Never read tabs automatically. In project
  mode, page attachments are URL-and-title links only; do not read or send page
  content. Page mode keeps the full text/selection attachment flow.
- Do not use `sidePanel.setPanelBehavior({openPanelOnActionClick: true})` with
  `activeTab`. Chrome skips the activeTab grant when the action only toggles
  the side panel. Handle `action.onClicked` and call `sidePanel.open` there so
  the action grants access to the page the user invoked it on.
- Chrome starts the native host with the extension origin as its only argument.
  Native mode must accept that origin instead of treating it as a command.
- Page-first turns use Cake's defaults with `--no-tools`, `--no-skills`, and
  `--no-project-config`. Project mode is explicit, restricted to the host's
  canonicalized workspace allowlist, and omits those flags so Cake's normal
  project trust, sandbox, and tools apply. The host never passes
  `--trust-project` or `--sandbox` on the extension's behalf.
- The extension is a view. It has no provider keys, makes no model calls, and
  cannot choose an arbitrary cwd, model, profile, or sandbox. It can only select
  a workspace path supplied by the host allowlist; the daemon rechecks it on
  every prompt.
- Assistant Markdown is rendered by `extension/markdown.js`, a local renderer
  that escapes every text segment and emits only a fixed tag set. Raw HTML is
  text, images are links rather than remote loads, and link hrefs are limited to
  `http`, `https`, and `mailto`. Do not replace it with raw model HTML.
- Provider variables for GUI-launched Chrome belong in the host-owned private
  environment file (`<state>/env`, `0600`). The daemon reads it before every
  turn and it overrides inherited names. The extension never receives its names
  or values. Use `cake-chrome-host env set` so values stay out of shell history.
- Panel diagnostics are host-run and read-only. Use the same page/project mode
  as a prompt, report only bounded check states and remediation, never send
  credential names or values to the extension, never call a model, and reject a
  probe while a turn or replay is active.
- The workspace allowlist is host-managed in `workspaces.json` (`0600`) under
  the state directory. Change it only through `cake-chrome-host workspace`; the
  extension is read-only.
- The session picker is workspace-scoped. List with `cake sessions list --json`
  using the resolved workspace as the child cwd, and hydrate only a session id
  from that response with `cake --output-format stream-json replay <uuid>`. The
  host rechecks membership, serializes replay with turns, maps only stored user
  and assistant messages, tool calls, and tool output into `session.*` events,
  and discards `session_meta`, `prompt_context`, and reasoning so the system
  prompt never reaches the extension. Hydration is read-only; the completion
  command is `cd '<workspace>' && cake --resume '<uuid>'`.
- Project mode uses Cake's configured trust, sandbox, hooks, configured gates,
  and tools; Chrome adds no per-tool approval. The panel must show the selected
  workspace's full canonical path and **Tools on · Cake policy** before sending.
  The `project-tools` capability gates this: a host without it must keep project
  sends disabled and page mode usable. Every Cake environment strips the retired
  `CAKE_CHROME_APPROVAL_*` variables. `install` and `uninstall` remove only the
  recognizable tagged approval-hook entry, preserving unrelated hooks and user
  edits; never create a hooks file on a clean install.
- Never pass `--model`, `--profile`, or `--reasoning-effort` to Cake on the
  user's behalf.
- A slow first page turn is usually model reasoning, not host cold start.
  Before changing the daemon, check the persisted session's
  `task_complete.duration_ms` and
  `usage.output_tokens_details.reasoning_tokens`; Cake's Chat Completions
  stream does not deliver reasoning text, so the header status is the progress
  signal.
- The native host is Unix-only. The socket is `0600` under a `0700` state
  directory; the daemon starts detached and outlives the shim and service
  worker. The daemon records its build in `<state>/daemon.json` (`0600`). The
  shim compares that record before forwarding, stops a daemon from another
  build, and starts the current binary so an upgrade does not leave stale code.
- `cake-chrome-host install` writes one native-messaging manifest for one
  browser and the current host binary. It preserves the launch path it was
  invoked through, including a stable Homebrew symlink, instead of resolving it
  into a Cellar version. It defaults to the key-pinned Chrome Web Store
  extension ID and accepts `--extension-id` for a differently keyed build. It
  validates the exact 32-character ID, writes mode `0644` atomically, and is
  idempotent. The same command removes the retired tagged approval hook and
  stops a stale daemon, so it is the one repair command after an upgrade.
  `uninstall` removes Cake Chrome's manifest for that browser and the same
  legacy hook entry. Run install from the installed host path, not `dist`, so
  the manifest does not pin a build.
  `doctor` derives the extension ID from the manifest `key` when present, or
  from `dist/extension` otherwise (or uses `--extension-id`), and fails on an
  origin mismatch or a host path that is not the current binary. It warns when
  the daemon names another build and points at `cake-chrome-host install` as the
  repair. It also runs
  `cake debug config --json` with page-mode flags and reports the selected model
  and whether its credential is present in the process environment or the
  private env file, never the value. A shell-only credential is a warning; an
  unsafe private env file is a failure.
- Protocol v1 is a compatibility surface. Additive fields are allowed; a
  breaking shape needs a new version and a migration in the extension.
- Command output in the stream may be large. Keep the 1 MiB native outbound
  limit, chunking, and bounded durable event history intact. The history lives
  at `<state>/history.jsonl` (`0600`), continues its sequence across a daemon
  restart, and must stay owner-only and bounded.

## Commands

`justfile` is the authority:

```sh
just hooks
just fmt-check
just vet
just test
just test-race
just extension-check
just check
just build
just ci
just install-qa     # offline manifest QA with a temporary HOME
just dev-chrome     # desktop Chrome dev profile; first run needs Load unpacked
just dev-chrome-test # fake-browser check of the dev-chrome recipe
just doctor
just integration    # deterministic Chrome for Testing suite with fake Cake; separate CI job
just smoke          # real Chrome + model smoke; not run by CI
just smoke-installed # same smoke against ~/bin; not run by CI
just install        # builds into ~/bin; not run by CI

cake-chrome-host daemon stop
cake-chrome-host env set NAME
cake-chrome-host env list [--json]
cake-chrome-host env unset NAME
cake-chrome-host env path
cake-chrome-host workspace list [--json]
cake-chrome-host workspace add <path> [--name NAME]
cake-chrome-host workspace remove <path>
cake-chrome-host install [--extension-id ID] [--browser NAME]
cake-chrome-host uninstall [--browser NAME]
cake-chrome-host doctor [--json] [--extension-id ID]
```

`just smoke` is the explicit end-to-end developer check. It downloads Chrome
for Testing, launches a throwaway profile, asks a real model, and exercises a
fake project-policy turn with the visible authority strip; run it from a
normal terminal because Chrome cannot start inside Cake's sandbox. `just smoke-installed` builds and installs the host
into `~/bin` first, then runs the same turn flow against that installed host
with a temporary state/config directory. Only the page turn calls a model;
the project turn uses the fake project Cake. Unit and integration tests in
`just ci` use the fake Cake binary and never call a model. The full desktop
browser matrix and recorded macOS runs are in `docs/manual-qa.md`.

## Workflow

- Conventional Commits; `just hooks` installs the commit-msg hook.
- `ahm` owns the backlog. The repository is registered in the home store with
  `tasks_location: home`.
- Keep the README a front door; detailed behavior belongs in `docs/design.md` or
  `protocol/v1/README.md`.
- Do not add a `TODO.md`. Future work belongs in ahm.
