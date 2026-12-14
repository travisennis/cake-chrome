//go:build unix

package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/travisennis/cake-chrome/host/internal/protocol"
)

const (
	daemonStateVersion   = 1
	daemonStateMode      = 0o600
	maxDaemonStateSize   = 64 << 10
	DefaultDaemonTimeout = 5 * time.Second
)

// DaemonState identifies the build that owns the running daemon. It lets a shim
// replace a daemon left behind by a previous host binary instead of forwarding
// messages to stale code.
type DaemonState struct {
	Version    int    `json:"version"`
	PID        int    `json:"pid"`
	Host       string `json:"host_version"`
	Protocol   int    `json:"protocol"`
	Executable string `json:"executable"`
	Resolved   string `json:"resolved"`
	Size       int64  `json:"size"`
	Modified   int64  `json:"modified_unix_nano"`
}

func DaemonStatePath(root string) string {
	return filepath.Join(root, "daemon.json")
}

// NewDaemonState describes this process and the host binary that launched it.
func NewDaemonState(hostVersion string) (DaemonState, error) {
	host, err := HostBinary()
	if err != nil {
		return DaemonState{}, err
	}
	resolved, err := filepath.EvalSymlinks(host)
	if err != nil {
		return DaemonState{}, err
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return DaemonState{}, err
	}
	return DaemonState{
		Version:    daemonStateVersion,
		PID:        os.Getpid(),
		Host:       hostVersion,
		Protocol:   protocol.Version,
		Executable: host,
		Resolved:   resolved,
		Size:       info.Size(),
		Modified:   info.ModTime().UnixNano(),
	}, nil
}

// Matches reports whether the running daemon was started by this host build.
func (state DaemonState) Matches(hostVersion string) bool {
	if state.Version != daemonStateVersion || state.Host != hostVersion || state.Protocol != protocol.Version {
		return false
	}
	host, err := HostBinary()
	if err != nil {
		return false
	}
	resolved, err := filepath.EvalSymlinks(host)
	if err != nil {
		return false
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return false
	}
	return state.Resolved == resolved && state.Size == info.Size() && state.Modified == info.ModTime().UnixNano()
}

func WriteDaemonState(root string, state DaemonState) error {
	if err := EnsureRoot(root); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	tmp, err := os.CreateTemp(root, ".daemon-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	defer func() { _ = os.Remove(tmpPath) }()
	if err := tmp.Chmod(daemonStateMode); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(raw); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, DaemonStatePath(root)); err != nil {
		return err
	}
	return os.Chmod(DaemonStatePath(root), daemonStateMode)
}

func ReadDaemonState(root string) (DaemonState, error) {
	path := DaemonStatePath(root)
	info, err := os.Lstat(path)
	if err != nil {
		return DaemonState{}, fmt.Errorf("read daemon state %s: %w", path, err)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return DaemonState{}, fmt.Errorf("daemon state %s is a symlink", path)
	}
	if !info.Mode().IsRegular() {
		return DaemonState{}, fmt.Errorf("daemon state %s is not a regular file", path)
	}
	if info.Size() > maxDaemonStateSize {
		return DaemonState{}, fmt.Errorf("daemon state %s exceeds %d bytes", path, maxDaemonStateSize)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return DaemonState{}, err
	}
	var state DaemonState
	if err := json.Unmarshal(raw, &state); err != nil {
		return DaemonState{}, fmt.Errorf("parse daemon state %s: %w", path, err)
	}
	if state.Version != daemonStateVersion {
		return DaemonState{}, fmt.Errorf("daemon state %s uses version %d", path, state.Version)
	}
	if state.PID <= 0 || state.Protocol <= 0 || state.Executable == "" || state.Resolved == "" {
		return DaemonState{}, fmt.Errorf("daemon state %s is incomplete", path)
	}
	if !filepath.IsAbs(state.Executable) || !filepath.IsAbs(state.Resolved) {
		return DaemonState{}, fmt.Errorf("daemon state %s has a non-absolute host path", path)
	}
	return state, nil
}

func RemoveDaemonState(root string) error {
	err := os.Remove(DaemonStatePath(root))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

// StopDaemonIfStale stops a daemon whose recorded build does not match this
// host. It never stops a current daemon and is a no-op when none is running.
func StopDaemonIfStale(root, hostVersion string, timeout time.Duration) (int, bool, error) {
	state, err := ReadDaemonState(root)
	if err == nil && state.Matches(hostVersion) {
		return 0, false, nil
	}
	if !daemonSocketAlive(root) {
		_ = RemoveDaemonState(root)
		_ = os.Remove(PIDPath(root))
		return 0, false, nil
	}
	pid, err := daemonPID(root)
	if err != nil {
		return 0, false, err
	}
	if pid == 0 {
		return 0, false, nil
	}
	return StopDaemon(root, timeout)
}

func daemonSocketAlive(root string) bool {
	conn, err := net.DialTimeout("unix", SocketPath(root), 250*time.Millisecond)
	if err != nil {
		return false
	}
	_ = conn.Close()
	return true
}

// StopDaemon asks the recorded daemon to exit and waits for it. It returns the
// PID it addressed and whether a running process exited.
func StopDaemon(root string, timeout time.Duration) (int, bool, error) {
	if timeout <= 0 {
		timeout = DefaultDaemonTimeout
	}
	pid, err := daemonPID(root)
	if err != nil {
		return 0, false, err
	}
	if pid == 0 {
		return 0, false, nil
	}
	if err := syscall.Kill(pid, syscall.SIGTERM); err != nil {
		if errors.Is(err, syscall.ESRCH) {
			cleanupDaemonFiles(root, pid)
			return pid, false, nil
		}
		return pid, false, fmt.Errorf("stop daemon: %w", err)
	}
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if err := syscall.Kill(pid, 0); errors.Is(err, syscall.ESRCH) {
			cleanupDaemonFiles(root, pid)
			return pid, true, nil
		}
		time.Sleep(50 * time.Millisecond)
	}
	return pid, false, fmt.Errorf("daemon pid %d did not stop within %s", pid, timeout.Round(time.Millisecond))
}

func daemonPID(root string) (int, error) {
	if state, err := ReadDaemonState(root); err == nil {
		return state.PID, nil
	}
	raw, err := os.ReadFile(PIDPath(root))
	if errors.Is(err, os.ErrNotExist) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(raw)))
	if err != nil || pid <= 0 {
		return 0, fmt.Errorf("invalid pid file %s", PIDPath(root))
	}
	return pid, nil
}

func cleanupDaemonFiles(root string, pid int) {
	if state, err := ReadDaemonState(root); err == nil && state.PID == pid {
		_ = RemoveDaemonState(root)
	}
	raw, err := os.ReadFile(PIDPath(root))
	if err == nil && strings.TrimSpace(string(raw)) == strconv.Itoa(pid) {
		_ = os.Remove(PIDPath(root))
	}
}
