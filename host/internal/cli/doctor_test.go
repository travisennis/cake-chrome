//go:build unix

package cli

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/travisennis/cake-chrome/host/internal/config"
)

func TestDoctorValidatesNativeManifest(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, ".config"))
	t.Setenv("CAKE_CHROME_STATE_DIR", filepath.Join(home, "state"))
	t.Setenv("CAKE_CHROME_NO_AUTOSTART", "1")

	fakeCake := filepath.Join(home, "cake")
	writeExecutable(t, fakeCake, "#!/bin/sh\nprintf 'cake 0.0.0-qa\\n'\n")
	t.Setenv("CAKE_BIN", fakeCake)

	host := filepath.Join(home, "bin", "cake-chrome-host")
	writeExecutable(t, host, "#!/bin/sh\n")
	t.Setenv("CAKE_CHROME_HOST_BIN", host)

	work := t.TempDir()
	extension := filepath.Join(work, "dist", "extension")
	if err := os.MkdirAll(extension, 0o755); err != nil {
		t.Fatal(err)
	}
	extensionManifest := filepath.Join(extension, "manifest.json")
	if err := os.WriteFile(extensionManifest, []byte(`{
  "manifest_version": 3,
  "version": "9.9.9",
  "permissions": ["nativeMessaging"]
}`), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Chdir(work)

	extensionID, source, err := extensionIDForManifest(extensionManifest, "")
	if err != nil {
		t.Fatal(err)
	}
	if source != "unpacked path" {
		t.Fatalf("extension ID source = %q", source)
	}
	if _, err := config.InstallNativeManifest("chrome", extensionID); err != nil {
		t.Fatal(err)
	}

	report, failed := doctor("")
	if failed {
		t.Fatalf("doctor failed with a valid manifest: %+v", report.Checks)
	}
	extensionCheck := checkNamed(t, report, "extension-id")
	if extensionCheck.Status != "ok" || !strings.Contains(extensionCheck.Detail, extensionID) {
		t.Fatalf("extension-id check = %+v", extensionCheck)
	}
	nativeCheck := checkNamed(t, report, "native-manifest")
	if nativeCheck.Status != "ok" ||
		!strings.Contains(nativeCheck.Detail, host) ||
		!strings.Contains(nativeCheck.Detail, extensionID) {
		t.Fatalf("native-manifest check = %+v", nativeCheck)
	}

	otherID := strings.Repeat("b", 32)
	if _, err := config.InstallNativeManifest("chrome", otherID); err != nil {
		t.Fatal(err)
	}
	report, failed = doctor("")
	if !failed {
		t.Fatal("doctor accepted a manifest origin that does not match the extension")
	}
	nativeCheck = checkNamed(t, report, "native-manifest")
	if nativeCheck.Status != "fail" || !strings.Contains(nativeCheck.Detail, "does not match extension ID") {
		t.Fatalf("origin mismatch check = %+v", nativeCheck)
	}

	report, failed = doctor(otherID)
	if failed {
		t.Fatalf("doctor rejected an explicitly configured extension ID: %+v", report.Checks)
	}
	if check := checkNamed(t, report, "extension-id"); !strings.Contains(check.Detail, "(configured)") {
		t.Fatalf("configured extension-id check = %+v", check)
	}

	if _, err := config.InstallNativeManifest("chrome", extensionID); err != nil {
		t.Fatal(err)
	}
	staleHost := filepath.Join(home, "bin", "stale-cake-chrome-host")
	writeExecutable(t, staleHost, "#!/bin/sh\n")
	t.Setenv("CAKE_CHROME_HOST_BIN", staleHost)
	report, failed = doctor(extensionID)
	if !failed {
		t.Fatal("doctor accepted a manifest with a stale host path")
	}
	nativeCheck = checkNamed(t, report, "native-manifest")
	if nativeCheck.Status != "fail" || !strings.Contains(nativeCheck.Detail, "is stale") {
		t.Fatalf("stale host path check = %+v", nativeCheck)
	}
}

func TestExtensionIDFromOrigin(t *testing.T) {
	valid := strings.Repeat("a", 32)
	if id, err := extensionIDFromOrigin("chrome-extension://" + valid + "/"); err != nil || id != valid {
		t.Fatalf("valid origin: id = %q, err = %v", id, err)
	}
	for _, origin := range []string{
		"https://example.com/",
		"chrome-extension://" + valid,
		"chrome-extension://" + strings.Repeat("q", 32) + "/",
		"chrome-extension://" + strings.Repeat("a", 31) + "/",
		"chrome-extension://" + valid + "/panel.html",
	} {
		if _, err := extensionIDFromOrigin(origin); err == nil {
			t.Fatalf("extensionIDFromOrigin accepted %q", origin)
		}
	}
}

func TestExtensionIDFromDigest(t *testing.T) {
	if got := extensionIDFromDigest([32]byte{}); got != strings.Repeat("a", 32) {
		t.Fatalf("zero digest ID = %q", got)
	}
}

func TestFindExtensionManifestPrefersDist(t *testing.T) {
	work := t.TempDir()
	t.Chdir(work)
	for _, dir := range []string{"dist/extension", "extension"} {
		path := filepath.Join(work, dir, "manifest.json")
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(`{"manifest_version":3}`), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	path, err := findExtensionManifest()
	if err != nil {
		t.Fatal(err)
	}
	if want := filepath.Join(work, "dist", "extension", "manifest.json"); path != want {
		t.Fatalf("findExtensionManifest = %q, want %q", path, want)
	}
}

func checkNamed(t *testing.T, report doctorReport, name string) doctorCheck {
	t.Helper()
	for _, check := range report.Checks {
		if check.Name == name {
			return check
		}
	}
	t.Fatalf("doctor report has no %s check: %+v", name, report.Checks)
	return doctorCheck{}
}

func writeExecutable(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o700); err != nil {
		t.Fatal(err)
	}
}
