//go:build unix

package config

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestApprovalHookInstallPreservesExistingHooks(t *testing.T) {
	configHome := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", configHome)
	host := filepath.Join(t.TempDir(), "cake-chrome-host")
	if err := os.WriteFile(host, []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CAKE_CHROME_HOST_BIN", host)

	path, err := CakeHooksPath()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	existing := `{
  "version": 1,
  "hooks": {
    "PreToolUse": [
      {"matcher": "Bash", "hooks": [{"type": "command", "command": "existing-hook"}]}
    ],
    "PostToolUse": [
      {"matcher": "Bash", "hooks": [{"type": "command", "command": "post-hook"}]}
    ]
  }
}`
	if err := os.WriteFile(path, []byte(existing), 0o600); err != nil {
		t.Fatal(err)
	}

	status, err := InstallApprovalHook()
	if err != nil {
		t.Fatal(err)
	}
	if !status.Installed || !status.MatchesCurrent || status.Command != ApprovalHookCommand(host) {
		t.Fatalf("install status = %+v", status)
	}
	status, err = ReadApprovalHookStatus()
	if err != nil {
		t.Fatal(err)
	}
	if !status.Installed || !status.MatchesCurrent {
		t.Fatalf("read status = %+v", status)
	}

	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var document struct {
		Version int                          `json:"version"`
		Hooks   map[string][]json.RawMessage `json:"hooks"`
	}
	if err := json.Unmarshal(raw, &document); err != nil {
		t.Fatal(err)
	}
	if document.Version != 1 {
		t.Fatalf("version = %d", document.Version)
	}
	if len(document.Hooks["PreToolUse"]) != 2 {
		t.Fatalf("PreToolUse entries = %d, want 2", len(document.Hooks["PreToolUse"]))
	}
	if len(document.Hooks["PostToolUse"]) != 1 {
		t.Fatalf("PostToolUse entries = %d, want 1", len(document.Hooks["PostToolUse"]))
	}
	if !strings.Contains(string(document.Hooks["PreToolUse"][0]), "existing-hook") {
		t.Fatalf("existing hook was not preserved: %s", document.Hooks["PreToolUse"][0])
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("hooks mode = %04o, want 0600", info.Mode().Perm())
	}

	status, err = RemoveApprovalHook()
	if err != nil {
		t.Fatal(err)
	}
	if status.Installed {
		t.Fatalf("remove status = %+v", status)
	}
	raw, err = os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), "existing-hook") || !strings.Contains(string(raw), "post-hook") {
		t.Fatalf("remove dropped an existing hook:\n%s", raw)
	}
	if strings.Contains(string(raw), "approval-hook") {
		t.Fatalf("remove left the approval hook:\n%s", raw)
	}
}

func TestApprovalHookInstallCreatesFile(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	host := filepath.Join(t.TempDir(), "cake-chrome-host")
	if err := os.WriteFile(host, []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CAKE_CHROME_HOST_BIN", host)
	if _, err := InstallApprovalHook(); err != nil {
		t.Fatal(err)
	}
	path, err := CakeHooksPath()
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), `"version": 1`) || !strings.Contains(string(raw), "approval-hook") {
		t.Fatalf("created hooks file is incomplete:\n%s", raw)
	}
}

func TestApprovalHookStatusRequiresTaggedEntry(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	host := filepath.Join(t.TempDir(), "cake-chrome-host")
	if err := os.WriteFile(host, []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CAKE_CHROME_HOST_BIN", host)
	path, err := CakeHooksPath()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	document := map[string]any{
		"version": 1,
		"hooks": map[string]any{
			"PreToolUse": []any{
				map[string]any{
					"matcher": "*",
					"hooks": []any{
						map[string]any{"type": "command", "command": ApprovalHookCommand(host)},
					},
				},
			},
		},
	}
	raw, err := json.Marshal(document)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	status, err := ReadApprovalHookStatus()
	if err != nil {
		t.Fatal(err)
	}
	if status.Installed || status.MatchesCurrent {
		t.Fatalf("untagged entry was treated as the approval bridge: %+v", status)
	}
}

func TestApprovalHookCommandAllowsWithoutTurn(t *testing.T) {
	t.Setenv("CAKE_CHROME_APPROVAL_SOCKET", "")
	t.Setenv("CAKE_CHROME_APPROVAL_TOKEN", "")
	output, err := exec.Command("sh", "-c", ApprovalHookCommand("/does/not/exist/cake-chrome-host")).CombinedOutput()
	if err != nil {
		t.Fatalf("hook command failed: %v\n%s", err, output)
	}
	if !strings.Contains(string(output), `"continue":true`) {
		t.Fatalf("hook command output = %s", output)
	}
}

func TestApprovalHookRejectsSymlink(t *testing.T) {
	configHome := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", configHome)
	host := filepath.Join(t.TempDir(), "cake-chrome-host")
	if err := os.WriteFile(host, []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CAKE_CHROME_HOST_BIN", host)
	path, err := CakeHooksPath()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(t.TempDir(), "hooks.json")
	if err := os.WriteFile(target, []byte(`{"version":1,"hooks":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, path); err != nil {
		t.Fatal(err)
	}
	if _, err := InstallApprovalHook(); err == nil || !strings.Contains(err.Error(), "symlink") {
		t.Fatalf("install error = %v, want symlink rejection", err)
	}
}
