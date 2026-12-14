//go:build unix

package config

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRemoveLegacyApprovalPreservesUnrelatedHooks(t *testing.T) {
	configHome := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", configHome)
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
      {"matcher": "Bash", "hooks": [{"type": "command", "command": "existing-hook"}]},
      {"matcher": "*", "x-cake-chrome": "approval", "hooks": [{"type": "command", "command": "if [ -z \"${CAKE_CHROME_APPROVAL_SOCKET:-}\" ]; then printf '%s\\n' '{\"continue\":true}'; exit 0; fi; exec '/old/cake-chrome-host' approval-hook", "timeout": 60, "fail_closed": true}]}
    ],
    "PostToolUse": [
      {"matcher": "Bash", "hooks": [{"type": "command", "command": "post-hook"}]}
    ]
  }
}`
	if err := os.WriteFile(path, []byte(existing), 0o600); err != nil {
		t.Fatal(err)
	}

	removal, err := RemoveLegacyApprovalHook()
	if err != nil {
		t.Fatal(err)
	}
	if !removal.Removed || removal.Path != path {
		t.Fatalf("removal = %+v", removal)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), "existing-hook") || !strings.Contains(string(raw), "post-hook") {
		t.Fatalf("removal dropped an unrelated hook:\n%s", raw)
	}
	if strings.Contains(string(raw), "approval-hook") || strings.Contains(string(raw), "x-cake-chrome") {
		t.Fatalf("removal left the legacy approval entry:\n%s", raw)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("hooks mode = %04o, want 0600", info.Mode().Perm())
	}

	second, err := RemoveLegacyApprovalHook()
	if err != nil {
		t.Fatal(err)
	}
	if second.Removed {
		t.Fatalf("second removal = %+v", second)
	}
}

func TestRemoveLegacyApprovalCreatesNothing(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	removal, err := RemoveLegacyApprovalHook()
	if err != nil {
		t.Fatal(err)
	}
	if removal.Removed {
		t.Fatalf("removal = %+v", removal)
	}
	if _, err := os.Stat(removal.Path); !os.IsNotExist(err) {
		t.Fatalf("hooks file was created: %v", err)
	}
}

func TestRemoveLegacyApprovalPreservesEditedTaggedEntry(t *testing.T) {
	configHome := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", configHome)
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
					"matcher":       "*",
					"x-cake-chrome": "approval",
					"hooks": []any{
						map[string]any{"type": "command", "command": "my-edited-hook"},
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
	removal, err := RemoveLegacyApprovalHook()
	if err != nil {
		t.Fatal(err)
	}
	if removal.Removed {
		t.Fatalf("edited entry was removed: %+v", removal)
	}
	if got, err := os.ReadFile(path); err != nil || !strings.Contains(string(got), "my-edited-hook") {
		t.Fatalf("edited entry was not preserved: %s %v", got, err)
	}
}

func TestRemoveLegacyApprovalRejectsSymlink(t *testing.T) {
	configHome := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", configHome)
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
	if _, err := RemoveLegacyApprovalHook(); err == nil || !strings.Contains(err.Error(), "symlink") {
		t.Fatalf("removal error = %v, want symlink rejection", err)
	}
}
