//go:build unix

// Package cli implements the cake-chrome-host command line.
package cli

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"sort"
	"strings"

	"github.com/travisennis/cake-chrome/host/internal/approval"
	"github.com/travisennis/cake-chrome/host/internal/config"
	"github.com/travisennis/cake-chrome/host/internal/daemon"
	"github.com/travisennis/cake-chrome/host/internal/native"
	"github.com/travisennis/cake-chrome/host/internal/protocol"
	"github.com/travisennis/cake-chrome/host/internal/version"
)

const usage = `cake-chrome-host — native host for the Cake Chrome extension

Usage:
  cake-chrome-host native          Relay Chrome native messages to the host
  cake-chrome-host daemon run      Run the detached host in the foreground
  cake-chrome-host daemon stop     Stop the detached host
  cake-chrome-host env set NAME    Read a value from stdin into the private env file
  cake-chrome-host env unset NAME  Remove a value from the private env file
  cake-chrome-host env list [--json]
                                  List private env names, never values
  cake-chrome-host env path        Print the private env file path
  cake-chrome-host workspace list [--json]
  cake-chrome-host workspace add <path> [--name NAME]
  cake-chrome-host workspace remove <path>
  cake-chrome-host approval install|status|uninstall [--json]
  cake-chrome-host approval-hook   Internal Cake PreToolUse hook
  cake-chrome-host install [--extension-id ID] [--browser NAME]
                                  Write the native-messaging manifest
  cake-chrome-host uninstall [--browser NAME]
                                  Remove the native-messaging manifest
  cake-chrome-host doctor [--json] [--extension-id ID]
                                  Check Cake, the host, and native manifests
  cake-chrome-host version         Print the build identity

Running with no arguments is the same as "native". Chrome starts the host with
the extension origin as its only argument; the extension is the only expected
client. The host is Unix-only.
`

func Run(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	log.SetOutput(stderr)
	log.SetFlags(log.LstdFlags | log.Lmicroseconds)
	if len(args) == 0 {
		return runNative(stdin, stdout, stderr)
	}
	if len(args) == 1 && isChromeOrigin(args[0]) {
		return runNative(stdin, stdout, stderr)
	}
	switch args[0] {
	case "-h", "--help", "help":
		_, _ = io.WriteString(stdout, usage)
		return 0
	case "-version", "--version", "version":
		fmt.Fprintln(stdout, version.String())
		return 0
	case "native":
		return runNative(stdin, stdout, stderr)
	case "daemon":
		return runDaemon(args[1:], stdout, stderr)
	case "env":
		return runEnv(args[1:], stdin, stdout, stderr)
	case "workspace":
		return runWorkspace(args[1:], stdout, stderr)
	case "approval":
		return runApproval(args[1:], stdout, stderr)
	case "install":
		return runInstall(args[1:], stdout, stderr)
	case "uninstall":
		return runUninstall(args[1:], stdout, stderr)
	case "approval-hook":
		if len(args) != 1 {
			fmt.Fprintln(stderr, "usage: cake-chrome-host approval-hook")
			return 2
		}
		return approval.RunHook(context.Background(), stdin, stdout, stderr)
	case "doctor":
		return runDoctor(args[1:], stdout, stderr)
	default:
		fmt.Fprintf(stderr, "cake-chrome-host: unknown command %q\n\n%s", args[0], usage)
		return 2
	}
}

func isChromeOrigin(arg string) bool {
	return strings.HasPrefix(arg, "chrome-extension://") && strings.HasSuffix(arg, "/")
}

func runNative(stdin io.Reader, stdout, stderr io.Writer) int {
	root, err := config.Root()
	if err != nil {
		fmt.Fprintf(stderr, "cake-chrome-host: %v\n", err)
		return 1
	}
	if err := native.Run(context.Background(), root, stdin, stdout); err != nil {
		fmt.Fprintf(stderr, "cake-chrome-host: %v\n", err)
		return 1
	}
	return 0
}

func runDaemon(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprintln(stderr, "usage: cake-chrome-host daemon run|stop")
		return 2
	}
	root, err := config.Root()
	if err != nil {
		fmt.Fprintf(stderr, "cake-chrome-host: %v\n", err)
		return 1
	}
	switch args[0] {
	case "run":
		return runDaemonForeground(root, args[1:], stderr)
	case "stop":
		if len(args) != 1 {
			fmt.Fprintln(stderr, "usage: cake-chrome-host daemon stop")
			return 2
		}
		return stopDaemon(root, stdout, stderr)
	default:
		fmt.Fprintf(stderr, "cake-chrome-host: unknown daemon command %q\n", args[0])
		return 2
	}
}

func runDaemonForeground(root string, args []string, stderr io.Writer) int {
	if len(args) != 0 {
		fmt.Fprintln(stderr, "usage: cake-chrome-host daemon run")
		return 2
	}
	if err := config.EnsureRoot(root); err != nil {
		fmt.Fprintf(stderr, "cake-chrome-host: %v\n", err)
		return 1
	}
	logFile, err := config.OpenLog(root)
	if err != nil {
		fmt.Fprintf(stderr, "cake-chrome-host: %v\n", err)
		return 1
	}
	defer func() { _ = logFile.Close() }()
	log.SetOutput(logFile)
	if err := daemon.Run(context.Background(), daemon.Options{Root: root, Version: version.Value}); err != nil {
		log.Printf("daemon: %v", err)
		fmt.Fprintf(stderr, "cake-chrome-host: %v\n", err)
		return 1
	}
	return 0
}

func stopDaemon(root string, stdout, stderr io.Writer) int {
	pid, stopped, err := config.StopDaemon(root, config.DefaultDaemonTimeout)
	if err != nil {
		fmt.Fprintf(stderr, "cake-chrome-host: %v\n", err)
		return 1
	}
	if !stopped {
		fmt.Fprintln(stdout, "The host daemon is not running.")
		return 0
	}
	fmt.Fprintf(stdout, "Stopped the host daemon (pid %d).\n", pid)
	return 0
}

type doctorReport struct {
	Version  string        `json:"version"`
	Protocol int           `json:"protocol"`
	Checks   []doctorCheck `json:"checks"`
}

type doctorCheck struct {
	Name   string `json:"name"`
	Status string `json:"status"`
	Detail string `json:"detail"`
}

func runEnv(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprintln(stderr, "usage: cake-chrome-host env set|unset|list|path")
		return 2
	}
	root, err := config.Root()
	if err != nil {
		fmt.Fprintf(stderr, "cake-chrome-host: %v\n", err)
		return 1
	}
	switch args[0] {
	case "set":
		return runEnvSet(root, args[1:], stdin, stdout, stderr)
	case "unset":
		return runEnvUnset(root, args[1:], stdout, stderr)
	case "list":
		return runEnvList(root, args[1:], stdout, stderr)
	case "path":
		if len(args) != 1 {
			fmt.Fprintln(stderr, "usage: cake-chrome-host env path")
			return 2
		}
		fmt.Fprintln(stdout, config.EnvironmentPath(root))
		return 0
	default:
		fmt.Fprintf(stderr, "cake-chrome-host: unknown env command %q\n", args[0])
		return 2
	}
}

func runEnvSet(root string, args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	if len(args) != 1 {
		fmt.Fprintf(stderr, "usage: printf '%%s' \"$VALUE\" | cake-chrome-host env set NAME\n")
		return 2
	}
	name := strings.TrimSpace(args[0])
	value, err := readEnvironmentValue(stdin)
	if err != nil {
		fmt.Fprintf(stderr, "cake-chrome-host: %v\n", err)
		return 1
	}
	existed, err := config.SetEnvironmentValue(root, name, value)
	if err != nil {
		fmt.Fprintf(stderr, "cake-chrome-host: %v\n", err)
		return 1
	}
	action := "Stored"
	if existed {
		action = "Updated"
	}
	fmt.Fprintf(stdout, "%s %s in %s (value not read)\n", action, name, config.EnvironmentPath(root))
	return 0
}

func readEnvironmentValue(stdin io.Reader) (string, error) {
	const limit = 64 << 10
	raw, err := io.ReadAll(io.LimitReader(stdin, limit+1))
	if err != nil {
		return "", err
	}
	if len(raw) > limit {
		return "", fmt.Errorf("environment value exceeds %d bytes", limit)
	}
	value := strings.TrimSpace(string(raw))
	if value == "" {
		return "", errors.New("environment value is empty; pipe it on stdin")
	}
	if strings.ContainsAny(value, "\r\n") {
		return "", errors.New("environment value must be one line")
	}
	return value, nil
}

func runEnvUnset(root string, args []string, stdout, stderr io.Writer) int {
	if len(args) != 1 {
		fmt.Fprintln(stderr, "usage: cake-chrome-host env unset NAME")
		return 2
	}
	name := strings.TrimSpace(args[0])
	removed, err := config.UnsetEnvironmentValue(root, name)
	if err != nil {
		fmt.Fprintf(stderr, "cake-chrome-host: %v\n", err)
		return 1
	}
	if removed {
		fmt.Fprintf(stdout, "Removed %s from %s\n", name, config.EnvironmentPath(root))
	} else {
		fmt.Fprintf(stdout, "%s is not set in %s\n", name, config.EnvironmentPath(root))
	}
	return 0
}

func runEnvList(root string, args []string, stdout, stderr io.Writer) int {
	set := flag.NewFlagSet("env list", flag.ContinueOnError)
	set.SetOutput(stderr)
	asJSON := set.Bool("json", false, "print JSON")
	if err := set.Parse(args); err != nil {
		return 2
	}
	if set.NArg() != 0 {
		fmt.Fprintln(stderr, "usage: cake-chrome-host env list [--json]")
		return 2
	}
	values, present, err := config.LoadEnvironment(root)
	if err != nil {
		fmt.Fprintf(stderr, "cake-chrome-host: %v\n", err)
		return 1
	}
	names := make([]string, 0, len(values))
	for name := range values {
		names = append(names, name)
	}
	sort.Strings(names)
	if *asJSON {
		encoder := json.NewEncoder(stdout)
		encoder.SetIndent("", "  ")
		if err := encoder.Encode(struct {
			Path    string   `json:"path"`
			Present bool     `json:"present"`
			Names   []string `json:"names"`
		}{Path: config.EnvironmentPath(root), Present: present, Names: names}); err != nil {
			fmt.Fprintf(stderr, "cake-chrome-host: %v\n", err)
			return 1
		}
		return 0
	}
	if !present || len(names) == 0 {
		fmt.Fprintf(stdout, "No private environment values in %s\n", config.EnvironmentPath(root))
		fmt.Fprintf(stdout, "Add one with: printf '%%s' \"$VALUE\" | cake-chrome-host env set NAME\n")
		return 0
	}
	fmt.Fprintf(stdout, "Private environment: %s\n", config.EnvironmentPath(root))
	for _, name := range names {
		fmt.Fprintln(stdout, name)
	}
	return 0
}

func runWorkspace(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprintln(stderr, "usage: cake-chrome-host workspace list|add|remove")
		return 2
	}
	root, err := config.Root()
	if err != nil {
		fmt.Fprintf(stderr, "cake-chrome-host: %v\n", err)
		return 1
	}
	if err := config.EnsureRoot(root); err != nil {
		fmt.Fprintf(stderr, "cake-chrome-host: %v\n", err)
		return 1
	}
	switch args[0] {
	case "list":
		return runWorkspaceList(root, args[1:], stdout, stderr)
	case "add":
		return runWorkspaceAdd(root, args[1:], stdout, stderr)
	case "remove":
		return runWorkspaceRemove(root, args[1:], stdout, stderr)
	default:
		fmt.Fprintf(stderr, "cake-chrome-host: unknown workspace command %q\n", args[0])
		return 2
	}
}

func runWorkspaceList(root string, args []string, stdout, stderr io.Writer) int {
	set := flag.NewFlagSet("workspace list", flag.ContinueOnError)
	set.SetOutput(stderr)
	asJSON := set.Bool("json", false, "print JSON")
	if err := set.Parse(args); err != nil {
		return 2
	}
	if set.NArg() != 0 {
		fmt.Fprintln(stderr, "usage: cake-chrome-host workspace list [--json]")
		return 2
	}
	workspaces, err := config.LoadWorkspaces(root)
	if err != nil {
		fmt.Fprintf(stderr, "cake-chrome-host: %v\n", err)
		return 1
	}
	if *asJSON {
		encoder := json.NewEncoder(stdout)
		encoder.SetIndent("", "  ")
		if err := encoder.Encode(struct {
			Workspaces []protocol.Workspace `json:"workspaces"`
		}{Workspaces: workspaces}); err != nil {
			fmt.Fprintf(stderr, "cake-chrome-host: %v\n", err)
			return 1
		}
		return 0
	}
	if len(workspaces) == 0 {
		fmt.Fprintln(stdout, "No allowlisted workspaces. Add one with: cake-chrome-host workspace add <path>")
		return 0
	}
	for _, workspace := range workspaces {
		fmt.Fprintf(stdout, "%-24s %s\n", workspace.Name, workspace.Path)
	}
	return 0
}

func runWorkspaceAdd(root string, args []string, stdout, stderr io.Writer) int {
	path, name, err := parseWorkspaceAdd(args)
	if err != nil {
		fmt.Fprintln(stderr, "usage: cake-chrome-host workspace add <path> [--name NAME]")
		return 2
	}
	workspace, err := config.AddWorkspace(root, path, name)
	if err != nil {
		fmt.Fprintf(stderr, "cake-chrome-host: %v\n", err)
		return 1
	}
	fmt.Fprintf(stdout, "Added %s: %s\n", workspace.Name, workspace.Path)
	return 0
}

func parseWorkspaceAdd(args []string) (string, string, error) {
	var path string
	var name string
	for index := 0; index < len(args); index++ {
		arg := args[index]
		switch {
		case arg == "--name" || arg == "-name":
			if index+1 >= len(args) {
				return "", "", errors.New("missing value for --name")
			}
			index++
			name = args[index]
		case strings.HasPrefix(arg, "--name="):
			name = strings.TrimPrefix(arg, "--name=")
		case strings.HasPrefix(arg, "-"):
			return "", "", fmt.Errorf("unknown option %s", arg)
		case path == "":
			path = arg
		default:
			return "", "", errors.New("too many paths")
		}
	}
	if path == "" {
		return "", "", errors.New("missing path")
	}
	return path, name, nil
}

func runWorkspaceRemove(root string, args []string, stdout, stderr io.Writer) int {
	set := flag.NewFlagSet("workspace remove", flag.ContinueOnError)
	set.SetOutput(stderr)
	if err := set.Parse(args); err != nil {
		return 2
	}
	if set.NArg() != 1 {
		fmt.Fprintln(stderr, "usage: cake-chrome-host workspace remove <path>")
		return 2
	}
	workspace, err := config.RemoveWorkspace(root, set.Arg(0))
	if err != nil {
		fmt.Fprintf(stderr, "cake-chrome-host: %v\n", err)
		return 1
	}
	fmt.Fprintf(stdout, "Removed %s: %s\n", workspace.Name, workspace.Path)
	return 0
}

func runApproval(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprintln(stderr, "usage: cake-chrome-host approval install|status|uninstall [--json]")
		return 2
	}
	switch args[0] {
	case "install":
		if len(args) != 1 {
			fmt.Fprintln(stderr, "usage: cake-chrome-host approval install")
			return 2
		}
		status, err := config.InstallApprovalHook()
		if err != nil {
			fmt.Fprintf(stderr, "cake-chrome-host: %v\n", err)
			return 1
		}
		fmt.Fprintf(stdout, "Installed approval hook in %s\n  %s\n", status.Path, status.Command)
		return 0
	case "uninstall":
		if len(args) != 1 {
			fmt.Fprintln(stderr, "usage: cake-chrome-host approval uninstall")
			return 2
		}
		status, err := config.RemoveApprovalHook()
		if err != nil {
			fmt.Fprintf(stderr, "cake-chrome-host: %v\n", err)
			return 1
		}
		fmt.Fprintf(stdout, "Removed the Cake Chrome approval hook from %s\n", status.Path)
		return 0
	case "status":
		return runApprovalStatus(args[1:], stdout, stderr)
	default:
		fmt.Fprintf(stderr, "cake-chrome-host: unknown approval command %q\n", args[0])
		return 2
	}
}

func runApprovalStatus(args []string, stdout, stderr io.Writer) int {
	set := flag.NewFlagSet("approval status", flag.ContinueOnError)
	set.SetOutput(stderr)
	asJSON := set.Bool("json", false, "print JSON")
	if err := set.Parse(args); err != nil {
		return 2
	}
	if set.NArg() != 0 {
		fmt.Fprintln(stderr, "usage: cake-chrome-host approval status [--json]")
		return 2
	}
	status, err := config.ReadApprovalHookStatus()
	if err != nil {
		fmt.Fprintf(stderr, "cake-chrome-host: %v\n", err)
		return 1
	}
	if *asJSON {
		encoder := json.NewEncoder(stdout)
		encoder.SetIndent("", "  ")
		if err := encoder.Encode(status); err != nil {
			fmt.Fprintf(stderr, "cake-chrome-host: %v\n", err)
			return 1
		}
	} else if status.Installed {
		fmt.Fprintf(stdout, "Approval hook: installed\n  hooks file: %s\n  command: %s\n", status.Path, status.Command)
		if !status.MatchesCurrent {
			fmt.Fprintf(stdout, "  warning: installed command is not the current host binary; run `cake-chrome-host approval install` again\n")
		}
	} else {
		fmt.Fprintf(stdout, "Approval hook: not installed\n  hooks file: %s\n  install with: cake-chrome-host approval install\n", status.Path)
	}
	if !status.Installed || !status.MatchesCurrent {
		return 1
	}
	return 0
}

func runInstall(args []string, stdout, stderr io.Writer) int {
	set := flag.NewFlagSet("install", flag.ContinueOnError)
	set.SetOutput(stderr)
	extensionID := set.String("extension-id", config.DefaultExtensionID, "Chrome extension ID")
	browser := set.String("browser", "chrome", "browser name")
	if err := set.Parse(args); err != nil {
		return 2
	}
	id := strings.TrimSpace(*extensionID)
	if set.NArg() != 0 || id == "" {
		fmt.Fprintln(stderr, "usage: cake-chrome-host install [--extension-id ID] [--browser NAME]")
		return 2
	}
	status, err := config.InstallNativeManifest(*browser, id)
	if err != nil {
		fmt.Fprintf(stderr, "cake-chrome-host: %v\n", err)
		return 1
	}
	if status.Changed {
		fmt.Fprintf(stdout, "Installed native-messaging manifest for %s\n", status.Browser)
	} else {
		fmt.Fprintf(stdout, "Native-messaging manifest for %s is already installed\n", status.Browser)
	}
	fmt.Fprintf(stdout, "  manifest: %s\n  host: %s\n  extension: %s\n", status.Path, status.HostPath, config.ExtensionOrigin(status.ExtensionID))
	return repairInstalledHost(stdout, stderr)
}

// repairInstalledHost makes install the one command that repairs the paths and
// the daemon left by a previous host build. The approval hook stays opt-in: it
// is rewritten only when an existing Cake Chrome entry is present.
func repairInstalledHost(stdout, stderr io.Writer) int {
	hook, err := config.ReadApprovalHookStatus()
	switch {
	case err != nil:
		fmt.Fprintf(stderr, "cake-chrome-host: warning: inspect approval hook: %v\n", err)
	case hook.Installed && !hook.MatchesCurrent:
		repaired, err := config.InstallApprovalHook()
		if err != nil {
			fmt.Fprintf(stderr, "cake-chrome-host: repair approval hook: %v\n", err)
			return 1
		}
		fmt.Fprintf(stdout, "Repaired the approval hook in %s\n", repaired.Path)
	}

	root, err := config.Root()
	if err != nil {
		fmt.Fprintf(stderr, "cake-chrome-host: warning: inspect daemon: %v\n", err)
		return 0
	}
	pid, stopped, err := config.StopDaemonIfStale(root, version.Value, config.DefaultDaemonTimeout)
	if err != nil {
		fmt.Fprintf(stderr, "cake-chrome-host: stop stale daemon: %v\n", err)
		return 1
	}
	if stopped {
		fmt.Fprintf(stdout, "Stopped the stale host daemon (pid %d); the next connection starts this build.\n", pid)
	}
	return 0
}

func runUninstall(args []string, stdout, stderr io.Writer) int {
	set := flag.NewFlagSet("uninstall", flag.ContinueOnError)
	set.SetOutput(stderr)
	browser := set.String("browser", "chrome", "browser name")
	if err := set.Parse(args); err != nil {
		return 2
	}
	if set.NArg() != 0 {
		fmt.Fprintln(stderr, "usage: cake-chrome-host uninstall [--browser NAME]")
		return 2
	}
	status, err := config.RemoveNativeManifest(*browser)
	if err != nil {
		fmt.Fprintf(stderr, "cake-chrome-host: %v\n", err)
		return 1
	}
	if status.Changed {
		fmt.Fprintf(stdout, "Removed the native-messaging manifest for %s\n  manifest: %s\n", status.Browser, status.Path)
	} else {
		fmt.Fprintf(stdout, "No native-messaging manifest for %s\n  manifest: %s\n", status.Browser, status.Path)
	}
	return 0
}

func runDoctor(args []string, stdout, stderr io.Writer) int {
	set := flag.NewFlagSet("doctor", flag.ContinueOnError)
	set.SetOutput(stderr)
	asJSON := set.Bool("json", false, "print JSON")
	extensionID := set.String("extension-id", "", "expected extension ID")
	if err := set.Parse(args); err != nil {
		return 2
	}
	report, failed := doctor(*extensionID)
	if *asJSON {
		encoder := json.NewEncoder(stdout)
		encoder.SetIndent("", "  ")
		if err := encoder.Encode(report); err != nil {
			fmt.Fprintf(stderr, "cake-chrome-host: %v\n", err)
			return 1
		}
	} else {
		printDoctor(stdout, report)
	}
	if failed {
		return 1
	}
	return 0
}

func printDoctor(w io.Writer, report doctorReport) {
	fmt.Fprintf(w, "%s (protocol %d)\n\n", report.Version, report.Protocol)
	for _, check := range report.Checks {
		fmt.Fprintf(w, "%-6s %-24s %s\n", check.Status, check.Name, check.Detail)
	}
}
