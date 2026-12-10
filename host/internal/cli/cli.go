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
  cake-chrome-host workspace list [--json]
  cake-chrome-host workspace add <path> [--name NAME]
  cake-chrome-host workspace remove <path>
  cake-chrome-host approval install|status|uninstall [--json]
  cake-chrome-host approval-hook   Internal Cake PreToolUse hook
  cake-chrome-host install --extension-id ID [--browser NAME]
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
		return runDaemon(args[1:], stderr)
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

func runDaemon(args []string, stderr io.Writer) int {
	if len(args) == 0 || args[0] != "run" {
		fmt.Fprintln(stderr, "usage: cake-chrome-host daemon run")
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
	extensionID := set.String("extension-id", "", "Chrome extension ID")
	browser := set.String("browser", "chrome", "browser name")
	if err := set.Parse(args); err != nil {
		return 2
	}
	if set.NArg() != 0 || strings.TrimSpace(*extensionID) == "" {
		fmt.Fprintln(stderr, "usage: cake-chrome-host install --extension-id ID [--browser NAME]")
		return 2
	}
	status, err := config.InstallNativeManifest(*browser, strings.TrimSpace(*extensionID))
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
