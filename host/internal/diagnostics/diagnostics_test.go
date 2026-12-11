package diagnostics

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/travisennis/cake-chrome/host/internal/config"
	"github.com/travisennis/cake-chrome/host/internal/protocol"
)

const fakeCake = `#!/bin/sh
set -eu
case "$1" in
  --version)
    printf '%s\n' 'cake 0.0.0-qa'
    ;;
  debug)
    if [ -n "${FAKE_CAKE_ARGS:-}" ]; then
      printf '%s\n' "$@" > "$FAKE_CAKE_ARGS"
    fi
    cat "$FAKE_CAKE_CONFIG"
    ;;
  *)
    exit 2
    ;;
esac
`

func TestRunPageReportsPrivateCredentialWithoutSecrets(t *testing.T) {
	const secret = "diagnostics-file-secret-do-not-print"
	root := t.TempDir()
	fake := writeFakeCake(t, root, `{"status":"ok","data":{"model":{"name":"fake-model","source":"default_model","configured":true,"credential":{"name":"FAKE_API_KEY","present":true}}}}`)
	if _, err := config.SetEnvironmentValue(root, "FAKE_API_KEY", secret); err != nil {
		t.Fatal(err)
	}

	report := Run(context.Background(), Options{
		Root:          root,
		CakeBin:       fake,
		Mode:          "page",
		DaemonVersion: "test",
	})
	if report.Mode != "page" || report.Workspace != "" {
		t.Fatalf("report mode/workspace = %q/%q", report.Mode, report.Workspace)
	}
	checkNamed(t, report, checkHost, statusOK, "test")
	checkNamed(t, report, checkCake, statusOK, "")
	checkNamed(t, report, checkCakeVersion, statusOK, "cake 0.0.0-qa")
	checkNamed(t, report, checkEnvFile, statusOK, "1 environment value(s)")
	checkNamed(t, report, checkModel, statusOK, "fake-model")
	checkNamed(t, report, checkCredential, statusOK, "available from the private environment file")
	if hasCheck(report, checkApproval) {
		t.Fatal("page mode reported an approval check")
	}
	assertNoSecret(t, report, secret, "FAKE_API_KEY")
}

func TestRunProcessOnlyAndMissingCredential(t *testing.T) {
	const secret = "diagnostics-process-secret-do-not-print"
	for _, test := range []struct {
		name    string
		config  string
		present bool
		want    string
	}{
		{
			name:    "process only",
			config:  `{"status":"ok","data":{"model":{"name":"fake-model","source":"default_model","configured":true,"credential":{"name":"FAKE_API_KEY","present":true}}}}`,
			present: true,
			want:    "available only in the process environment",
		},
		{
			name:    "missing",
			config:  `{"status":"ok","data":{"model":{"name":"fake-model","source":"default_model","configured":true,"credential":{"name":"FAKE_API_KEY","present":false}}}}`,
			present: false,
			want:    "missing from the process environment and private environment file",
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			root := t.TempDir()
			fake := writeFakeCake(t, root, test.config)
			if test.present {
				t.Setenv("FAKE_API_KEY", secret)
			}
			report := Run(context.Background(), Options{
				Root:          root,
				CakeBin:       fake,
				Mode:          "page",
				DaemonVersion: "test",
			})
			credential := checkNamed(t, report, checkCredential, statusWarn, test.want)
			if !strings.Contains(credential.Action, "cake-chrome-host doctor") {
				t.Fatalf("credential action is not actionable: %+v", credential)
			}
			assertNoSecret(t, report, secret, "FAKE_API_KEY")
		})
	}
}

func TestRunUnsafeEnvironmentFileHidesNames(t *testing.T) {
	const secret = "diagnostics-unsafe-secret-do-not-print"
	root := t.TempDir()
	fake := writeFakeCake(t, root, `{"status":"ok","data":{"model":{"name":"fake-model","source":"default_model","configured":true,"credential":{"name":"FAKE_API_KEY","present":true}}}}`)
	if err := os.WriteFile(config.EnvironmentPath(root), []byte("FAKE_API_KEY="+secret+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	report := Run(context.Background(), Options{
		Root:          root,
		CakeBin:       fake,
		Mode:          "page",
		DaemonVersion: "test",
	})
	env := checkNamed(t, report, checkEnvFile, statusFail, "unsafe or malformed")
	if !strings.Contains(env.Action, "cake-chrome-host doctor") {
		t.Fatalf("env-file action is not actionable: %+v", env)
	}
	checkNamed(t, report, checkCredential, statusWarn, "unknown until the private environment file is fixed")
	assertNoSecret(t, report, secret, "FAKE_API_KEY")
}

func TestRunProjectChecksApprovalHook(t *testing.T) {
	root := t.TempDir()
	workspace := filepath.Join(root, "project")
	if err := os.MkdirAll(workspace, 0o755); err != nil {
		t.Fatal(err)
	}
	fake := writeFakeCake(t, root, `{"status":"ok","data":{"model":{"name":"project-model","source":"project_config","configured":true,"credential":{"name":"FAKE_API_KEY","present":true}}}}`)
	argsPath := filepath.Join(root, "args")
	t.Setenv("FAKE_CAKE_ARGS", argsPath)
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	t.Setenv("CAKE_CHROME_HOST_BIN", writeHost(t, root))

	report := Run(context.Background(), Options{
		Root:          root,
		CakeBin:       fake,
		Workspace:     workspace,
		Mode:          "project",
		DaemonVersion: "test",
	})
	checkNamed(t, report, checkApproval, statusFail, "requires the approval hook")
	if report.Mode != "project" || report.Workspace != workspace {
		t.Fatalf("report mode/workspace = %q/%q", report.Mode, report.Workspace)
	}
	args, err := os.ReadFile(argsPath)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(args), "--no-project-config") {
		t.Fatalf("project diagnostics used page-mode flags: %s", args)
	}
	if _, err := config.InstallApprovalHook(); err != nil {
		t.Fatal(err)
	}
	report = Run(context.Background(), Options{
		Root:          root,
		CakeBin:       fake,
		Workspace:     workspace,
		Mode:          "project",
		DaemonVersion: "test",
	})
	checkNamed(t, report, checkApproval, statusOK, "installed")
}

func TestRunMissingCake(t *testing.T) {
	root := t.TempDir()
	report := Run(context.Background(), Options{
		Root:          root,
		CakeBin:       filepath.Join(root, "missing-cake"),
		Mode:          "page",
		DaemonVersion: "test",
	})
	checkNamed(t, report, checkCake, statusFail, "not found")
	checkNamed(t, report, checkModel, statusWarn, "not checked")
	assertNoSecret(t, report, "missing-cake")
}

func writeFakeCake(t *testing.T, root, modelConfig string) string {
	t.Helper()
	configPath := filepath.Join(root, "model.json")
	if err := os.WriteFile(configPath, []byte(modelConfig), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("FAKE_CAKE_CONFIG", configPath)
	path := filepath.Join(root, "fake-cake")
	if err := os.WriteFile(path, []byte(fakeCake), 0o700); err != nil {
		t.Fatal(err)
	}
	return path
}

func writeHost(t *testing.T, root string) string {
	t.Helper()
	path := filepath.Join(root, "cake-chrome-host")
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	return path
}

func checkNamed(t *testing.T, report protocol.DiagnosticsReport, id, status, contains string) protocol.DiagnosticCheck {
	t.Helper()
	for _, check := range report.Checks {
		if check.ID != id {
			continue
		}
		if check.Status != status {
			t.Fatalf("%s check status = %q, want %q: %+v", id, check.Status, status, check)
		}
		if contains != "" && !strings.Contains(check.Summary+" "+check.Detail+" "+check.Action, contains) {
			t.Fatalf("%s check does not contain %q: %+v", id, contains, check)
		}
		return check
	}
	t.Fatalf("report has no %s check: %+v", id, report.Checks)
	return protocol.DiagnosticCheck{}
}

func hasCheck(report protocol.DiagnosticsReport, id string) bool {
	for _, check := range report.Checks {
		if check.ID == id {
			return true
		}
	}
	return false
}

func assertNoSecret(t *testing.T, report protocol.DiagnosticsReport, values ...string) {
	t.Helper()
	raw, err := json.Marshal(report)
	if err != nil {
		t.Fatal(err)
	}
	for _, value := range values {
		if strings.Contains(string(raw), value) {
			t.Fatalf("diagnostics report leaked %q: %s", value, raw)
		}
	}
}
