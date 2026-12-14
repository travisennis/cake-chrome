package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

const (
	ApprovalMarker      = "approval"
	approvalHookTimeout = 60
	maxHooksFileSize    = 4 << 20
)

type ApprovalHookStatus struct {
	Path           string `json:"path"`
	Command        string `json:"command,omitempty"`
	CurrentCommand string `json:"current_command,omitempty"`
	Installed      bool   `json:"installed"`
	MatchesCurrent bool   `json:"matches_current"`
}

type hookEntry struct {
	Marker string `json:"x-cake-chrome,omitempty"`
	Hooks  []struct {
		Command string `json:"command"`
	} `json:"hooks"`
}

func CakeHooksPath() (string, error) {
	base := os.Getenv("XDG_CONFIG_HOME")
	if strings.TrimSpace(base) == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		base = filepath.Join(home, ".config")
	}
	absolute, err := filepath.Abs(base)
	if err != nil {
		return "", err
	}
	return filepath.Join(absolute, "cake", "hooks.json"), nil
}

// HostBinary returns the absolute path used to launch the host. It deliberately
// preserves a symlink path (for example Homebrew's stable bin or opt link) so a
// manifest or approval hook can survive a Cellar version replacement.
func HostBinary() (string, error) {
	if value := os.Getenv("CAKE_CHROME_HOST_BIN"); value != "" {
		return executable(value)
	}
	if path, ok := launchPath(); ok {
		return executable(path)
	}
	path, err := os.Executable()
	if err != nil {
		return "", err
	}
	path, err = filepath.Abs(path)
	if err != nil {
		return "", err
	}
	return executable(path)
}

// launchPath prefers the path used to invoke the host. os.Executable resolves
// symlinks on Linux, while argv[0] and PATH preserve the stable Homebrew link.
// It returns false unless the candidate is the same file that is running.
func launchPath() (string, bool) {
	arg := strings.TrimSpace(os.Args[0])
	if arg == "" {
		return "", false
	}
	path := arg
	if !strings.ContainsRune(path, os.PathSeparator) {
		found, err := exec.LookPath(path)
		if err != nil {
			return "", false
		}
		path = found
	}
	absolute, err := filepath.Abs(path)
	if err != nil {
		return "", false
	}
	running, err := os.Executable()
	if err != nil {
		return "", false
	}
	runningInfo, err := os.Stat(running)
	if err != nil {
		return "", false
	}
	candidateInfo, err := os.Stat(absolute)
	if err != nil || !os.SameFile(runningInfo, candidateInfo) {
		return "", false
	}
	return absolute, true
}

func ApprovalHookCommand(binary string) string {
	return "if [ -z \"${CAKE_CHROME_APPROVAL_SOCKET:-}\" ] || [ -z \"${CAKE_CHROME_APPROVAL_TOKEN:-}\" ]; then printf '%s\\n' '{\"continue\":true}'; exit 0; fi; exec " + shellQuote(binary) + " approval-hook"
}

func InstallApprovalHook() (ApprovalHookStatus, error) {
	binary, err := HostBinary()
	if err != nil {
		return ApprovalHookStatus{}, err
	}
	path, err := CakeHooksPath()
	if err != nil {
		return ApprovalHookStatus{}, err
	}
	top, hooks, entries, existed, err := loadHookDocument(path)
	if err != nil {
		return ApprovalHookStatus{}, err
	}
	command := ApprovalHookCommand(binary)
	entries = filterApprovalEntries(entries, command)
	entry, err := json.Marshal(map[string]any{
		"matcher":       "*",
		"x-cake-chrome": ApprovalMarker,
		"hooks": []any{map[string]any{
			"type":        "command",
			"command":     command,
			"timeout":     approvalHookTimeout,
			"fail_closed": true,
		}},
	})
	if err != nil {
		return ApprovalHookStatus{}, err
	}
	entries = append(entries, entry)
	if !existed {
		if _, ok := top["version"]; !ok {
			top["version"] = json.RawMessage("1")
		}
	}
	if err := writeHookDocument(path, top, hooks, entries); err != nil {
		return ApprovalHookStatus{}, err
	}
	return ApprovalHookStatus{
		Path:           path,
		Command:        command,
		CurrentCommand: command,
		Installed:      true,
		MatchesCurrent: true,
	}, nil
}

func RemoveApprovalHook() (ApprovalHookStatus, error) {
	path, err := CakeHooksPath()
	if err != nil {
		return ApprovalHookStatus{}, err
	}
	top, hooks, entries, existed, err := loadHookDocument(path)
	if err != nil {
		return ApprovalHookStatus{}, err
	}
	filtered := filterApprovalEntries(entries, "")
	if !existed || len(filtered) == len(entries) {
		return ApprovalHookStatus{Path: path, Installed: false}, nil
	}
	if err := writeHookDocument(path, top, hooks, filtered); err != nil {
		return ApprovalHookStatus{}, err
	}
	return ApprovalHookStatus{Path: path, Installed: false}, nil
}

func ReadApprovalHookStatus() (ApprovalHookStatus, error) {
	path, err := CakeHooksPath()
	if err != nil {
		return ApprovalHookStatus{}, err
	}
	_, _, entries, _, err := loadHookDocument(path)
	if err != nil {
		return ApprovalHookStatus{}, err
	}
	current := ""
	if binary, err := HostBinary(); err == nil {
		current = ApprovalHookCommand(binary)
	}
	status := ApprovalHookStatus{Path: path, CurrentCommand: current}
	for _, raw := range entries {
		var entry hookEntry
		if err := json.Unmarshal(raw, &entry); err != nil {
			continue
		}
		if entry.Marker != ApprovalMarker {
			continue
		}
		command := ""
		if len(entry.Hooks) != 0 {
			command = entry.Hooks[0].Command
		}
		if !status.Installed {
			status.Installed = true
			status.Command = command
		}
		if current != "" && command == current {
			status.Command = command
			status.MatchesCurrent = true
			break
		}
	}
	return status, nil
}

func filterApprovalEntries(entries []json.RawMessage, current string) []json.RawMessage {
	filtered := make([]json.RawMessage, 0, len(entries))
	for _, raw := range entries {
		var entry hookEntry
		if err := json.Unmarshal(raw, &entry); err == nil {
			command := ""
			if len(entry.Hooks) != 0 {
				command = entry.Hooks[0].Command
			}
			if entry.Marker == ApprovalMarker || (current != "" && command == current) {
				continue
			}
		}
		filtered = append(filtered, raw)
	}
	return filtered
}

func loadHookDocument(path string) (map[string]json.RawMessage, map[string]json.RawMessage, []json.RawMessage, bool, error) {
	top := make(map[string]json.RawMessage)
	hooks := make(map[string]json.RawMessage)
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return top, hooks, nil, false, nil
	}
	if err != nil {
		return nil, nil, nil, false, err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return nil, nil, nil, false, fmt.Errorf("global hooks file %s is a symlink", path)
	}
	if !info.Mode().IsRegular() {
		return nil, nil, nil, false, fmt.Errorf("global hooks file %s is not a regular file", path)
	}
	if info.Size() > maxHooksFileSize {
		return nil, nil, nil, false, fmt.Errorf("global hooks file exceeds %d bytes", maxHooksFileSize)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, nil, nil, false, err
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return nil, nil, nil, false, fmt.Errorf("global hooks file %s is empty", path)
	}
	if err := json.Unmarshal(raw, &top); err != nil {
		return nil, nil, nil, false, fmt.Errorf("parse global hooks file: %w", err)
	}
	versionRaw, ok := top["version"]
	if !ok {
		return nil, nil, nil, false, fmt.Errorf("global hooks file %s lacks version", path)
	}
	var version int
	if err := json.Unmarshal(versionRaw, &version); err != nil || version != 1 {
		return nil, nil, nil, false, fmt.Errorf("global hooks file %s must use version 1", path)
	}
	if rawHooks, ok := top["hooks"]; ok && string(rawHooks) != "null" {
		if err := json.Unmarshal(rawHooks, &hooks); err != nil {
			return nil, nil, nil, false, fmt.Errorf("parse global hooks: %w", err)
		}
	}
	var entries []json.RawMessage
	if rawEntries, ok := hooks["PreToolUse"]; ok && string(rawEntries) != "null" {
		if err := json.Unmarshal(rawEntries, &entries); err != nil {
			return nil, nil, nil, false, fmt.Errorf("parse PreToolUse hooks: %w", err)
		}
	}
	return top, hooks, entries, true, nil
}

func writeHookDocument(path string, top, hooks map[string]json.RawMessage, entries []json.RawMessage) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	if len(entries) == 0 {
		delete(hooks, "PreToolUse")
	} else {
		raw, err := json.Marshal(entries)
		if err != nil {
			return err
		}
		hooks["PreToolUse"] = raw
	}
	if len(hooks) == 0 {
		delete(top, "hooks")
	} else {
		raw, err := json.Marshal(hooks)
		if err != nil {
			return err
		}
		top["hooks"] = raw
	}
	raw, err := json.MarshalIndent(top, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	tmp, err := os.CreateTemp(dir, ".hooks-*.tmp")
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
	if err := os.Rename(tmpPath, path); err != nil {
		return err
	}
	return os.Chmod(path, 0o600)
}

func shellQuote(value string) string {
	return "'" + strings.ReplaceAll(value, "'", "'\\''") + "'"
}
