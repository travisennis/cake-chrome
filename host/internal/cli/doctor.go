package cli

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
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

type cakeModelReport struct {
	Name       string                `json:"name"`
	Source     string                `json:"source"`
	Configured bool                  `json:"configured"`
	Credential *cakeCredentialReport `json:"credential"`
}

type cakeCredentialReport struct {
	Name    string `json:"name"`
	Present bool   `json:"present"`
}

type cakeConfigReport struct {
	Data struct {
		Model cakeModelReport `json:"model"`
	} `json:"data"`
}

func doctor(extensionID string) (doctorReport, bool) {
	report := doctorReport{Version: version.String(), Protocol: protocol.Version}
	failed := false
	add := func(name, status, detail string) {
		report.Checks = append(report.Checks, doctorCheck{Name: name, Status: status, Detail: detail})
		if status == "fail" {
			failed = true
		}
	}

	expectedID := strings.TrimSpace(extensionID)
	configuredID := expectedID != ""
	if configuredID {
		if err := config.ValidateExtensionID(expectedID); err != nil {
			add("extension-id", "fail", err.Error())
			expectedID = ""
		} else {
			add("extension-id", "ok", expectedID+" (configured)")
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
	environment, privateEnvironment := doctorEnvironment(root, add)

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
		addCakeEnvironmentChecks(cakeBin, environment, privateEnvironment, add)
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
			Key         string   `json:"key"`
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
			if !configuredID {
				id, source, err := extensionIDForManifest(extension, manifest.Key)
				if err != nil {
					add("extension-id", "warn", err.Error())
				} else {
					expectedID = id
					add("extension-id", "ok", fmt.Sprintf("%s (%s)", id, source))
				}
			}
		}
	}

	hostBin, hostErr := config.HostBinary()
	if hostErr != nil {
		add("host", "fail", hostErr.Error())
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
		case hostErr == nil && !sameFile(manifest.Path, hostBin):
			add("native-manifest", "fail", fmt.Sprintf("%s: host path %s is stale; expected %s; run cake-chrome-host install again", path, manifest.Path, hostBin))
		case len(manifest.AllowedOrigins) != 1:
			add("native-manifest", "fail", fmt.Sprintf("%s: allowed_origins has %d entries; want exactly one extension origin", path, len(manifest.AllowedOrigins)))
		case hasWildcard(manifest.AllowedOrigins):
			add("native-manifest", "fail", fmt.Sprintf("%s: allowed_origins contains a wildcard", path))
		default:
			originID, err := extensionIDFromOrigin(manifest.AllowedOrigins[0])
			switch {
			case err != nil:
				add("native-manifest", "fail", fmt.Sprintf("%s: %v", path, err))
			case expectedID != "" && originID != expectedID:
				add("native-manifest", "fail", fmt.Sprintf("%s: origin %s does not match extension ID %s; run cake-chrome-host install again", path, manifest.AllowedOrigins[0], expectedID))
			default:
				add("native-manifest", "ok", fmt.Sprintf("%s -> %s (origin %s)", path, manifest.Path, originID))
			}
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
	var candidates []string
	if cwd, err := os.Getwd(); err == nil {
		candidates = append(candidates,
			filepath.Join(cwd, "dist", "extension", "manifest.json"),
			filepath.Join(cwd, "extension", "manifest.json"),
		)
	}
	if executable, err := os.Executable(); err == nil {
		dir := filepath.Dir(executable)
		candidates = append(candidates,
			filepath.Join(dir, "extension", "manifest.json"),
			filepath.Join(dir, "..", "extension", "manifest.json"),
		)
	}
	for _, path := range candidates {
		absolute, err := filepath.Abs(path)
		if err != nil {
			continue
		}
		if _, err := os.Stat(absolute); err == nil {
			return absolute, nil
		}
	}
	return "", errors.New("extension/manifest.json not found in ./dist/extension, ./extension, next to the host binary, or its parent")
}

// extensionIDForManifest derives the ID Chrome assigns to an unpacked
// extension from its absolute directory, or from the manifest key when present.
func extensionIDForManifest(manifestPath, key string) (string, string, error) {
	if key = strings.TrimSpace(key); key != "" {
		raw, err := base64.StdEncoding.DecodeString(key)
		if err != nil {
			return "", "", fmt.Errorf("extension manifest key is not valid base64: %w", err)
		}
		if len(raw) == 0 {
			return "", "", errors.New("extension manifest key is empty")
		}
		return extensionIDFromDigest(sha256.Sum256(raw)), "manifest key", nil
	}
	dir, err := filepath.Abs(filepath.Dir(manifestPath))
	if err != nil {
		return "", "", err
	}
	if resolved, err := filepath.EvalSymlinks(dir); err == nil {
		dir = resolved
	}
	return extensionIDFromDigest(sha256.Sum256([]byte(dir))), "unpacked path", nil
}

func extensionIDFromDigest(sum [sha256.Size]byte) string {
	const alphabet = "abcdefghijklmnop"
	id := make([]byte, 32)
	for index := 0; index < 16; index++ {
		id[index*2] = alphabet[sum[index]>>4]
		id[index*2+1] = alphabet[sum[index]&0x0f]
	}
	return string(id)
}

func extensionIDFromOrigin(origin string) (string, error) {
	const prefix = "chrome-extension://"
	if !strings.HasPrefix(origin, prefix) || !strings.HasSuffix(origin, "/") {
		return "", fmt.Errorf("origin %q is not a chrome-extension origin", origin)
	}
	id := strings.TrimSuffix(strings.TrimPrefix(origin, prefix), "/")
	if err := config.ValidateExtensionID(id); err != nil {
		return "", fmt.Errorf("origin %q: %w", origin, err)
	}
	return id, nil
}

func sameFile(left, right string) bool {
	leftInfo, err := os.Stat(left)
	if err != nil {
		return false
	}
	rightInfo, err := os.Stat(right)
	if err != nil {
		return false
	}
	return os.SameFile(leftInfo, rightInfo)
}

func isExecutable(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir() && info.Mode().Perm()&0o111 != 0
}

func doctorEnvironment(root string, add func(name, status, detail string)) ([]string, map[string]string) {
	path := config.EnvironmentPath(root)
	values, present, err := config.LoadEnvironment(root)
	switch {
	case err != nil:
		add("env-file", "fail", fmt.Sprintf("%s: %v", path, err))
		return os.Environ(), map[string]string{}
	case present:
		mode := "unknown"
		if info, err := os.Stat(path); err == nil {
			mode = fmt.Sprintf("%04o", info.Mode().Perm())
		}
		add("env-file", "ok", fmt.Sprintf("%s (%s, %d values)", path, mode, len(values)))
	default:
		add("env-file", "ok", fmt.Sprintf("not present (%s); using the process environment", path))
	}
	return config.MergeEnvironment(os.Environ(), values), values
}

// addCakeEnvironmentChecks reports the model a page-first turn would use and
// whether its credential environment variable is present. Cake's debug config
// output is reduced to these facts; the credential value is never kept.
func addCakeEnvironmentChecks(cakeBin string, environment []string, privateEnvironment map[string]string, add func(name, status, detail string)) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	model, err := readCakeModel(ctx, cakeBin, environment)
	if err != nil {
		add("model", "warn", fmt.Sprintf("could not inspect Cake settings: %v", err))
		return
	}
	switch {
	case model.Name == "":
		add("model", "warn", "no model selected in Cake settings; page questions will fail")
	case !model.Configured:
		add("model", "warn", fmt.Sprintf("%s is not configured in Cake settings", model.Name))
	default:
		source := model.Source
		if source == "" {
			source = "unknown"
		}
		add("model", "ok", fmt.Sprintf("%s (from %s; page mode)", model.Name, source))
		if model.Credential == nil {
			add("credential", "warn", "the selected model has no environment credential")
			return
		}
		name := strings.TrimSpace(model.Credential.Name)
		if name == "" {
			add("credential", "warn", "the selected model has no named environment credential")
			return
		}
		if _, ok := privateEnvironment[name]; ok {
			add("credential", "ok", fmt.Sprintf("%s is set in the private environment file (value not read)", name))
		} else if model.Credential.Present {
			add("credential", "warn", fmt.Sprintf("%s is set only in the process environment; Finder-launched Chrome will not inherit it; run: cake-chrome-host env set %s", name, name))
		} else {
			add("credential", "warn", fmt.Sprintf("%s is not set; run: cake-chrome-host env set %s", name, name))
		}
	}
}

func readCakeModel(ctx context.Context, cakeBin string, environment []string) (cakeModelReport, error) {
	// These flags match a page-first turn: no project settings, tools, or
	// skills, so this is the model and credential a panel question uses.
	cmd := exec.CommandContext(ctx, cakeBin,
		"debug", "config", "--json", "--no-project-config", "--no-tools", "--no-skills")
	cmd.Env = environment
	output, err := cmd.Output()
	switch {
	case ctx.Err() != nil:
		return cakeModelReport{}, errors.New("cake debug config timed out")
	case err != nil:
		return cakeModelReport{}, errors.New("cake debug config failed")
	}
	var report cakeConfigReport
	if err := json.Unmarshal(output, &report); err != nil {
		return cakeModelReport{}, errors.New("cake debug config returned invalid JSON")
	}
	return report.Data.Model, nil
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
