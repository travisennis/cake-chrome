package config

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"

	"github.com/travisennis/cake-chrome/host/internal/protocol"
)

const (
	nativeManifestMode = 0o644

	// DefaultExtensionID is the Chrome Web Store item's public-key-derived ID.
	// The same value is asserted against the manifest key by
	// scripts/check-extension.mjs.
	DefaultExtensionID = "gaddbngefogempjehahjimdphmedijnb"
)

type BrowserTarget struct {
	Name string
	Dir  string
}

type NativeManifestStatus struct {
	Path        string `json:"path"`
	Browser     string `json:"browser"`
	ExtensionID string `json:"extension_id,omitempty"`
	HostPath    string `json:"host_path,omitempty"`
	Installed   bool   `json:"installed"`
	Changed     bool   `json:"changed"`
}

type nativeManifestFile struct {
	Name           string   `json:"name"`
	Description    string   `json:"description"`
	Path           string   `json:"path"`
	Type           string   `json:"type"`
	AllowedOrigins []string `json:"allowed_origins"`
}

// NativeManifestBrowsers returns the browser names accepted by install and
// uninstall on this platform.
func NativeManifestBrowsers() []string {
	targets, err := browserTargets()
	if err != nil {
		return nil
	}
	names := make([]string, 0, len(targets))
	for _, target := range targets {
		names = append(names, target.Name)
	}
	sort.Strings(names)
	return names
}

// BrowserTargetFor resolves a CLI browser name to its NativeMessagingHosts
// directory.
func BrowserTargetFor(name string) (BrowserTarget, error) {
	name = strings.ToLower(strings.TrimSpace(name))
	if name == "" {
		return BrowserTarget{}, errors.New("browser is empty")
	}
	targets, err := browserTargets()
	if err != nil {
		return BrowserTarget{}, err
	}
	for _, target := range targets {
		if target.Name == name {
			return target, nil
		}
	}
	return BrowserTarget{}, fmt.Errorf("unknown browser %q; supported browsers: %s", name, strings.Join(NativeManifestBrowsers(), ", "))
}

// InstallNativeManifest writes the native-messaging manifest for one browser.
// Repeating the same install leaves the existing file in place.
func InstallNativeManifest(browser, extensionID string) (NativeManifestStatus, error) {
	target, err := BrowserTargetFor(browser)
	if err != nil {
		return NativeManifestStatus{}, err
	}
	if err := ValidateExtensionID(extensionID); err != nil {
		return NativeManifestStatus{}, err
	}
	host, err := HostBinary()
	if err != nil {
		return NativeManifestStatus{}, err
	}
	raw, err := json.MarshalIndent(nativeManifestFile{
		Name:           protocol.NativeHost,
		Description:    "Cake Chrome native host",
		Path:           host,
		Type:           "stdio",
		AllowedOrigins: []string{ExtensionOrigin(extensionID)},
	}, "", "  ")
	if err != nil {
		return NativeManifestStatus{}, err
	}
	raw = append(raw, '\n')
	path := filepath.Join(target.Dir, ManifestName())
	status := NativeManifestStatus{
		Path:        path,
		Browser:     target.Name,
		ExtensionID: extensionID,
		HostPath:    host,
		Installed:   true,
	}
	changed, err := writeNativeManifest(path, raw)
	if err != nil {
		return NativeManifestStatus{}, err
	}
	status.Changed = changed
	return status, nil
}

// RemoveNativeManifest removes only Cake Chrome's manifest for one browser.
func RemoveNativeManifest(browser string) (NativeManifestStatus, error) {
	target, err := BrowserTargetFor(browser)
	if err != nil {
		return NativeManifestStatus{}, err
	}
	path := filepath.Join(target.Dir, ManifestName())
	status := NativeManifestStatus{Path: path, Browser: target.Name}
	info, err := os.Lstat(path)
	switch {
	case errors.Is(err, os.ErrNotExist):
		return status, nil
	case err != nil:
		return NativeManifestStatus{}, err
	case info.IsDir():
		return NativeManifestStatus{}, fmt.Errorf("native manifest %s is a directory", path)
	}
	if err := os.Remove(path); err != nil {
		return NativeManifestStatus{}, err
	}
	status.Installed = true
	status.Changed = true
	return status, nil
}

func ValidateExtensionID(extensionID string) error {
	if len(extensionID) != 32 {
		return fmt.Errorf("invalid extension ID %q: want exactly 32 characters", extensionID)
	}
	for _, character := range extensionID {
		if character < 'a' || character > 'p' {
			return fmt.Errorf("invalid extension ID %q: characters must be a-p", extensionID)
		}
	}
	return nil
}

func ExtensionOrigin(extensionID string) string {
	return "chrome-extension://" + extensionID + "/"
}

func writeNativeManifest(path string, raw []byte) (bool, error) {
	if info, err := os.Lstat(path); err == nil {
		if info.Mode().IsRegular() {
			existing, readErr := os.ReadFile(path)
			if readErr == nil && bytes.Equal(existing, raw) && info.Mode().Perm() == nativeManifestMode {
				return false, nil
			}
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return false, err
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return false, err
	}
	tmp, err := os.CreateTemp(dir, ".cake-chrome-manifest-*.tmp")
	if err != nil {
		return false, err
	}
	tmpPath := tmp.Name()
	defer func() { _ = os.Remove(tmpPath) }()
	if err := tmp.Chmod(nativeManifestMode); err != nil {
		_ = tmp.Close()
		return false, err
	}
	if _, err := tmp.Write(raw); err != nil {
		_ = tmp.Close()
		return false, err
	}
	if err := tmp.Close(); err != nil {
		return false, err
	}
	if err := os.Rename(tmpPath, path); err != nil {
		return false, err
	}
	if err := os.Chmod(path, nativeManifestMode); err != nil {
		return false, err
	}
	return true, nil
}

func browserTargets() ([]BrowserTarget, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil, err
	}
	switch runtime.GOOS {
	case "darwin":
		base := filepath.Join(home, "Library", "Application Support")
		return []BrowserTarget{
			{Name: "chrome", Dir: filepath.Join(base, "Google", "Chrome", "NativeMessagingHosts")},
			{Name: "chrome-beta", Dir: filepath.Join(base, "Google", "Chrome Beta", "NativeMessagingHosts")},
			{Name: "chrome-dev", Dir: filepath.Join(base, "Google", "Chrome Dev", "NativeMessagingHosts")},
			{Name: "chrome-canary", Dir: filepath.Join(base, "Google", "Chrome Canary", "NativeMessagingHosts")},
			{Name: "chromium", Dir: filepath.Join(base, "Chromium", "NativeMessagingHosts")},
			{Name: "edge", Dir: filepath.Join(base, "Microsoft Edge", "NativeMessagingHosts")},
			{Name: "brave", Dir: filepath.Join(base, "BraveSoftware", "Brave-Browser", "NativeMessagingHosts")},
		}, nil
	case "linux":
		base := filepath.Join(home, ".config")
		return []BrowserTarget{
			{Name: "chrome", Dir: filepath.Join(base, "google-chrome", "NativeMessagingHosts")},
			{Name: "chromium", Dir: filepath.Join(base, "chromium", "NativeMessagingHosts")},
			{Name: "edge", Dir: filepath.Join(base, "microsoft-edge", "NativeMessagingHosts")},
			{Name: "brave", Dir: filepath.Join(base, "BraveSoftware", "Brave-Browser", "NativeMessagingHosts")},
		}, nil
	default:
		return nil, fmt.Errorf("native-messaging manifest install is unsupported on %s", runtime.GOOS)
	}
}
