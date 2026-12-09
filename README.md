# cake-chrome

Ask Cake about the page in front of you from a Chrome side panel.

`cake-chrome` is a Chrome Manifest V3 extension plus a detached local host. The
extension is a reattachable view. The host owns Cake children, buffers sequenced
events, and survives a Chrome service-worker restart.

> **Status: P0.** Page text, selection, streaming answers, stop, and reconnect
> work. Approvals, project mode, screenshot input, session picking, and the
> packaged native-messaging installer are not implemented yet.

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

The extension sends an explicit page attachment and a prompt. The host starts
one Cake invocation in a dedicated page workspace, translates Cake's stream-json
records into protocol-v1 events, and streams them back. Stop sends SIGINT to the
Cake process group. The daemon retains a bounded event history so a reconnecting
panel can replay what it missed.

The extension has no provider keys, makes no model calls, and cannot choose a
working directory, model, profile, or sandbox. Page-first turns expose no tools.

## Build and check

```sh
just hooks
just build
just ci
just doctor
```

`just build` writes `dist/cake-chrome-host` and copies the extension to
`dist/extension`. `just ci` runs formatting, vet, Go tests, extension checks,
build, and a version check. Tests use a fake Cake binary and never call a model.

## Try the P0

1. `just build`
2. Open `chrome://extensions`, enable Developer mode, choose **Load unpacked**,
   and select `dist/extension`.
3. Install the native-messaging manifest using
   [packaging/README.md](packaging/README.md). Copy the extension ID from
   `chrome://extensions`.
4. Click the Cake toolbar icon on a page. The action click grants one-tab
   access and opens the side panel; then choose **Attach current page**.
5. Ask a question. Use **Stop** to interrupt; close and reopen the panel to test
   reconnect.

The native host starts on the first extension connection. `CAKE_BIN` overrides
Cake discovery for a GUI-launched Chrome.

### GUI environment

Chrome launched from Finder inherits the launchd environment, not your shell.
Any provider environment variables named in Cake's `settings.toml` must be
visible to Chrome, and therefore to the native host. Start Chrome from a shell
that exports them, or set them in launchd, before asking a page question.

## Layout

| Path | Purpose |
| --- | --- |
| `extension/` | MV3 background worker, side panel HTML/CSS/JS. No build step. |
| `host/cmd/cake-chrome-host/` | Host binary entry point. |
| `host/internal/native/` | Native framing, chunking, daemon autostart. |
| `host/internal/daemon/` | Unix socket server, event history, turn ownership. |
| `host/internal/cake/` | Cake process lifecycle and stream-json translation. |
| `host/internal/protocol/` | Protocol v1 Go types and tests. |
| `protocol/v1/` | Schema, fixtures, and the wire contract. |
| `docs/design.md` | Process model, security boundaries, and phase plan. |
| `docs/extension-development.md` | Repeatable Chrome for Testing and side-panel smoke workflow. |
| `packaging/` | Manual native-messaging manifest for P0. |

## Security

- The socket is owner-only (`0600`) under an owner-only state directory.
- The native manifest names one absolute host path and exact extension origins;
  wildcards are rejected.
- Page text is explicit, previewable, and wrapped as untrusted reference data in
  the prompt. Page-first turns use no tools and ignore project configuration.
- No automatic tab reads, no remote scripts, no provider credentials in the
  extension.
- The host is Unix-only in P0.

Read [docs/design.md](docs/design.md) before changing the process model or the
protocol. Future work belongs in ahm; do not add a `TODO.md`.
