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

check: fmt-check vet test extension-check

build:
    mkdir -p dist
    go build -trimpath -o dist/cake-chrome-host ./host/cmd/cake-chrome-host
    rm -rf dist/extension
    cp -R extension dist/extension

version-check: build
    ./dist/cake-chrome-host version | grep -q 'cake-chrome-host '

ci: fmt-check vet test extension-check build version-check

install:
    go build -o "{{env_var('HOME')}}/bin/cake-chrome-host" ./host/cmd/cake-chrome-host

doctor: build
    ./dist/cake-chrome-host doctor

# Real Chrome for Testing page-question, Stop, and project approval smoke. Not part of CI.
# Requires a normal terminal and the provider environment Cake needs.
smoke: build
    node scripts/smoke-chrome.mjs
