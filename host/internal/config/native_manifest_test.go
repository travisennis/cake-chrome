//go:build unix

package config

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestNativeManifestInstallIsIdempotent(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	host := filepath.Join(t.TempDir(), "cake-chrome-host")
	if err := os.WriteFile(host, []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CAKE_CHROME_HOST_BIN", host)
	extensionID := strings.Repeat("a", 32)

	first, err := InstallNativeManifest("chrome", extensionID)
	if err != nil {
		t.Fatal(err)
	}
	if !first.Installed || !first.Changed {
		t.Fatalf("first install = %+v", first)
	}
	if !strings.HasPrefix(first.Path, home+string(filepath.Separator)) {
		t.Fatalf("manifest path = %q, want under %q", first.Path, home)
	}
	info, err := os.Stat(first.Path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != nativeManifestMode {
		t.Fatalf("manifest mode = %04o, want %04o", info.Mode().Perm(), nativeManifestMode)
	}

	var manifest nativeManifestFile
	raw, err := os.ReadFile(first.Path)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &manifest); err != nil {
		t.Fatal(err)
	}
	if manifest.Path != host {
		t.Fatalf("manifest host = %q, want %q", manifest.Path, host)
	}
	if len(manifest.AllowedOrigins) != 1 || manifest.AllowedOrigins[0] != ExtensionOrigin(extensionID) {
		t.Fatalf("allowed origins = %v", manifest.AllowedOrigins)
	}

	second, err := InstallNativeManifest("chrome", extensionID)
	if err != nil {
		t.Fatal(err)
	}
	if second.Changed {
		t.Fatalf("repeated install changed the manifest: %+v", second)
	}
	after, err := os.Stat(second.Path)
	if err != nil {
		t.Fatal(err)
	}
	if !os.SameFile(info, after) {
		t.Fatal("repeated install rewrote the manifest")
	}
}

func TestNativeManifestInstallRepairsAndUpdates(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	host := filepath.Join(t.TempDir(), "cake-chrome-host")
	if err := os.WriteFile(host, []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CAKE_CHROME_HOST_BIN", host)

	first, err := InstallNativeManifest("chrome", strings.Repeat("a", 32))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(first.Path, 0o600); err != nil {
		t.Fatal(err)
	}
	repaired, err := InstallNativeManifest("chrome", strings.Repeat("a", 32))
	if err != nil {
		t.Fatal(err)
	}
	if !repaired.Changed {
		t.Fatalf("mode repair was reported unchanged: %+v", repaired)
	}
	info, err := os.Stat(repaired.Path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != nativeManifestMode {
		t.Fatalf("repaired mode = %04o, want %04o", info.Mode().Perm(), nativeManifestMode)
	}

	otherID := strings.Repeat("b", 32)
	updated, err := InstallNativeManifest("chrome", otherID)
	if err != nil {
		t.Fatal(err)
	}
	if !updated.Changed {
		t.Fatalf("extension change was reported unchanged: %+v", updated)
	}
	raw, err := os.ReadFile(updated.Path)
	if err != nil {
		t.Fatal(err)
	}
	var manifest nativeManifestFile
	if err := json.Unmarshal(raw, &manifest); err != nil {
		t.Fatal(err)
	}
	if len(manifest.AllowedOrigins) != 1 || manifest.AllowedOrigins[0] != ExtensionOrigin(otherID) {
		t.Fatalf("updated allowed origins = %v", manifest.AllowedOrigins)
	}
}

func TestRemoveNativeManifestOnlyRemovesCakeManifest(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	host := filepath.Join(t.TempDir(), "cake-chrome-host")
	if err := os.WriteFile(host, []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CAKE_CHROME_HOST_BIN", host)
	status, err := InstallNativeManifest("chrome", strings.Repeat("a", 32))
	if err != nil {
		t.Fatal(err)
	}
	other := filepath.Join(filepath.Dir(status.Path), "com.example.other.json")
	if err := os.WriteFile(other, []byte("{}\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	removed, err := RemoveNativeManifest("chrome")
	if err != nil {
		t.Fatal(err)
	}
	if !removed.Installed || !removed.Changed {
		t.Fatalf("remove = %+v", removed)
	}
	if _, err := os.Stat(status.Path); !os.IsNotExist(err) {
		t.Fatalf("Cake manifest still exists or stat failed: %v", err)
	}
	if _, err := os.Stat(other); err != nil {
		t.Fatalf("unrelated manifest was removed: %v", err)
	}

	again, err := RemoveNativeManifest("chrome")
	if err != nil {
		t.Fatal(err)
	}
	if again.Installed || again.Changed {
		t.Fatalf("repeated remove = %+v", again)
	}
}

func TestDefaultExtensionIDIsValid(t *testing.T) {
	if err := ValidateExtensionID(DefaultExtensionID); err != nil {
		t.Fatal(err)
	}
}

func TestNativeManifestRejectsInvalidExtensionID(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	host := filepath.Join(t.TempDir(), "cake-chrome-host")
	if err := os.WriteFile(host, []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CAKE_CHROME_HOST_BIN", host)

	for _, extensionID := range []string{
		"",
		"short",
		strings.Repeat("a", 31),
		strings.Repeat("a", 33),
		strings.Repeat("a", 31) + "z",
		strings.Repeat("A", 32),
		strings.Repeat("a", 31) + "*",
	} {
		t.Run(extensionID, func(t *testing.T) {
			if _, err := InstallNativeManifest("chrome", extensionID); err == nil {
				t.Fatalf("InstallNativeManifest accepted %q", extensionID)
			}
		})
	}
}

func TestNativeManifestBrowserTargets(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	names := NativeManifestBrowsers()
	if len(names) == 0 {
		t.Fatal("NativeManifestBrowsers returned no names")
	}
	seen := make(map[string]string, len(names))
	for _, name := range names {
		target, err := BrowserTargetFor(strings.ToUpper(name))
		if err != nil {
			t.Fatalf("BrowserTargetFor(%q): %v", name, err)
		}
		if target.Name != name {
			t.Fatalf("target name = %q, want %q", target.Name, name)
		}
		if !strings.HasPrefix(target.Dir, home+string(filepath.Separator)) {
			t.Fatalf("%s manifest dir = %q, want under %q", name, target.Dir, home)
		}
		if other, ok := seen[target.Dir]; ok {
			t.Fatalf("%s and %s share manifest dir %q", name, other, target.Dir)
		}
		seen[target.Dir] = name
	}
}

func TestNativeManifestRejectsUnknownBrowser(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	if _, err := InstallNativeManifest("firefox", strings.Repeat("a", 32)); err == nil {
		t.Fatal("InstallNativeManifest accepted an unsupported browser")
	}
	if names := NativeManifestBrowsers(); len(names) == 0 {
		t.Fatal("NativeManifestBrowsers returned no names")
	}
}

func TestNativeManifestReplacesSymlinkWithoutTouchingTarget(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	host := filepath.Join(t.TempDir(), "cake-chrome-host")
	if err := os.WriteFile(host, []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CAKE_CHROME_HOST_BIN", host)
	target, err := BrowserTargetFor("chrome")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(target.Dir, 0o755); err != nil {
		t.Fatal(err)
	}
	manifestPath := filepath.Join(target.Dir, ManifestName())
	linkTarget := filepath.Join(t.TempDir(), "link-target.json")
	if err := os.WriteFile(linkTarget, []byte("{\"name\":\"keep-me\"}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(linkTarget, manifestPath); err != nil {
		t.Fatal(err)
	}

	status, err := InstallNativeManifest("chrome", strings.Repeat("a", 32))
	if err != nil {
		t.Fatal(err)
	}
	if !status.Changed {
		t.Fatal("symlink install was reported unchanged")
	}
	info, err := os.Lstat(status.Path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		t.Fatal("install left the manifest path as a symlink")
	}
	raw, err := os.ReadFile(linkTarget)
	if err != nil {
		t.Fatal(err)
	}
	if string(raw) != "{\"name\":\"keep-me\"}\n" {
		t.Fatalf("install wrote through the symlink: %s", raw)
	}
}
