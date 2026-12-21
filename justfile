set positional-arguments

default:
    just --list

# Install this clone's git hooks: commit messages must be Conventional Commits.
hooks:
    git config core.hooksPath .githooks
    @echo "Installed .githooks (commit-msg)."

fmt:
    gofmt -w .

fmt-check:
    test -z "$(gofmt -l .)"

vet:
    go vet ./...

test:
    go test ./...

test-race:
    go test -race ./...

extension-check:
    node scripts/check-extension.mjs
    node --test scripts/markdown.test.mjs scripts/native-client.test.mjs scripts/view-state.test.mjs scripts/attachments.test.mjs scripts/panel.test.mjs

check: fmt-check vet test extension-check

build:
    mkdir -p dist
    go build -trimpath -o dist/cake-chrome-host ./host/cmd/cake-chrome-host
    rm -rf dist/extension
    cp -R extension dist/extension

version-check: build
    ./dist/cake-chrome-host version | grep -q 'cake-chrome-host '

ci: fmt-check vet test extension-check build version-check install-qa dev-chrome-test

install:
    go build -o "{{env_var('HOME')}}/bin/cake-chrome-host" ./host/cmd/cake-chrome-host

install-qa: build
    bash scripts/install-qa.sh

# Desktop Chrome development profile: build, write the profile-local native
# manifest, and launch with an isolated state directory. First run needs one
# Load unpacked click because branded Chrome ignores --load-extension.
dev-chrome: build
    bash scripts/dev-chrome.sh

# Offline check of the dev-chrome recipe using a fake Chrome executable.
dev-chrome-test: build
    bash scripts/dev-chrome-test.sh

doctor: build
    if [ -x "$HOME/bin/cake-chrome-host" ]; then CAKE_CHROME_HOST_BIN="$HOME/bin/cake-chrome-host" ./dist/cake-chrome-host doctor; else ./dist/cake-chrome-host doctor; fi

# Deterministic Chrome for Testing integration suite with a fake Cake. Records
# argv/env/stdin and emits fixture streams; makes no model calls. Runs as a
# separate CI job, not inside `just ci`.
integration: build
    node scripts/integration-chrome.mjs

# Real Chrome for Testing layout, error, copy, attachment, page-question,
# scrolling, Stop, history, and project policy smoke. Not part of CI.
# On macOS it launches Chrome through LaunchServices, so it also runs inside Cake's sandbox.
smoke: build
    node scripts/smoke-chrome.mjs

# Same Chrome smoke against the freshly built ~/bin host. Not part of CI.
smoke-installed: build install
    CAKE_CHROME_SMOKE_INSTALLED=1 node scripts/smoke-chrome.mjs
