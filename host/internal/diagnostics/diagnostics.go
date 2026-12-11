// Package diagnostics reports whether the GUI-launched host can reach Cake and
// its provider environment. It returns facts, never credential names, values,
// or model calls.
package diagnostics

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"strings"
	"time"

	"github.com/travisennis/cake-chrome/host/internal/cake"
	"github.com/travisennis/cake-chrome/host/internal/config"
	"github.com/travisennis/cake-chrome/host/internal/protocol"
)

const (
	checkHost        = "host"
	checkCake        = "cake"
	checkCakeVersion = "cake-version"
	checkEnvFile     = "env-file"
	checkModel       = "model"
	checkCredential  = "credential"
	checkApproval    = "approval"

	statusOK        = "ok"
	statusWarn      = "warn"
	statusFail      = "fail"
	defaultWait     = 5 * time.Second
	maxVersionBytes = 64 << 10
)

// Options describes the turn whose environment should be inspected. Mode is
// "page" or "project"; Workspace is the resolved page or project directory.
type Options struct {
	Root          string
	CakeBin       string
	Workspace     string
	Mode          string
	DaemonVersion string
	Environment   []string
	Timeout       time.Duration
}

// Run collects bounded checks suitable for the panel. It never returns an
// error: failures are represented as fail or warn checks so the panel can stay
// usable and show remediation.
func Run(ctx context.Context, opts Options) protocol.DiagnosticsReport {
	if opts.Mode != "project" {
		opts.Mode = "page"
	}
	if opts.Timeout <= 0 {
		opts.Timeout = defaultWait
	}
	report := protocol.DiagnosticsReport{
		Mode:      opts.Mode,
		Workspace: opts.Workspace,
		Checks:    make([]protocol.DiagnosticCheck, 0, 7),
	}
	add := func(id, status, summary, detail, action string) {
		report.Checks = append(report.Checks, protocol.DiagnosticCheck{
			ID:      clip(id, protocol.MaxDiagnosticID),
			Status:  status,
			Summary: clip(summary, protocol.MaxDiagnosticText),
			Detail:  clip(detail, protocol.MaxDiagnosticText),
			Action:  clip(action, protocol.MaxDiagnosticText),
		})
	}

	version := strings.TrimSpace(opts.DaemonVersion)
	if version == "" {
		version = "dev"
	}
	add(checkHost, statusOK,
		fmt.Sprintf("cake-chrome-host %s (protocol %d)", version, protocol.Version),
		"", "")

	baseEnvironment := opts.Environment
	if baseEnvironment == nil {
		baseEnvironment = os.Environ()
	}
	private, envPresent, envErr := config.LoadEnvironment(opts.Root)
	environment := baseEnvironment
	switch {
	case envErr != nil:
		// The loader error can include a variable name. Keep it in the host log
		// and return only the safe remediation to the extension.
		log.Printf("diagnostics: private environment file: %v", envErr)
		add(checkEnvFile, statusFail,
			"private environment file is unsafe or malformed",
			"Cake Chrome did not load the private environment file.",
			"Run `cake-chrome-host doctor` in a terminal; fix the file mode or syntax, or remove the file.")
	case envPresent:
		environment = config.MergeEnvironment(baseEnvironment, private)
		add(checkEnvFile, statusOK,
			fmt.Sprintf("%d environment value(s) available", len(private)),
			"The private file is owner-only and overrides inherited values.",
			"")
	default:
		add(checkEnvFile, statusOK,
			"no private environment file",
			"Using the process environment; Finder-launched Chrome may not inherit shell exports.",
			"")
	}

	binary := strings.TrimSpace(opts.CakeBin)
	cakeReason := ""
	if binary != "" {
		if !isExecutable(binary) {
			binary = ""
			cakeReason = "Cake was not found or is not executable"
		}
	} else {
		resolved, err := config.ResolveCake()
		if err != nil {
			cakeReason = "Cake was not found or is not executable"
		} else {
			binary = resolved
		}
	}
	if cakeReason != "" {
		add(checkCake, statusFail, cakeReason, "", "Install Cake or set `CAKE_BIN` for the host.")
	}
	if binary != "" {
		add(checkCake, statusOK, "Cake binary found", binary, "")
		if versionText, err := cakeVersion(ctx, binary, environment, opts.Timeout); err != nil {
			add(checkCakeVersion, statusWarn, "could not read the Cake version", "", "Run `cake-chrome-host doctor` for details.")
		} else {
			add(checkCakeVersion, statusOK, "Cake version", versionText, "")
		}
	}

	if binary == "" {
		add(checkModel, statusWarn, "model was not checked because Cake is unavailable", "", "Install Cake or set `CAKE_BIN` for the host.")
		add(checkCredential, statusWarn, "credential was not checked because Cake is unavailable", "", "")
	} else {
		model, modelErr := cake.InspectConfig(ctx, cake.Options{
			Binary:      binary,
			Workspace:   opts.Workspace,
			ProjectMode: opts.Mode == "project",
			Environment: environment,
		})
		if modelErr != nil {
			add(checkModel, statusWarn, "could not inspect Cake settings", "", "Run `cake-chrome-host doctor` for details.")
			add(checkCredential, statusWarn, "credential was not checked", "", "")
		} else {
			modelDetail := fmt.Sprintf("from %s; %s mode", sourceName(model.Source), opts.Mode)
			switch {
			case model.Name == "":
				add(checkModel, statusWarn, "no model is selected in Cake settings", modelDetail, "Set a model in Cake settings.")
				add(checkCredential, statusWarn, "no model is selected", "", "")
			case !model.Configured:
				add(checkModel, statusWarn, fmt.Sprintf("%s is not configured", model.Name), modelDetail, "Configure the model in Cake settings.")
				add(checkCredential, statusWarn, "credential was not checked", "", "")
			default:
				add(checkModel, statusOK, model.Name, modelDetail, "")
				if envErr != nil {
					add(checkCredential, statusWarn,
						"credential is unknown until the private environment file is fixed",
						"",
						"Run `cake-chrome-host doctor` in a terminal; fix the private environment file.")
				} else {
					addCredential(add, model, private)
				}
			}
		}
	}

	if opts.Mode == "project" {
		status, err := config.ReadApprovalHookStatus()
		switch {
		case err != nil:
			add(checkApproval, statusFail,
				"project mode cannot read the approval hook",
				"",
				"Run `cake-chrome-host doctor`; then run `cake-chrome-host approval install`.")
		case !status.Installed:
			add(checkApproval, statusFail,
				"project mode requires the approval hook",
				"The tagged PreToolUse hook is not installed.",
				"Run `cake-chrome-host approval install` in a terminal, then retry.")
		case !status.MatchesCurrent:
			add(checkApproval, statusFail,
				"the approval hook targets a different host binary",
				"",
				"Run `cake-chrome-host approval install` in a terminal, then retry.")
		default:
			add(checkApproval, statusOK, "approval hook installed", "", "")
		}
	}
	return report
}

func addCredential(add func(id, status, summary, detail, action string), model cake.ModelReport, private map[string]string) {
	if model.Credential == nil {
		add(checkCredential, statusWarn, "the selected model has no environment credential", "", "Check the model's credential in Cake settings.")
		return
	}
	name := strings.TrimSpace(model.Credential.Name)
	if name == "" {
		add(checkCredential, statusWarn, "the selected model has no named environment credential", "", "Check the model's credential in Cake settings.")
		return
	}
	if _, ok := private[name]; ok {
		add(checkCredential, statusOK,
			"available from the private environment file",
			"Finder-launched Chrome can use it.",
			"")
		return
	}
	if model.Credential.Present {
		add(checkCredential, statusWarn,
			"available only in the process environment",
			"Finder-launched Chrome will not inherit it.",
			"Run `cake-chrome-host doctor` in a terminal for the exact `env set` command.")
		return
	}
	add(checkCredential, statusWarn,
		"missing from the process environment and private environment file",
		"",
		"Run `cake-chrome-host doctor` in a terminal for the exact `env set` command.")
}

func cakeVersion(ctx context.Context, binary string, environment []string, timeout time.Duration) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, minDuration(timeout, 3*time.Second))
	defer cancel()
	cmd := exec.CommandContext(ctx, binary, "--version")
	cmd.Env = environment
	stdout := &limitedBuffer{limit: maxVersionBytes}
	cmd.Stdout = stdout
	cmd.Stderr = &limitedBuffer{limit: maxVersionBytes}
	if err := cmd.Run(); err != nil {
		return "", errors.New("cake --version failed")
	}
	line := strings.TrimSpace(stdout.String())
	if line == "" {
		return "", errors.New("cake --version printed nothing")
	}
	if newline := strings.IndexByte(line, '\n'); newline >= 0 {
		line = strings.TrimSpace(line[:newline])
	}
	return line, nil
}

func sourceName(value string) string {
	if value = strings.TrimSpace(value); value == "" {
		return "unknown"
	}
	return value
}

func isExecutable(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir() && info.Mode().Perm()&0o111 != 0
}

func clip(value string, limit int) string {
	if limit <= 0 || value == "" {
		return ""
	}
	runes := []rune(value)
	if len(runes) <= limit {
		return value
	}
	return string(runes[:limit-1]) + "…"
}

func minDuration(left, right time.Duration) time.Duration {
	if left < right {
		return left
	}
	return right
}

type limitedBuffer struct {
	bytes.Buffer
	limit    int
	overflow bool
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	if b.overflow {
		return len(p), nil
	}
	remaining := b.limit - b.Len()
	if remaining <= 0 {
		b.overflow = true
		return len(p), nil
	}
	if len(p) > remaining {
		_, _ = b.Buffer.Write(p[:remaining])
		b.overflow = true
		return len(p), nil
	}
	return b.Buffer.Write(p)
}
