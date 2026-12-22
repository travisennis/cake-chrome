//go:build unix

package config

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestWorkspaceAllowlistLifecycle(t *testing.T) {
	root := filepath.Join(t.TempDir(), "state")
	first := filepath.Join(t.TempDir(), "alpha")
	second := filepath.Join(t.TempDir(), "beta")
	for _, dir := range []string{first, second} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	canonicalFirst, err := CanonicalWorkspace(first)
	if err != nil {
		t.Fatal(err)
	}
	canonicalSecond, err := CanonicalWorkspace(second)
	if err != nil {
		t.Fatal(err)
	}

	added, err := AddWorkspace(root, first, "Alpha")
	if err != nil {
		t.Fatal(err)
	}
	if added.Path != canonicalFirst || added.Name != "Alpha" {
		t.Fatalf("added workspace = %+v", added)
	}
	info, err := os.Stat(WorkspacesPath(root))
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("allowlist mode = %04o, want 0600", info.Mode().Perm())
	}

	if _, err := AddWorkspace(root, first, ""); err != nil {
		t.Fatal(err)
	}
	workspaces, err := LoadWorkspaces(root)
	if err != nil {
		t.Fatal(err)
	}
	if len(workspaces) != 1 || workspaces[0].Name != "Alpha" {
		t.Fatalf("duplicate add changed the entry: %+v", workspaces)
	}

	if _, err := AddWorkspace(root, second, ""); err != nil {
		t.Fatal(err)
	}
	workspaces, err = LoadWorkspaces(root)
	if err != nil {
		t.Fatal(err)
	}
	if len(workspaces) != 2 || workspaces[0].Name != "Alpha" || workspaces[1].Name != "beta" {
		t.Fatalf("workspaces = %+v", workspaces)
	}

	if _, err := LookupWorkspace(root, canonicalSecond); err != nil {
		t.Fatalf("lookup of an allowlisted workspace failed: %v", err)
	}
	removed, err := RemoveWorkspace(root, first)
	if err != nil {
		t.Fatal(err)
	}
	if removed.Name != "Alpha" {
		t.Fatalf("removed workspace = %+v", removed)
	}
	if _, err := LookupWorkspace(root, first); !errors.Is(err, ErrWorkspaceNotAllowed) {
		t.Fatalf("removed workspace lookup = %v, want ErrWorkspaceNotAllowed", err)
	}
}

func TestRemoveWorkspaceAfterDirectoryIsGone(t *testing.T) {
	root := filepath.Join(t.TempDir(), "state")
	project := filepath.Join(t.TempDir(), "gone")
	if err := os.MkdirAll(project, 0o755); err != nil {
		t.Fatal(err)
	}
	added, err := AddWorkspace(root, project, "gone")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(project); err != nil {
		t.Fatal(err)
	}
	removed, err := RemoveWorkspace(root, added.Path)
	if err != nil {
		t.Fatalf("remove a stale entry: %v", err)
	}
	if removed.Path != added.Path {
		t.Fatalf("removed = %+v, want %+v", removed, added)
	}
}

func TestWorkspaceAllowlistCanonicalizesSymlinks(t *testing.T) {
	root := filepath.Join(t.TempDir(), "state")
	target := filepath.Join(t.TempDir(), "target")
	if err := os.MkdirAll(target, 0o755); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(t.TempDir(), "link")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	canonicalTarget, err := CanonicalWorkspace(target)
	if err != nil {
		t.Fatal(err)
	}
	added, err := AddWorkspace(root, link, "")
	if err != nil {
		t.Fatal(err)
	}
	if added.Path != canonicalTarget {
		t.Fatalf("stored path = %q, want %q", added.Path, canonicalTarget)
	}
	allowed, err := LookupWorkspace(root, link)
	if err != nil {
		t.Fatal(err)
	}
	if allowed.Path != canonicalTarget {
		t.Fatalf("lookup path = %q, want %q", allowed.Path, canonicalTarget)
	}
}

func TestWorkspaceAllowlistRejectsSymlinkFile(t *testing.T) {
	root := filepath.Join(t.TempDir(), "state")
	if err := EnsureRoot(root); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(t.TempDir(), "workspaces.json")
	if err := os.WriteFile(target, []byte(`{"version":1,"workspaces":[]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, WorkspacesPath(root)); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadWorkspaces(root); err == nil || !strings.Contains(err.Error(), "symlink") {
		t.Fatalf("LoadWorkspaces error = %v, want symlink rejection", err)
	}
}

func TestWorkspaceAllowlistRejectsUnsafeFiles(t *testing.T) {
	tests := []struct {
		name    string
		prepare func(t *testing.T, root string)
		want    string
	}{
		{
			name: "wide permissions",
			prepare: func(t *testing.T, root string) {
				writeStateFile(t, WorkspacesPath(root), `{"version":1,"workspaces":[]}`, 0o644)
			},
			want: "expected 0600",
		},
		{
			name: "not a regular file",
			prepare: func(t *testing.T, root string) {
				if err := os.Mkdir(WorkspacesPath(root), 0o700); err != nil {
					t.Fatal(err)
				}
			},
			want: "is not a regular file",
		},
		{
			name: "oversized",
			prepare: func(t *testing.T, root string) {
				writeSparseStateFile(t, WorkspacesPath(root), maxWorkspaceFileSize+1)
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
			if _, err := LoadWorkspaces(root); err == nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("LoadWorkspaces error = %v, want %q", err, test.want)
			}
		})
	}
}

func TestWorkspaceAllowlistRejectsRelativePath(t *testing.T) {
	root := filepath.Join(t.TempDir(), "state")
	if err := EnsureRoot(root); err != nil {
		t.Fatal(err)
	}
	raw := []byte(`{"version":1,"workspaces":[{"path":"relative/project","name":"bad"}]}`)
	if err := os.WriteFile(WorkspacesPath(root), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadWorkspaces(root); err == nil || !strings.Contains(err.Error(), "non-absolute") {
		t.Fatalf("LoadWorkspaces error = %v, want non-absolute rejection", err)
	}
}

func TestWorkspaceAddRejectsFile(t *testing.T) {
	root := filepath.Join(t.TempDir(), "state")
	path := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(path, []byte("not a directory"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := AddWorkspace(root, path, ""); err == nil {
		t.Fatal("AddWorkspace accepted a file")
	}
}
