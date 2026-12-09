// Package config resolves the host state directory, Cake binary, and browser
// native-messaging manifest locations.
package config

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"

	"github.com/travisennis/cake-chrome/host/internal/protocol"
)

const stateDirName = "cake-chrome"

func Root() (string, error) {
	if value := os.Getenv("CAKE_CHROME_STATE_DIR"); value != "" {
		return filepath.Abs(value)
	}
	if value := os.Getenv("XDG_STATE_HOME"); value != "" {
		return filepath.Join(value, stateDirName), nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".local", "state", stateDirName), nil
}

func SocketPath(root string) string {
	if value := os.Getenv("CAKE_CHROME_SOCKET"); value != "" {
		return value
	}
	return filepath.Join(root, "host.sock")
}

func LogPath(root string) string  { return filepath.Join(root, "host.log") }
func PIDPath(root string) string  { return filepath.Join(root, "host.pid") }
func LockPath(root string) string { return filepath.Join(root, "host.lock") }

func PageWorkspace(root string) string {
	return filepath.Join(root, "page-workspace")
}

func EnsureRoot(root string) error {
	info, err := os.Lstat(root)
	switch {
	case err == nil:
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("state directory %s is a symlink", root)
		}
		if !info.IsDir() {
			return fmt.Errorf("state path %s is not a directory", root)
		}
	case errors.Is(err, os.ErrNotExist):
		if err := os.MkdirAll(root, 0o700); err != nil {
			return err
		}
	default:
		return err
	}
	return os.Chmod(root, 0o700)
}

func EnsurePageWorkspace(root string) (string, error) {
	dir := PageWorkspace(root)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		return "", err
	}
	return dir, nil
}

func OpenLog(root string) (*os.File, error) {
	return os.OpenFile(LogPath(root), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
}

func ResolveCake() (string, error) {
	if value := os.Getenv("CAKE_BIN"); value != "" {
		return executable(value)
	}
	home, _ := os.UserHomeDir()
	candidates := []string{
		filepath.Join(home, "bin", "cake"),
		"/opt/homebrew/bin/cake",
		"/usr/local/bin/cake",
		"/usr/bin/cake",
	}
	for _, candidate := range candidates {
		if path, err := executable(candidate); err == nil {
			return path, nil
		}
	}
	if path, err := exec.LookPath("cake"); err == nil {
		return executable(path)
	}
	return "", errors.New("cake was not found; set CAKE_BIN or add cake to PATH")
}

func executable(path string) (string, error) {
	absolute, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	info, err := os.Stat(absolute)
	if err != nil {
		return "", err
	}
	if info.IsDir() || info.Mode().Perm()&0o111 == 0 {
		return "", fmt.Errorf("%s is not executable", absolute)
	}
	return absolute, nil
}

func ManifestName() string {
	return protocol.NativeHost + ".json"
}

func NativeManifestDirs() []string {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil
	}
	switch runtime.GOOS {
	case "darwin":
		base := filepath.Join(home, "Library", "Application Support")
		return []string{
			filepath.Join(base, "Google", "Chrome", "NativeMessagingHosts"),
			filepath.Join(base, "Google", "Chrome Beta", "NativeMessagingHosts"),
			filepath.Join(base, "Google", "Chrome Dev", "NativeMessagingHosts"),
			filepath.Join(base, "Google", "Chrome Canary", "NativeMessagingHosts"),
			filepath.Join(base, "Chromium", "NativeMessagingHosts"),
			filepath.Join(base, "Microsoft Edge", "NativeMessagingHosts"),
			filepath.Join(base, "BraveSoftware", "Brave-Browser", "NativeMessagingHosts"),
		}
	case "linux":
		base := filepath.Join(home, ".config")
		return []string{
			filepath.Join(base, "google-chrome", "NativeMessagingHosts"),
			filepath.Join(base, "chromium", "NativeMessagingHosts"),
			filepath.Join(base, "microsoft-edge", "NativeMessagingHosts"),
			filepath.Join(base, "BraveSoftware", "Brave-Browser", "NativeMessagingHosts"),
		}
	default:
		return nil
	}
}
