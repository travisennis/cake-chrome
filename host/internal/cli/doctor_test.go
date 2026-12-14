//go:build unix

package cli

import (
	"encoding/json"
	"net"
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
	writeFakeCake(t, fakeCake, `{"status":"ok","data":{"model":{"name":"fake-model","source":"default_model","configured":true,"credential":{"source":"environment","name":"FAKE_API_KEY","present":true}}}}`)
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
	if nativeCheck.Status != "fail" || !strings.Contains(nativeCheck.Detail, "is stale") || !strings.Contains(nativeCheck.Detail, "run cake-chrome-host install") {
		t.Fatalf("stale host path check = %+v", nativeCheck)
	}
}

func TestDoctorDetectsStaleApprovalHook(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, ".config"))
	t.Setenv("CAKE_CHROME_STATE_DIR", filepath.Join(home, "state"))
	t.Setenv("CAKE_CHROME_NO_AUTOSTART", "1")

	fakeCake := filepath.Join(home, "cake")
	writeFakeCake(t, fakeCake, `{"status":"ok","data":{"model":{"name":"fake-model","source":"default_model","configured":true,"credential":null}}}`)
	t.Setenv("CAKE_BIN", fakeCake)

	oldHost := filepath.Join(home, "old", "cake-chrome-host")
	if err := os.MkdirAll(filepath.Dir(oldHost), 0o755); err != nil {
		t.Fatal(err)
	}
	writeExecutable(t, oldHost, "#!/bin/sh\n")
	t.Setenv("CAKE_CHROME_HOST_BIN", oldHost)
	if _, err := config.InstallApprovalHook(); err != nil {
		t.Fatal(err)
	}

	newHost := filepath.Join(home, "bin", "cake-chrome-host")
	if err := os.MkdirAll(filepath.Dir(newHost), 0o755); err != nil {
		t.Fatal(err)
	}
	writeExecutable(t, newHost, "#!/bin/sh\nexit 0\n")
	t.Setenv("CAKE_CHROME_HOST_BIN", newHost)
	extensionID := strings.Repeat("a", 32)
	if _, err := config.InstallNativeManifest("chrome", extensionID); err != nil {
		t.Fatal(err)
	}

	report, _ := doctor(extensionID)
	approvalCheck := checkNamed(t, report, "approvals")
	if approvalCheck.Status != "warn" ||
		!strings.Contains(approvalCheck.Detail, "different host binary") ||
		!strings.Contains(approvalCheck.Detail, "run cake-chrome-host install") {
		t.Fatalf("stale approval check = %+v", approvalCheck)
	}
}

func TestCheckDaemonDetectsStaleBuild(t *testing.T) {
	root := filepath.Join(t.TempDir(), "state")
	t.Setenv("CAKE_CHROME_STATE_DIR", root)
	if err := config.EnsureRoot(root); err != nil {
		t.Fatal(err)
	}
	host := filepath.Join(t.TempDir(), "cake-chrome-host")
	if err := os.WriteFile(host, []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CAKE_CHROME_HOST_BIN", host)

	socketFile, err := os.CreateTemp("/tmp", "cake-chrome-doctor-*.sock")
	if err != nil {
		t.Fatal(err)
	}
	socket := socketFile.Name()
	_ = socketFile.Close()
	_ = os.Remove(socket)
	t.Setenv("CAKE_CHROME_SOCKET", socket)
	t.Cleanup(func() { _ = os.Remove(socket) })
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = listener.Close() }()

	state, err := config.NewDaemonState("stale-build")
	if err != nil {
		t.Fatal(err)
	}
	if err := config.WriteDaemonState(root, state); err != nil {
		t.Fatal(err)
	}
	check := daemonCheck(t, root)
	if check.Status != "warn" || !strings.Contains(check.Detail, "does not match this host") || !strings.Contains(check.Detail, "cake-chrome-host install") {
		t.Fatalf("stale daemon check = %+v", check)
	}

	if err := config.RemoveDaemonState(root); err != nil {
		t.Fatal(err)
	}
	check = daemonCheck(t, root)
	if check.Status != "warn" || !strings.Contains(check.Detail, "without build metadata") || !strings.Contains(check.Detail, "cake-chrome-host install") {
		t.Fatalf("metadata-free daemon check = %+v", check)
	}
}

func daemonCheck(t *testing.T, root string) doctorCheck {
	t.Helper()
	var check doctorCheck
	checkDaemon(root, func(name, status, detail string) {
		check = doctorCheck{Name: name, Status: status, Detail: detail}
	})
	if check.Name != "daemon" {
		t.Fatalf("daemon check name = %q", check.Name)
	}
	return check
}

func TestDoctorReportsCakeEnvironment(t *testing.T) {
	const secret = "doctor-test-secret-do-not-print"
	tests := []struct {
		name             string
		config           string
		exitCode         string
		modelStatus      string
		modelDetail      string
		credentialStatus string
		credentialDetail string
	}{
		{
			name:             "configured with credential",
			config:           `{"status":"ok","data":{"model":{"name":"fake-model","source":"default_model","configured":true,"credential":{"source":"environment","name":"FAKE_API_KEY","present":true,"value":"` + secret + `"}}}}`,
			exitCode:         "0",
			modelStatus:      "ok",
			modelDetail:      "fake-model (from default_model; page mode)",
			credentialStatus: "warn",
			credentialDetail: "FAKE_API_KEY is set only in the process environment",
		},
		{
			name:             "missing credential",
			config:           `{"status":"ok","data":{"model":{"name":"fake-model","source":"default_model","configured":true,"credential":{"source":"environment","name":"FAKE_API_KEY","present":false}}}}`,
			exitCode:         "0",
			modelStatus:      "ok",
			modelDetail:      "fake-model (from default_model; page mode)",
			credentialStatus: "warn",
			credentialDetail: "FAKE_API_KEY is not set",
		},
		{
			name:        "unconfigured model",
			config:      `{"status":"ok","data":{"model":{"name":"missing-model","source":"default_model","configured":false,"credential":null}}}`,
			exitCode:    "0",
			modelStatus: "warn",
			modelDetail: "not configured",
		},
		{
			name:        "no model selected",
			config:      `{"status":"ok","data":{"model":{"name":null,"source":null,"configured":false,"credential":null}}}`,
			exitCode:    "0",
			modelStatus: "warn",
			modelDetail: "no model selected",
		},
		{
			name:        "debug config failure",
			config:      `{"status":"ok","data":{"model":{}}}`,
			exitCode:    "1",
			modelStatus: "warn",
			modelDetail: "cake debug config failed",
		},
		{
			name:        "invalid debug config JSON",
			config:      `{"status":"ok","data":`,
			exitCode:    "0",
			modelStatus: "warn",
			modelDetail: "invalid JSON",
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			home := t.TempDir()
			t.Setenv("HOME", home)
			t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, ".config"))
			t.Setenv("CAKE_CHROME_STATE_DIR", filepath.Join(home, "state"))
			t.Setenv("CAKE_CHROME_NO_AUTOSTART", "1")
			t.Setenv("FAKE_API_KEY", secret)
			t.Setenv("FAKE_CAKE_DEBUG_EXIT", test.exitCode)

			host := filepath.Join(home, "bin", "cake-chrome-host")
			writeExecutable(t, host, "#!/bin/sh\n")
			t.Setenv("CAKE_CHROME_HOST_BIN", host)

			fakeCake := filepath.Join(home, "cake")
			writeFakeCake(t, fakeCake, test.config)
			t.Setenv("CAKE_BIN", fakeCake)
			argsPath := filepath.Join(home, "args")
			t.Setenv("FAKE_CAKE_ARGS", argsPath)
			t.Chdir(t.TempDir())

			report, _ := doctor("")
			modelCheck := checkNamed(t, report, "model")
			if modelCheck.Status != test.modelStatus || !strings.Contains(modelCheck.Detail, test.modelDetail) {
				t.Fatalf("model check = %+v, want status %q and detail %q", modelCheck, test.modelStatus, test.modelDetail)
			}
			if test.credentialStatus != "" {
				credentialCheck := checkNamed(t, report, "credential")
				if credentialCheck.Status != test.credentialStatus || !strings.Contains(credentialCheck.Detail, test.credentialDetail) {
					t.Fatalf("credential check = %+v, want status %q and detail %q", credentialCheck, test.credentialStatus, test.credentialDetail)
				}
			}

			raw, err := json.Marshal(report)
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(string(raw), secret) {
				t.Fatalf("doctor report leaked the credential value: %s", raw)
			}

			if test.name == "configured with credential" {
				args, err := os.ReadFile(argsPath)
				if err != nil {
					t.Fatal(err)
				}
				got := strings.Fields(string(args))
				want := []string{"debug", "config", "--json", "--no-project-config", "--no-tools", "--no-skills"}
				if strings.Join(got, " ") != strings.Join(want, " ") {
					t.Fatalf("cake debug config args = %v, want %v", got, want)
				}
			}
		})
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

func writeFakeCake(t *testing.T, path, config string) {
	t.Helper()
	configPath := path + ".json"
	if err := os.WriteFile(configPath, []byte(config), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("FAKE_CAKE_CONFIG", configPath)
	writeExecutable(t, path, `#!/bin/sh
case "$1" in
  --version|-version|version)
    printf 'cake 0.0.0-qa\n'
    ;;
  debug)
    if [ -n "${FAKE_CAKE_ARGS:-}" ]; then
      printf '%s\n' "$@" >"$FAKE_CAKE_ARGS"
    fi
    if [ "${FAKE_CAKE_DEBUG_EXIT:-0}" != "0" ]; then
      printf 'failure: %s\n' "${FAKE_API_KEY:-}" >&2
      exit "$FAKE_CAKE_DEBUG_EXIT"
    fi
    cat "$FAKE_CAKE_CONFIG"
    ;;
  *)
    exit 2
    ;;
esac
`)
}

func TestDoctorReportsPrivateEnvironment(t *testing.T) {
	const processSecret = "doctor-process-secret-do-not-print"
	const fileSecret = "doctor-file-secret-do-not-print"
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, ".config"))
	root := filepath.Join(home, "state")
	t.Setenv("CAKE_CHROME_STATE_DIR", root)
	t.Setenv("CAKE_CHROME_NO_AUTOSTART", "1")
	t.Setenv("FAKE_API_KEY", processSecret)

	host := filepath.Join(home, "bin", "cake-chrome-host")
	writeExecutable(t, host, "#!/bin/sh\n")
	t.Setenv("CAKE_CHROME_HOST_BIN", host)

	fakeCake := filepath.Join(home, "cake")
	writeFakeCake(t, fakeCake, `{"status":"ok","data":{"model":{"name":"fake-model","source":"default_model","configured":true,"credential":{"source":"environment","name":"FAKE_API_KEY","present":true}}}}`)
	t.Setenv("CAKE_BIN", fakeCake)
	t.Chdir(t.TempDir())

	if _, err := config.SetEnvironmentValue(root, "FAKE_API_KEY", fileSecret); err != nil {
		t.Fatal(err)
	}
	report, failed := doctor("")
	if failed {
		t.Fatalf("doctor failed with a valid private environment: %+v", report.Checks)
	}
	envCheck := checkNamed(t, report, "env-file")
	if envCheck.Status != "ok" || !strings.Contains(envCheck.Detail, config.EnvironmentPath(root)) || !strings.Contains(envCheck.Detail, "1 values") {
		t.Fatalf("env-file check = %+v", envCheck)
	}
	credentialCheck := checkNamed(t, report, "credential")
	if credentialCheck.Status != "ok" || !strings.Contains(credentialCheck.Detail, "private environment file") {
		t.Fatalf("credential check = %+v", credentialCheck)
	}
	raw, err := json.Marshal(report)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), processSecret) || strings.Contains(string(raw), fileSecret) {
		t.Fatal("doctor report leaked an environment value")
	}

	if err := os.Chmod(config.EnvironmentPath(root), 0o644); err != nil {
		t.Fatal(err)
	}
	report, failed = doctor("")
	if !failed {
		t.Fatal("doctor accepted a world-readable private environment")
	}
	envCheck = checkNamed(t, report, "env-file")
	if envCheck.Status != "fail" || !strings.Contains(envCheck.Detail, "expected 0600") {
		t.Fatalf("wide env-file check = %+v", envCheck)
	}
}
