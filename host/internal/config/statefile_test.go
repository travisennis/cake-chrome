//go:build unix

package config

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

func TestReadStateFileOwnerOnlySuccess(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	writeStateFile(t, path, "{\"ok\":true}\n", 0o600)
	raw, exists, err := ReadStateFile(StateFileOptions{
		Path:      path,
		Label:     "state file",
		MaxBytes:  64,
		OwnerOnly: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if !exists {
		t.Fatal("existing state file reported absent")
	}
	if string(raw) != "{\"ok\":true}\n" {
		t.Fatalf("content = %q", raw)
	}
}

func TestReadStateFileMissingFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "missing")
	raw, exists, err := ReadStateFile(StateFileOptions{
		Path:      path,
		Label:     "state file",
		MaxBytes:  64,
		OwnerOnly: true,
	})
	if err != nil || exists || raw != nil {
		t.Fatalf("ReadStateFile = %q, %v, %v; want absent without error", raw, exists, err)
	}
}

func TestReadStateFileRejectsUnsafeFiles(t *testing.T) {
	tests := []struct {
		name    string
		prepare func(t *testing.T, path string)
		want    string
	}{
		{
			name: "symlink",
			prepare: func(t *testing.T, path string) {
				target := filepath.Join(t.TempDir(), "target")
				writeStateFile(t, target, "content", 0o600)
				if err := os.Symlink(target, path); err != nil {
					t.Fatal(err)
				}
			},
			want: "is a symlink",
		},
		{
			name: "directory",
			prepare: func(t *testing.T, path string) {
				if err := os.Mkdir(path, 0o700); err != nil {
					t.Fatal(err)
				}
			},
			want: "is not a regular file",
		},
		{
			name: "fifo",
			prepare: func(t *testing.T, path string) {
				if err := syscall.Mkfifo(path, 0o600); err != nil {
					t.Fatal(err)
				}
			},
			want: "is not a regular file",
		},
		{
			name: "oversized",
			prepare: func(t *testing.T, path string) {
				writeStateFile(t, path, strings.Repeat("x", 33), 0o600)
			},
			want: "exceeds 32 bytes",
		},
		{
			name: "wide permissions",
			prepare: func(t *testing.T, path string) {
				writeStateFile(t, path, "content", 0o644)
			},
			want: "has permissions 0644; expected 0600",
		},
		{
			name: "owner-readable-only permissions",
			prepare: func(t *testing.T, path string) {
				writeStateFile(t, path, "content", 0o400)
			},
			want: "has permissions 0400; expected 0600",
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "state")
			test.prepare(t, path)
			raw, exists, err := ReadStateFile(StateFileOptions{
				Path:      path,
				Label:     "state file",
				MaxBytes:  32,
				OwnerOnly: true,
			})
			if err == nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("ReadStateFile error = %v, want %q", err, test.want)
			}
			if exists || raw != nil {
				t.Fatalf("ReadStateFile returned %q, exists %v with error %v", raw, exists, err)
			}
		})
	}
}

func TestReadStateFileWithoutOwnerOnlyAllowsUserPermissions(t *testing.T) {
	path := filepath.Join(t.TempDir(), "hooks.json")
	writeStateFile(t, path, "user hooks", 0o644)
	raw, exists, err := ReadStateFile(StateFileOptions{
		Path:      path,
		Label:     "global hooks file",
		MaxBytes:  32,
		OwnerOnly: false,
	})
	if err != nil || !exists || string(raw) != "user hooks" {
		t.Fatalf("ReadStateFile = %q, %v, %v", raw, exists, err)
	}
}

func writeStateFile(t *testing.T, path, content string, mode os.FileMode) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), mode); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, mode); err != nil {
		t.Fatal(err)
	}
}

func writeSparseStateFile(t *testing.T, path string, size int64) {
	t.Helper()
	file, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if err := file.Truncate(size); err != nil {
		_ = file.Close()
		t.Fatal(err)
	}
	if err := file.Chmod(0o600); err != nil {
		_ = file.Close()
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
}
