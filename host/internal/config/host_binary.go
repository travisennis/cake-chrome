package config

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

// HostBinary returns the absolute path used to launch the host. It deliberately
// preserves a symlink path (for example Homebrew's stable bin or opt link) so a
// manifest can survive a Cellar version replacement.
func HostBinary() (string, error) {
	if value := os.Getenv("CAKE_CHROME_HOST_BIN"); value != "" {
		return executable(value)
	}
	if path, ok := launchPath(); ok {
		return executable(path)
	}
	path, err := os.Executable()
	if err != nil {
		return "", err
	}
	path, err = filepath.Abs(path)
	if err != nil {
		return "", err
	}
	return executable(path)
}

// launchPath prefers the path used to invoke the host. os.Executable resolves
// symlinks on Linux, while argv[0] and PATH preserve the stable Homebrew link.
// It returns false unless the candidate is the same file that is running.
func launchPath() (string, bool) {
	arg := strings.TrimSpace(os.Args[0])
	if arg == "" {
		return "", false
	}
	path := arg
	if !strings.ContainsRune(path, os.PathSeparator) {
		found, err := exec.LookPath(path)
		if err != nil {
			return "", false
		}
		path = found
	}
	absolute, err := filepath.Abs(path)
	if err != nil {
		return "", false
	}
	running, err := os.Executable()
	if err != nil {
		return "", false
	}
	runningInfo, err := os.Stat(running)
	if err != nil {
		return "", false
	}
	candidateInfo, err := os.Stat(absolute)
	if err != nil || !os.SameFile(runningInfo, candidateInfo) {
		return "", false
	}
	return absolute, true
}
