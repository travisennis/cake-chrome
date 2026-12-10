package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/travisennis/cake-chrome/host/internal/config"
	"github.com/travisennis/cake-chrome/host/internal/protocol"
	"github.com/travisennis/cake-chrome/host/internal/version"
)

type nativeManifest struct {
	Name           string   `json:"name"`
	Description    string   `json:"description"`
	Path           string   `json:"path"`
	Type           string   `json:"type"`
	AllowedOrigins []string `json:"allowed_origins"`
}

func doctor() (doctorReport, bool) {
	report := doctorReport{Version: version.String(), Protocol: protocol.Version}
	failed := false
	add := func(name, status, detail string) {
		report.Checks = append(report.Checks, doctorCheck{Name: name, Status: status, Detail: detail})
		if status == "fail" {
			failed = true
		}
	}

	root, err := config.Root()
	if err != nil {
		add("state", "fail", err.Error())
		return report, true
	}
	if err := config.EnsureRoot(root); err != nil {
		add("state", "fail", err.Error())
	} else {
		info, _ := os.Stat(root)
		mode := "unknown"
		if info != nil {
			mode = fmt.Sprintf("%04o", info.Mode().Perm())
		}
		add("state", "ok", fmt.Sprintf("%s (%s)", root, mode))
	}

	socket := config.SocketPath(root)
	if info, err := os.Stat(socket); err == nil {
		add("socket", "ok", fmt.Sprintf("%s (%04o)", socket, info.Mode().Perm()))
	} else {
		add("socket", "warn", "not present; the daemon starts on the first extension connection")
	}
	if conn, err := net.DialTimeout("unix", socket, 250*time.Millisecond); err == nil {
		_ = conn.Close()
		add("daemon", "ok", "running")
	} else {
		add("daemon", "warn", "not running")
	}

	cakeBin, err := config.ResolveCake()
	if err != nil {
		add("cake", "fail", err.Error())
	} else {
		add("cake", "ok", cakeBin)
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		output, err := exec.CommandContext(ctx, cakeBin, "--version").CombinedOutput()
		cancel()
		line := strings.TrimSpace(string(output))
		if err != nil {
			add("cake-version", "warn", line)
		} else if line == "" {
			add("cake-version", "warn", "cake --version printed nothing")
		} else {
			add("cake-version", "ok", line)
		}
	}

	workspace, err := config.EnsurePageWorkspace(root)
	if err != nil {
		add("page-workspace", "fail", err.Error())
	} else {
		add("page-workspace", "ok", workspace)
	}

	workspaces, workspacesErr := config.LoadWorkspaces(root)
	switch {
	case workspacesErr != nil:
		add("workspaces", "fail", workspacesErr.Error())
	case len(workspaces) == 0:
		add("workspaces", "warn", "none allowlisted; add one with cake-chrome-host workspace add <path>")
	default:
		detail := fmt.Sprintf("%d allowlisted (%s)", len(workspaces), config.WorkspacesPath(root))
		status := "ok"
		if info, err := os.Stat(config.WorkspacesPath(root)); err == nil && info.Mode().Perm()&0o077 != 0 {
			status = "warn"
			detail += fmt.Sprintf("; permissions are %04o, expected 0600", info.Mode().Perm())
		}
		add("workspaces", status, detail)
	}

	approvalStatus, approvalErr := config.ReadApprovalHookStatus()
	switch {
	case approvalErr != nil:
		add("approvals", "fail", approvalErr.Error())
	case !approvalStatus.Installed:
		add("approvals", "warn", "not installed; project mode is disabled; run cake-chrome-host approval install")
	case !approvalStatus.MatchesCurrent:
		add("approvals", "warn", fmt.Sprintf("installed for a different host binary (%s); project mode is disabled; run cake-chrome-host approval install", approvalStatus.Command))
	default:
		add("approvals", "ok", fmt.Sprintf("installed in %s", approvalStatus.Path))
	}

	extension, extensionErr := findExtensionManifest()
	if extensionErr != nil {
		add("extension", "warn", extensionErr.Error())
	} else {
		var manifest struct {
			Version     string   `json:"version"`
			Permissions []string `json:"permissions"`
		}
		raw, err := os.ReadFile(extension)
		if err != nil {
			add("extension", "fail", err.Error())
		} else if err := json.Unmarshal(raw, &manifest); err != nil {
			add("extension", "fail", err.Error())
		} else if !contains(manifest.Permissions, "nativeMessaging") {
			add("extension", "fail", "manifest lacks nativeMessaging")
		} else {
			add("extension", "ok", fmt.Sprintf("%s v%s", extension, manifest.Version))
		}
	}

	manifestCount := 0
	for _, dir := range config.NativeManifestDirs() {
		path := filepath.Join(dir, config.ManifestName())
		raw, err := os.ReadFile(path)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		manifestCount++
		if err != nil {
			add("native-manifest", "fail", err.Error())
			continue
		}
		var manifest nativeManifest
		if err := json.Unmarshal(raw, &manifest); err != nil {
			add("native-manifest", "fail", fmt.Sprintf("%s: %v", path, err))
			continue
		}
		switch {
		case manifest.Name != protocol.NativeHost:
			add("native-manifest", "fail", fmt.Sprintf("%s: name is %q", path, manifest.Name))
		case manifest.Type != "stdio":
			add("native-manifest", "fail", fmt.Sprintf("%s: type is %q", path, manifest.Type))
		case !filepath.IsAbs(manifest.Path):
			add("native-manifest", "fail", fmt.Sprintf("%s: host path is not absolute", path))
		case !isExecutable(manifest.Path):
			add("native-manifest", "fail", fmt.Sprintf("%s: host path is not executable", path))
		case len(manifest.AllowedOrigins) == 0:
			add("native-manifest", "fail", fmt.Sprintf("%s: allowed_origins is empty", path))
		case hasWildcard(manifest.AllowedOrigins):
			add("native-manifest", "fail", fmt.Sprintf("%s: allowed_origins contains a wildcard", path))
		default:
			add("native-manifest", "ok", fmt.Sprintf("%s -> %s", path, manifest.Path))
		}
	}
	if manifestCount == 0 {
		add("native-manifest", "warn", "no browser native-messaging manifest installed; see packaging/README.md")
	}
	if os.Getenv("CAKE_CHROME_NO_AUTOSTART") == "1" {
		add("autostart", "warn", "disabled by CAKE_CHROME_NO_AUTOSTART")
	} else {
		add("autostart", "ok", "enabled on the first native connection")
	}
	return report, failed
}

func findExtensionManifest() (string, error) {
	if cwd, err := os.Getwd(); err == nil {
		path := filepath.Join(cwd, "extension", "manifest.json")
		if _, err := os.Stat(path); err == nil {
			return path, nil
		}
	}
	executable, err := os.Executable()
	if err != nil {
		return "", err
	}
	path := filepath.Join(filepath.Dir(executable), "..", "extension", "manifest.json")
	path, err = filepath.Abs(path)
	if err != nil {
		return "", err
	}
	if _, err := os.Stat(path); err == nil {
		return path, nil
	}
	return "", errors.New("extension/manifest.json not found from the current directory or the host binary")
}

func isExecutable(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir() && info.Mode().Perm()&0o111 != 0
}

func contains(values []string, want string) bool {
	for _, value := range values {
		if value == want {
			return true
		}
	}
	return false
}

func hasWildcard(values []string) bool {
	for _, value := range values {
		if strings.Contains(value, "*") {
			return true
		}
	}
	return false
}
