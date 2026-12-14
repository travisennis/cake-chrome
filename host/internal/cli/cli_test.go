//go:build unix

package cli

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/travisennis/cake-chrome/host/internal/config"
	"github.com/travisennis/cake-chrome/host/internal/protocol"
)

func TestIsChromeOrigin(t *testing.T) {
	tests := []struct {
		name string
		arg  string
		want bool
	}{
		{"origin", "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/", true},
		{"missing slash", "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", false},
		{"wrong scheme", "https://example.com/", false},
		{"command", "doctor", false},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if got := isChromeOrigin(test.arg); got != test.want {
				t.Fatalf("isChromeOrigin(%q) = %v, want %v", test.arg, got, test.want)
			}
		})
	}
}

func TestWorkspaceCommands(t *testing.T) {
	root := filepath.Join(t.TempDir(), "state")
	project := filepath.Join(t.TempDir(), "project")
	if err := os.MkdirAll(project, 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CAKE_CHROME_STATE_DIR", root)

	var stdout, stderr bytes.Buffer
	if code := Run([]string{"workspace", "add", project, "--name", "demo"}, strings.NewReader(""), &stdout, &stderr); code != 0 {
		t.Fatalf("workspace add exit %d: %s", code, stderr.String())
	}
	canonical, err := config.CanonicalWorkspace(project)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(stdout.String(), "demo: "+canonical) {
		t.Fatalf("add output = %q", stdout.String())
	}

	stdout.Reset()
	stderr.Reset()
	if code := Run([]string{"workspace", "list", "--json"}, strings.NewReader(""), &stdout, &stderr); code != 0 {
		t.Fatalf("workspace list exit %d: %s", code, stderr.String())
	}
	var report struct {
		Workspaces []protocol.Workspace `json:"workspaces"`
	}
	if err := json.Unmarshal(stdout.Bytes(), &report); err != nil {
		t.Fatal(err)
	}
	if len(report.Workspaces) != 1 || report.Workspaces[0].Path != canonical {
		t.Fatalf("workspace report = %+v", report)
	}

	stdout.Reset()
	stderr.Reset()
	if code := Run([]string{"workspace", "remove", canonical}, strings.NewReader(""), &stdout, &stderr); code != 0 {
		t.Fatalf("workspace remove exit %d: %s", code, stderr.String())
	}
	if !strings.Contains(stdout.String(), "Removed demo") {
		t.Fatalf("remove output = %q", stdout.String())
	}
}

func TestApprovalCommandRetired(t *testing.T) {
	var stdout, stderr bytes.Buffer
	if code := Run([]string{"approval", "install"}, strings.NewReader(""), &stdout, &stderr); code != 2 {
		t.Fatalf("approval exit %d, want 2", code)
	}
	if !strings.Contains(stderr.String(), "unknown command") {
		t.Fatalf("retired approval error = %q", stderr.String())
	}
}

func TestNativeManifestCommands(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	host := filepath.Join(t.TempDir(), "cake-chrome-host")
	if err := os.WriteFile(host, []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CAKE_CHROME_HOST_BIN", host)
	extensionID := strings.Repeat("a", 32)

	var stdout, stderr bytes.Buffer
	if code := Run([]string{"install", "--browser", "chrome"}, strings.NewReader(""), &stdout, &stderr); code != 0 {
		t.Fatalf("default install exit %d: %s", code, stderr.String())
	}
	if !strings.Contains(stdout.String(), config.ExtensionOrigin(config.DefaultExtensionID)) {
		t.Fatalf("default install output lacks the store extension origin: %q", stdout.String())
	}
	stdout.Reset()
	stderr.Reset()
	if code := Run([]string{"uninstall", "--browser", "chrome"}, strings.NewReader(""), &stdout, &stderr); code != 0 {
		t.Fatalf("default uninstall exit %d: %s", code, stderr.String())
	}

	stdout.Reset()
	stderr.Reset()
	if code := Run([]string{"install", "--extension-id", extensionID, "--browser", "chrome"}, strings.NewReader(""), &stdout, &stderr); code != 0 {
		t.Fatalf("install exit %d: %s", code, stderr.String())
	}
	if !strings.Contains(stdout.String(), "Installed native-messaging manifest for chrome") {
		t.Fatalf("install output = %q", stdout.String())
	}
	if !strings.Contains(stdout.String(), config.ExtensionOrigin(extensionID)) {
		t.Fatalf("install output lacks the extension origin: %q", stdout.String())
	}

	stdout.Reset()
	stderr.Reset()
	if code := Run([]string{"install", "--extension-id", extensionID, "--browser", "chrome"}, strings.NewReader(""), &stdout, &stderr); code != 0 {
		t.Fatalf("repeated install exit %d: %s", code, stderr.String())
	}
	if !strings.Contains(stdout.String(), "already installed") {
		t.Fatalf("repeated install output = %q", stdout.String())
	}

	stdout.Reset()
	stderr.Reset()
	if code := Run([]string{"uninstall", "--browser", "chrome"}, strings.NewReader(""), &stdout, &stderr); code != 0 {
		t.Fatalf("uninstall exit %d: %s", code, stderr.String())
	}
	if !strings.Contains(stdout.String(), "Removed the native-messaging manifest for chrome") {
		t.Fatalf("uninstall output = %q", stdout.String())
	}

	stdout.Reset()
	stderr.Reset()
	if code := Run([]string{"uninstall", "--browser", "chrome"}, strings.NewReader(""), &stdout, &stderr); code != 0 {
		t.Fatalf("repeated uninstall exit %d: %s", code, stderr.String())
	}
	if !strings.Contains(stdout.String(), "No native-messaging manifest for chrome") {
		t.Fatalf("repeated uninstall output = %q", stdout.String())
	}

	stdout.Reset()
	stderr.Reset()
	if code := Run([]string{"install", "--extension-id", "", "--browser", "chrome"}, strings.NewReader(""), &stdout, &stderr); code != 2 {
		t.Fatalf("install with an empty extension ID exit %d, want 2", code)
	}
	stdout.Reset()
	stderr.Reset()
	if code := Run([]string{"install", "--extension-id", extensionID, "--browser", "firefox"}, strings.NewReader(""), &stdout, &stderr); code != 1 {
		t.Fatalf("install with an unknown browser exit %d, want 1", code)
	}
}

func TestInstallRemovesLegacyApprovalHook(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, ".config"))
	t.Setenv("CAKE_CHROME_STATE_DIR", filepath.Join(home, "state"))

	host := filepath.Join(home, "bin", "cake-chrome-host")
	if err := os.MkdirAll(filepath.Dir(host), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(host, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CAKE_CHROME_HOST_BIN", host)

	hooks, err := config.CakeHooksPath()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(hooks), 0o700); err != nil {
		t.Fatal(err)
	}
	legacy := `{
  "version": 1,
  "hooks": {
    "PreToolUse": [
      {"matcher": "Bash", "hooks": [{"type": "command", "command": "existing-hook"}]},
      {"matcher": "*", "x-cake-chrome": "approval", "hooks": [{"type": "command", "command": "exec '/old/cake-chrome-host' approval-hook"}]}
    ]
  }
}`
	if err := os.WriteFile(hooks, []byte(legacy), 0o600); err != nil {
		t.Fatal(err)
	}

	var stdout, stderr bytes.Buffer
	if code := Run([]string{"install", "--extension-id", strings.Repeat("a", 32), "--browser", "chrome"}, strings.NewReader(""), &stdout, &stderr); code != 0 {
		t.Fatalf("install exit %d: %s", code, stderr.String())
	}
	if !strings.Contains(stdout.String(), "Removed the retired approval hook") {
		t.Fatalf("install output = %q", stdout.String())
	}
	raw, err := os.ReadFile(hooks)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "approval-hook") || !strings.Contains(string(raw), "existing-hook") {
		t.Fatalf("legacy approval migration changed the wrong hooks:\n%s", raw)
	}
}

func TestChromeOriginSelectsNativeMode(t *testing.T) {
	t.Setenv("CAKE_CHROME_NO_AUTOSTART", "1")
	t.Setenv("CAKE_CHROME_STATE_DIR", t.TempDir())

	var stdout, stderr bytes.Buffer
	code := Run(
		[]string{"chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/"},
		strings.NewReader(""),
		&stdout,
		&stderr,
	)
	if code != 1 {
		t.Fatalf("exit code = %d, want 1 (native mode without a running host)", code)
	}
	if strings.Contains(stderr.String(), "unknown command") {
		t.Fatalf("origin was treated as a command: %s", stderr.String())
	}
}

func TestEnvironmentCommands(t *testing.T) {
	root := filepath.Join(t.TempDir(), "state")
	t.Setenv("CAKE_CHROME_STATE_DIR", root)
	const secret = "cli-test-secret-do-not-print"

	var stdout, stderr bytes.Buffer
	if code := Run([]string{"env", "set", "FAKE_API_KEY"}, strings.NewReader(secret+"\n"), &stdout, &stderr); code != 0 {
		t.Fatalf("env set exit %d: %s", code, stderr.String())
	}
	if strings.Contains(stdout.String(), secret) || strings.Contains(stderr.String(), secret) {
		t.Fatal("env set leaked the value")
	}
	info, err := os.Stat(config.EnvironmentPath(root))
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("environment mode = %04o, want 0600", info.Mode().Perm())
	}

	stdout.Reset()
	stderr.Reset()
	if code := Run([]string{"env", "list", "--json"}, strings.NewReader(""), &stdout, &stderr); code != 0 {
		t.Fatalf("env list exit %d: %s", code, stderr.String())
	}
	if strings.Contains(stdout.String(), secret) {
		t.Fatal("env list leaked the value")
	}
	var listing struct {
		Path    string   `json:"path"`
		Present bool     `json:"present"`
		Names   []string `json:"names"`
	}
	if err := json.Unmarshal(stdout.Bytes(), &listing); err != nil {
		t.Fatal(err)
	}
	if !listing.Present || listing.Path != config.EnvironmentPath(root) || len(listing.Names) != 1 || listing.Names[0] != "FAKE_API_KEY" {
		t.Fatalf("env list = %+v", listing)
	}

	stdout.Reset()
	stderr.Reset()
	if code := Run([]string{"env", "unset", "FAKE_API_KEY"}, strings.NewReader(""), &stdout, &stderr); code != 0 {
		t.Fatalf("env unset exit %d: %s", code, stderr.String())
	}
	if _, err := os.Stat(config.EnvironmentPath(root)); !os.IsNotExist(err) {
		t.Fatalf("environment file still exists after unset: %v", err)
	}

	stdout.Reset()
	stderr.Reset()
	if code := Run([]string{"daemon", "stop"}, strings.NewReader(""), &stdout, &stderr); code != 0 {
		t.Fatalf("daemon stop exit %d: %s", code, stderr.String())
	}
	if !strings.Contains(stdout.String(), "not running") {
		t.Fatalf("daemon stop output = %q", stdout.String())
	}
}
