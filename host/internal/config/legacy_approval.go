package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

const (
	legacyApprovalMarker = "approval"
	maxHooksFileSize     = 4 << 20
)

// LegacyApprovalRemoval reports whether the retired Chrome-managed approval
// entry was removed from the user's Cake hooks file.
type LegacyApprovalRemoval struct {
	Path    string `json:"path"`
	Removed bool   `json:"removed"`
}

type hookEntry struct {
	Marker string `json:"x-cake-chrome,omitempty"`
	Hooks  []struct {
		Type    string `json:"type"`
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

// RemoveLegacyApprovalHook removes only the entry Cake Chrome installed for
// the retired approval bridge. Entries tagged for other owners, untagged user
// hooks, and a tagged entry whose command was edited are preserved.
func RemoveLegacyApprovalHook() (LegacyApprovalRemoval, error) {
	path, err := CakeHooksPath()
	if err != nil {
		return LegacyApprovalRemoval{}, err
	}
	top, hooks, entries, existed, err := loadHookDocument(path)
	if err != nil {
		return LegacyApprovalRemoval{Path: path}, err
	}
	if !existed {
		return LegacyApprovalRemoval{Path: path}, nil
	}
	filtered, removed := filterLegacyApprovalEntries(entries)
	if !removed {
		return LegacyApprovalRemoval{Path: path}, nil
	}
	if err := writeHookDocument(path, top, hooks, filtered); err != nil {
		return LegacyApprovalRemoval{Path: path}, err
	}
	return LegacyApprovalRemoval{Path: path, Removed: true}, nil
}

func filterLegacyApprovalEntries(entries []json.RawMessage) ([]json.RawMessage, bool) {
	filtered := make([]json.RawMessage, 0, len(entries))
	removed := false
	for _, raw := range entries {
		var entry hookEntry
		if err := json.Unmarshal(raw, &entry); err == nil && isLegacyApprovalEntry(entry) {
			removed = true
			continue
		}
		filtered = append(filtered, raw)
	}
	return filtered, removed
}

func isLegacyApprovalEntry(entry hookEntry) bool {
	if entry.Marker != legacyApprovalMarker || len(entry.Hooks) != 1 {
		return false
	}
	hook := entry.Hooks[0]
	return hook.Type == "command" && strings.Contains(hook.Command, "approval-hook")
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
