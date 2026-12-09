//go:build unix

// Package cli implements the cake-chrome-host command line.
package cli

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"strings"

	"github.com/travisennis/cake-chrome/host/internal/config"
	"github.com/travisennis/cake-chrome/host/internal/daemon"
	"github.com/travisennis/cake-chrome/host/internal/native"
	"github.com/travisennis/cake-chrome/host/internal/version"
)

const usage = `cake-chrome-host — native host for the Cake Chrome extension

Usage:
  cake-chrome-host native          Relay Chrome native messages to the host
  cake-chrome-host daemon run      Run the detached host in the foreground
  cake-chrome-host doctor [--json] Check Cake, the host, and native manifests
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

func runDoctor(args []string, stdout, stderr io.Writer) int {
	set := flag.NewFlagSet("doctor", flag.ContinueOnError)
	set.SetOutput(stderr)
	asJSON := set.Bool("json", false, "print JSON")
	if err := set.Parse(args); err != nil {
		return 2
	}
	report, failed := doctor()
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
