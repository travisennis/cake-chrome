//go:build unix

package config

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestHostBinaryPreservesStableSymlink(t *testing.T) {
	target := filepath.Join(t.TempDir(), "cake-chrome-host")
	if err := os.WriteFile(target, []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(t.TempDir(), "opt", "bin", "cake-chrome-host")
	if err := os.MkdirAll(filepath.Dir(link), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CAKE_CHROME_HOST_BIN", link)

	got, err := HostBinary()
	if err != nil {
		t.Fatal(err)
	}
	if got != link {
		t.Fatalf("HostBinary() = %q, want the stable symlink %q", got, link)
	}
}

func TestHostBinaryPrefersSymlinkArgvZero(t *testing.T) {
	running, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(t.TempDir(), "cake-chrome-host")
	if err := os.Symlink(running, link); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CAKE_CHROME_HOST_BIN", "")
	oldArgs := os.Args
	os.Args = []string{link}
	t.Cleanup(func() { os.Args = oldArgs })

	got, err := HostBinary()
	if err != nil {
		t.Fatal(err)
	}
	if got != link {
		t.Fatalf("HostBinary() = %q, want argv[0] symlink %q", got, link)
	}
}

func TestDaemonStateRoundTripAndDetectsReplacement(t *testing.T) {
	root := filepath.Join(t.TempDir(), "state")
	host := filepath.Join(t.TempDir(), "cake-chrome-host")
	if err := os.WriteFile(host, []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CAKE_CHROME_HOST_BIN", host)

	state, err := NewDaemonState("1.2.3")
	if err != nil {
		t.Fatal(err)
	}
	if state.PID != os.Getpid() {
		t.Fatalf("state pid = %d, want %d", state.PID, os.Getpid())
	}
	if err := WriteDaemonState(root, state); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(DaemonStatePath(root))
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != daemonStateMode {
		t.Fatalf("daemon state mode = %04o, want %04o", info.Mode().Perm(), daemonStateMode)
	}

	stored, err := ReadDaemonState(root)
	if err != nil {
		t.Fatal(err)
	}
	if stored != state {
		t.Fatalf("stored state = %+v, want %+v", stored, state)
	}
	if !stored.Matches("1.2.3") {
		t.Fatal("the current build was reported stale")
	}
	if stored.Matches("9.9.9") {
		t.Fatal("a different host version was reported current")
	}

	if err := os.WriteFile(host, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	if stored.Matches("1.2.3") {
		t.Fatal("a replaced host binary was reported current")
	}
}

func TestDaemonStateRejectsUnsafeFiles(t *testing.T) {
	tests := []struct {
		name    string
		prepare func(t *testing.T, root string)
		want    string
	}{
		{
			name: "wide permissions",
			prepare: func(t *testing.T, root string) {
				writeStateFile(t, DaemonStatePath(root), `{"version":1}`, 0o644)
			},
			want: "expected 0600",
		},
		{
			name: "not a regular file",
			prepare: func(t *testing.T, root string) {
				if err := os.Mkdir(DaemonStatePath(root), 0o700); err != nil {
					t.Fatal(err)
				}
			},
			want: "is not a regular file",
		},
		{
			name: "oversized",
			prepare: func(t *testing.T, root string) {
				writeSparseStateFile(t, DaemonStatePath(root), maxDaemonStateSize+1)
			},
			want: "exceeds",
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			root := filepath.Join(t.TempDir(), "state")
			if err := EnsureRoot(root); err != nil {
				t.Fatal(err)
			}
			test.prepare(t, root)
			if _, err := ReadDaemonState(root); err == nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("ReadDaemonState error = %v, want %q", err, test.want)
			}
		})
	}
}

func TestDaemonStateMissingWrapsNotExist(t *testing.T) {
	if _, err := ReadDaemonState(filepath.Join(t.TempDir(), "state")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("ReadDaemonState error = %v, want os.ErrNotExist", err)
	}
}

func TestDaemonStateRejectsSymlinkAndIncompleteFile(t *testing.T) {
	root := filepath.Join(t.TempDir(), "state")
	if err := EnsureRoot(root); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(t.TempDir(), "daemon.json")
	if err := os.WriteFile(target, []byte(`{"version":1}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, DaemonStatePath(root)); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadDaemonState(root); err == nil || !strings.Contains(err.Error(), "symlink") {
		t.Fatalf("ReadDaemonState error = %v, want symlink rejection", err)
	}
	if err := os.Remove(DaemonStatePath(root)); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(DaemonStatePath(root), []byte(`{"version":1}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadDaemonState(root); err == nil || !strings.Contains(err.Error(), "incomplete") {
		t.Fatalf("ReadDaemonState error = %v, want incomplete rejection", err)
	}
}
