package cake

import (
	"context"
	"encoding/json"
	"errors"
	"os/exec"

	"github.com/travisennis/cake-chrome/host/internal/approval"
)

const maxConfigBytes = 1 << 20

// ModelReport is the reduced form of Cake's `debug config --json` output that
// the host uses to describe the model a turn will select. Credential values are
// never part of this report.
type ModelReport struct {
	Name       string            `json:"name"`
	Source     string            `json:"source"`
	Configured bool              `json:"configured"`
	Credential *CredentialReport `json:"credential"`
}

type CredentialReport struct {
	Name    string `json:"name"`
	Present bool   `json:"present"`
}

type configDocument struct {
	Data struct {
		Model ModelReport `json:"model"`
	} `json:"data"`
}

// InspectConfig reads the model and credential facts Cake would use for a
// page-first or project-mode turn. It never calls a model. The caller supplies
// the environment that includes the host's private environment overlay.
func InspectConfig(ctx context.Context, opts Options) (ModelReport, error) {
	if opts.Binary == "" {
		return ModelReport{}, errors.New("cake binary is empty")
	}
	args := []string{"debug", "config", "--json"}
	if !opts.ProjectMode {
		args = append(args, "--no-project-config", "--no-tools", "--no-skills")
	}
	cmd := exec.CommandContext(ctx, opts.Binary, args...)
	cmd.Dir = opts.Workspace
	cmd.Env = approval.WithoutTurn(environment(opts.Environment))
	stdout := &limitedBuffer{limit: maxConfigBytes}
	stderr := &tailBuffer{limit: stderrLimit}
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	err := cmd.Run()
	switch {
	case ctx.Err() == context.DeadlineExceeded:
		return ModelReport{}, errors.New("cake debug config timed out")
	case err != nil:
		return ModelReport{}, errors.New("cake debug config failed")
	case stdout.overflow:
		return ModelReport{}, errors.New("cake debug config output is too large")
	}
	var document configDocument
	if err := json.Unmarshal(stdout.Bytes(), &document); err != nil {
		return ModelReport{}, errors.New("cake debug config returned invalid JSON")
	}
	return document.Data.Model, nil
}
