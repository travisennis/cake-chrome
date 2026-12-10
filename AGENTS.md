# cake-chrome

Chrome MV3 side-panel front end for Cake. The extension is a disposable view; a
detached Go host owns Cake children and the sequenced event stream. Read
`docs/design.md` and `protocol/v1/README.md` before changing the process model,
the wire shape, or the page-first boundary.

## Boundaries

- Page-first is the default. Page text is attached only by an explicit user
  action, previewable, and editable. Never read tabs automatically.
- Do not use `sidePanel.setPanelBehavior({openPanelOnActionClick: true})` with
  `activeTab`. Chrome skips the activeTab grant when the action only toggles
  the side panel. Handle `action.onClicked` and call `sidePanel.open` there so
  the action grants access to the page the user invoked it on.
- Chrome starts the native host with the extension origin as its only argument.
  Native mode must accept that origin instead of treating it as a command.
- Page-first turns use Cake's defaults with `--no-tools`, `--no-skills`, and
  `--no-project-config`. Project mode, approvals, and tools belong to P1 and
  need a separate design pass.
- The extension is a view. It has no provider keys, makes no model calls, and
  cannot choose an arbitrary cwd, model, profile, or sandbox.
- Never pass `--model`, `--profile`, or `--reasoning-effort` to Cake on the
  user's behalf.
- The native host is Unix-only. The socket is `0600` under a `0700` state
  directory; the daemon starts detached and outlives the shim and service
  worker.
- Protocol v1 is a compatibility surface. Additive fields are allowed; a
  breaking shape needs a new version and a migration in the extension.
- Command output in the stream may be large. Keep the 1 MiB native outbound
  limit, chunking, and bounded event history intact.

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
just doctor
just smoke          # real Chrome + model smoke; not run by CI
just install        # builds into ~/bin; not run by CI
```

`just smoke` is the explicit end-to-end developer check. It downloads Chrome
for Testing, launches a throwaway profile, and asks a real model; run it from a
normal terminal because Chrome cannot start inside Cake's sandbox. Unit and
integration tests in `just ci` use the fake Cake binary and never call a model.

## Workflow

- Conventional Commits; `just hooks` installs the commit-msg hook.
- `ahm` owns the backlog. The repository is registered in the home store with
  `tasks_location: home`.
- Keep the README a front door; detailed behavior belongs in `docs/design.md` or
  `protocol/v1/README.md`.
- Do not add a `TODO.md`. Future work belongs in ahm.
