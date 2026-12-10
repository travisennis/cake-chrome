// Package config resolves the host state directory, Cake binary, and browser
// native-messaging manifest locations.
package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"

	"github.com/travisennis/cake-chrome/host/internal/protocol"
)

const (
	stateDirName         = "cake-chrome"
	workspacesFileName   = "workspaces.json"
	workspacesVersion    = 1
	maxWorkspaces        = 200
	maxWorkspaceFileSize = 1 << 20
)

var (
	ErrWorkspaceNotAllowed = errors.New("workspace is not in the allowlist")
	ErrWorkspaceAllowlist  = errors.New("workspace allowlist is unavailable")
)

type workspaceFile struct {
	Version    int                  `json:"version"`
	Workspaces []protocol.Workspace `json:"workspaces"`
}

func Root() (string, error) {
	if value := os.Getenv("CAKE_CHROME_STATE_DIR"); value != "" {
		return filepath.Abs(value)
	}
	if value := os.Getenv("XDG_STATE_HOME"); value != "" {
		return filepath.Join(value, stateDirName), nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".local", "state", stateDirName), nil
}

func SocketPath(root string) string {
	if value := os.Getenv("CAKE_CHROME_SOCKET"); value != "" {
		return value
	}
	return filepath.Join(root, "host.sock")
}

func LogPath(root string) string  { return filepath.Join(root, "host.log") }
func PIDPath(root string) string  { return filepath.Join(root, "host.pid") }
func LockPath(root string) string { return filepath.Join(root, "host.lock") }

func PageWorkspace(root string) string {
	return filepath.Join(root, "page-workspace")
}

func WorkspacesPath(root string) string {
	return filepath.Join(root, workspacesFileName)
}

func LoadWorkspaces(root string) ([]protocol.Workspace, error) {
	path := WorkspacesPath(root)
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return []protocol.Workspace{}, nil
	}
	if err != nil {
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return nil, fmt.Errorf("workspace allowlist %s is a symlink", path)
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("workspace allowlist %s is not a regular file", path)
	}
	if info.Size() > maxWorkspaceFileSize {
		return nil, fmt.Errorf("workspace allowlist exceeds %d bytes", maxWorkspaceFileSize)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var file workspaceFile
	if err := json.Unmarshal(raw, &file); err != nil {
		return nil, fmt.Errorf("parse workspace allowlist: %w", err)
	}
	if file.Version == 0 {
		file.Version = workspacesVersion
	}
	if file.Version != workspacesVersion {
		return nil, fmt.Errorf("unsupported workspace allowlist version %d", file.Version)
	}
	if err := validateWorkspaces(file.Workspaces); err != nil {
		return nil, err
	}
	return file.Workspaces, nil
}

func AddWorkspace(root, path, name string) (protocol.Workspace, error) {
	canonical, err := CanonicalWorkspace(path)
	if err != nil {
		return protocol.Workspace{}, err
	}
	name = strings.TrimSpace(name)
	if len(name) > protocol.MaxWorkspaceName {
		return protocol.Workspace{}, fmt.Errorf("workspace name exceeds %d characters", protocol.MaxWorkspaceName)
	}
	workspaces, err := LoadWorkspaces(root)
	if err != nil {
		return protocol.Workspace{}, fmt.Errorf("%w: %v", ErrWorkspaceAllowlist, err)
	}
	for index, existing := range workspaces {
		if existing.Path != canonical {
			continue
		}
		if name == "" {
			name = existing.Name
		}
		updated := protocol.Workspace{Path: canonical, Name: name}
		workspaces[index] = updated
		sortWorkspaces(workspaces)
		if err := writeWorkspaces(root, workspaces); err != nil {
			return protocol.Workspace{}, err
		}
		return updated, nil
	}
	if name == "" {
		name = filepath.Base(canonical)
	}
	if len(workspaces) >= maxWorkspaces {
		return protocol.Workspace{}, fmt.Errorf("workspace allowlist is limited to %d entries", maxWorkspaces)
	}
	workspace := protocol.Workspace{Path: canonical, Name: name}
	workspaces = append(workspaces, workspace)
	sortWorkspaces(workspaces)
	if err := writeWorkspaces(root, workspaces); err != nil {
		return protocol.Workspace{}, err
	}
	return workspace, nil
}

func RemoveWorkspace(root, path string) (protocol.Workspace, error) {
	canonical, err := workspacePathKey(path)
	if err != nil {
		return protocol.Workspace{}, err
	}
	workspaces, err := LoadWorkspaces(root)
	if err != nil {
		return protocol.Workspace{}, fmt.Errorf("%w: %v", ErrWorkspaceAllowlist, err)
	}
	for index, existing := range workspaces {
		if existing.Path != canonical {
			continue
		}
		removed := existing
		workspaces = append(workspaces[:index], workspaces[index+1:]...)
		if err := writeWorkspaces(root, workspaces); err != nil {
			return protocol.Workspace{}, err
		}
		return removed, nil
	}
	return protocol.Workspace{}, fmt.Errorf("%w: %s", ErrWorkspaceNotAllowed, canonical)
}

func workspacePathKey(path string) (string, error) {
	if strings.TrimSpace(path) == "" {
		return "", errors.New("workspace path is empty")
	}
	absolute, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	if resolved, err := filepath.EvalSymlinks(absolute); err == nil {
		return filepath.Clean(resolved), nil
	}
	return filepath.Clean(absolute), nil
}

func LookupWorkspace(root, requested string) (protocol.Workspace, error) {
	canonical, err := CanonicalWorkspace(requested)
	if err != nil {
		return protocol.Workspace{}, fmt.Errorf("%w: %v", ErrWorkspaceNotAllowed, err)
	}
	workspaces, err := LoadWorkspaces(root)
	if err != nil {
		return protocol.Workspace{}, fmt.Errorf("%w: %v", ErrWorkspaceAllowlist, err)
	}
	for _, workspace := range workspaces {
		if workspace.Path == canonical {
			return workspace, nil
		}
	}
	return protocol.Workspace{}, fmt.Errorf("%w: %s", ErrWorkspaceNotAllowed, canonical)
}

func CanonicalWorkspace(path string) (string, error) {
	if strings.TrimSpace(path) == "" {
		return "", errors.New("workspace path is empty")
	}
	absolute, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	resolved, err := filepath.EvalSymlinks(absolute)
	if err != nil {
		return "", err
	}
	resolved = filepath.Clean(resolved)
	info, err := os.Stat(resolved)
	if err != nil {
		return "", err
	}
	if !info.IsDir() {
		return "", fmt.Errorf("%s is not a directory", resolved)
	}
	if len(resolved) > protocol.MaxWorkspacePath {
		return "", fmt.Errorf("workspace path exceeds %d characters", protocol.MaxWorkspacePath)
	}
	return resolved, nil
}

func validateWorkspaces(workspaces []protocol.Workspace) error {
	if len(workspaces) > maxWorkspaces {
		return fmt.Errorf("workspace allowlist is limited to %d entries", maxWorkspaces)
	}
	seen := make(map[string]struct{}, len(workspaces))
	for index := range workspaces {
		workspace := &workspaces[index]
		if workspace.Path == "" || !filepath.IsAbs(workspace.Path) {
			return fmt.Errorf("workspace %d has a non-absolute path", index)
		}
		workspace.Path = filepath.Clean(workspace.Path)
		if len(workspace.Path) > protocol.MaxWorkspacePath {
			return fmt.Errorf("workspace %d path exceeds %d characters", index, protocol.MaxWorkspacePath)
		}
		if _, ok := seen[workspace.Path]; ok {
			return fmt.Errorf("workspace allowlist contains duplicate path %s", workspace.Path)
		}
		seen[workspace.Path] = struct{}{}
		workspace.Name = strings.TrimSpace(workspace.Name)
		if workspace.Name == "" {
			workspace.Name = filepath.Base(workspace.Path)
		}
		if len(workspace.Name) > protocol.MaxWorkspaceName {
			return fmt.Errorf("workspace %d name exceeds %d characters", index, protocol.MaxWorkspaceName)
		}
	}
	return nil
}

func writeWorkspaces(root string, workspaces []protocol.Workspace) error {
	if err := EnsureRoot(root); err != nil {
		return err
	}
	if err := validateWorkspaces(workspaces); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(workspaceFile{Version: workspacesVersion, Workspaces: workspaces}, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	tmp, err := os.CreateTemp(root, ".workspaces-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	defer func() { _ = os.Remove(tmpPath) }()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(raw); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmpPath, WorkspacesPath(root))
}

func sortWorkspaces(workspaces []protocol.Workspace) {
	sort.Slice(workspaces, func(i, j int) bool {
		left := strings.ToLower(workspaces[i].Name)
		right := strings.ToLower(workspaces[j].Name)
		if left != right {
			return left < right
		}
		return workspaces[i].Path < workspaces[j].Path
	})
}

func EnsureRoot(root string) error {
	info, err := os.Lstat(root)
	switch {
	case err == nil:
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("state directory %s is a symlink", root)
		}
		if !info.IsDir() {
			return fmt.Errorf("state path %s is not a directory", root)
		}
	case errors.Is(err, os.ErrNotExist):
		if err := os.MkdirAll(root, 0o700); err != nil {
			return err
		}
	default:
		return err
	}
	return os.Chmod(root, 0o700)
}

func EnsurePageWorkspace(root string) (string, error) {
	dir := PageWorkspace(root)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		return "", err
	}
	return dir, nil
}

func OpenLog(root string) (*os.File, error) {
	return os.OpenFile(LogPath(root), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
}

func ResolveCake() (string, error) {
	if value := os.Getenv("CAKE_BIN"); value != "" {
		return executable(value)
	}
	home, _ := os.UserHomeDir()
	candidates := []string{
		filepath.Join(home, "bin", "cake"),
		"/opt/homebrew/bin/cake",
		"/usr/local/bin/cake",
		"/usr/bin/cake",
	}
	for _, candidate := range candidates {
		if path, err := executable(candidate); err == nil {
			return path, nil
		}
	}
	if path, err := exec.LookPath("cake"); err == nil {
		return executable(path)
	}
	return "", errors.New("cake was not found; set CAKE_BIN or add cake to PATH")
}

func executable(path string) (string, error) {
	absolute, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	info, err := os.Stat(absolute)
	if err != nil {
		return "", err
	}
	if info.IsDir() || info.Mode().Perm()&0o111 == 0 {
		return "", fmt.Errorf("%s is not executable", absolute)
	}
	return absolute, nil
}

func ManifestName() string {
	return protocol.NativeHost + ".json"
}

func NativeManifestDirs() []string {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil
	}
	switch runtime.GOOS {
	case "darwin":
		base := filepath.Join(home, "Library", "Application Support")
		return []string{
			filepath.Join(base, "Google", "Chrome", "NativeMessagingHosts"),
			filepath.Join(base, "Google", "Chrome Beta", "NativeMessagingHosts"),
			filepath.Join(base, "Google", "Chrome Dev", "NativeMessagingHosts"),
			filepath.Join(base, "Google", "Chrome Canary", "NativeMessagingHosts"),
			filepath.Join(base, "Chromium", "NativeMessagingHosts"),
			filepath.Join(base, "Microsoft Edge", "NativeMessagingHosts"),
			filepath.Join(base, "BraveSoftware", "Brave-Browser", "NativeMessagingHosts"),
		}
	case "linux":
		base := filepath.Join(home, ".config")
		return []string{
			filepath.Join(base, "google-chrome", "NativeMessagingHosts"),
			filepath.Join(base, "chromium", "NativeMessagingHosts"),
			filepath.Join(base, "microsoft-edge", "NativeMessagingHosts"),
			filepath.Join(base, "BraveSoftware", "Brave-Browser", "NativeMessagingHosts"),
		}
	default:
		return nil
	}
}
