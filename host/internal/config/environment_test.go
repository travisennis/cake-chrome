//go:build unix

package config

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestPrivateEnvironmentLifecycle(t *testing.T) {
	root := filepath.Join(t.TempDir(), "state")
	values, present, err := LoadEnvironment(root)
	if err != nil {
		t.Fatal(err)
	}
	if present || len(values) != 0 {
		t.Fatalf("missing file = %+v, present %v", values, present)
	}

	existed, err := SetEnvironmentValue(root, "OPENCODE_ZEN_API_TOKEN", "first-secret")
	if err != nil {
		t.Fatal(err)
	}
	if existed {
		t.Fatal("new value reported as existing")
	}
	info, err := os.Stat(EnvironmentPath(root))
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("environment mode = %04o, want 0600", info.Mode().Perm())
	}
	values, present, err = LoadEnvironment(root)
	if err != nil {
		t.Fatal(err)
	}
	if !present || values["OPENCODE_ZEN_API_TOKEN"] != "first-secret" {
		t.Fatalf("environment = %+v, present %v", values, present)
	}

	existed, err = SetEnvironmentValue(root, "OPENCODE_ZEN_API_TOKEN", "second-secret")
	if err != nil {
		t.Fatal(err)
	}
	if !existed {
		t.Fatal("updated value reported as new")
	}
	values, _, err = LoadEnvironment(root)
	if err != nil {
		t.Fatal(err)
	}
	if values["OPENCODE_ZEN_API_TOKEN"] != "second-secret" {
		t.Fatalf("updated environment = %+v", values)
	}

	removed, err := UnsetEnvironmentValue(root, "OPENCODE_ZEN_API_TOKEN")
	if err != nil {
		t.Fatal(err)
	}
	if !removed {
		t.Fatal("existing value was not removed")
	}
	if _, err := os.Stat(EnvironmentPath(root)); !os.IsNotExist(err) {
		t.Fatalf("empty environment file still exists: %v", err)
	}
	removed, err = UnsetEnvironmentValue(root, "OPENCODE_ZEN_API_TOKEN")
	if err != nil {
		t.Fatal(err)
	}
	if removed {
		t.Fatal("missing value reported as removed")
	}
}

func TestPrivateEnvironmentParsing(t *testing.T) {
	root := filepath.Join(t.TempDir(), "state")
	if err := os.MkdirAll(root, 0o700); err != nil {
		t.Fatal(err)
	}
	raw := "# comment\n\n  # indented comment\nFIRST=one\nSECOND=a=b\nTHIRD=  spaced value  \n"
	if err := os.WriteFile(EnvironmentPath(root), []byte(raw), 0o600); err != nil {
		t.Fatal(err)
	}
	values, present, err := LoadEnvironment(root)
	if err != nil {
		t.Fatal(err)
	}
	if !present {
		t.Fatal("environment file reported absent")
	}
	if values["FIRST"] != "one" || values["SECOND"] != "a=b" || values["THIRD"] != "spaced value" {
		t.Fatalf("environment = %+v", values)
	}
}

func TestPrivateEnvironmentRejectsUnsafeFiles(t *testing.T) {
	tests := []struct {
		name    string
		prepare func(t *testing.T, root string)
		want    string
	}{
		{
			name: "wide permissions",
			prepare: func(t *testing.T, root string) {
				writeEnvironmentFile(t, root, "KEY=value\n", 0o644)
			},
			want: "expected 0600",
		},
		{
			name: "owner-readable-only permissions",
			prepare: func(t *testing.T, root string) {
				writeEnvironmentFile(t, root, "KEY=value\n", 0o400)
			},
			want: "expected 0600",
		},
		{
			name: "not a regular file",
			prepare: func(t *testing.T, root string) {
				if err := os.Mkdir(EnvironmentPath(root), 0o700); err != nil {
					t.Fatal(err)
				}
			},
			want: "is not a regular file",
		},
		{
			name: "symlink",
			prepare: func(t *testing.T, root string) {
				target := filepath.Join(t.TempDir(), "target")
				if err := os.WriteFile(target, []byte("KEY=value\n"), 0o600); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(target, EnvironmentPath(root)); err != nil {
					t.Fatal(err)
				}
			},
			want: "is a symlink",
		},
		{
			name: "invalid name",
			prepare: func(t *testing.T, root string) {
				writeEnvironmentFile(t, root, "1KEY=value\n", 0o600)
			},
			want: "invalid environment variable name",
		},
		{
			name: "duplicate",
			prepare: func(t *testing.T, root string) {
				writeEnvironmentFile(t, root, "KEY=one\nKEY=two\n", 0o600)
			},
			want: "duplicate environment variable",
		},
		{
			name: "empty value",
			prepare: func(t *testing.T, root string) {
				writeEnvironmentFile(t, root, "KEY=\n", 0o600)
			},
			want: "empty value",
		},
		{
			name: "missing equals",
			prepare: func(t *testing.T, root string) {
				writeEnvironmentFile(t, root, "KEY\n", 0o600)
			},
			want: "expected NAME=VALUE",
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			root := filepath.Join(t.TempDir(), "state")
			if err := os.MkdirAll(root, 0o700); err != nil {
				t.Fatal(err)
			}
			test.prepare(t, root)
			_, _, err := LoadEnvironment(root)
			if err == nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("LoadEnvironment error = %v, want %q", err, test.want)
			}
		})
	}
}

func TestPrivateEnvironmentErrorsNeverIncludeValues(t *testing.T) {
	const secret = "config-secret-value-do-not-print"
	tests := []struct {
		name       string
		content    string
		want       string
		wantDetail []string
	}{
		{
			name:       "missing equals",
			content:    "GOOD=" + secret + "\nBROKEN\n",
			want:       "expected NAME=VALUE",
			wantDetail: []string{":2:"},
		},
		{
			name:       "invalid name",
			content:    "1BAD=" + secret + "\n",
			want:       "invalid environment variable name",
			wantDetail: []string{":1:"},
		},
		{
			name:       "duplicate",
			content:    "KEY=" + secret + "\nKEY=" + secret + "-two\n",
			want:       "duplicate environment variable KEY",
			wantDetail: []string{"KEY"},
		},
		{
			name:       "empty value",
			content:    "EMPTY=\nSECRET=" + secret + "\n",
			want:       "EMPTY has an empty value",
			wantDetail: []string{"EMPTY"},
		},
		{
			name:       "oversized value",
			content:    "BIG=" + strings.Repeat(secret, maxEnvironmentValue/len(secret)+2) + "\n",
			want:       "value exceeds",
			wantDetail: []string{"BIG"},
		},
		{
			name:       "NUL byte",
			content:    "NUL=" + secret + "\x00tail\n",
			want:       "value contains a NUL byte",
			wantDetail: []string{"NUL"},
		},
		{
			name:       "oversized file",
			content:    "KEY=" + strings.Repeat("x", maxEnvironmentFileSize+1) + "\n",
			want:       "exceeds",
			wantDetail: []string{fmt.Sprint(maxEnvironmentFileSize)},
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			root := filepath.Join(t.TempDir(), "state")
			if err := os.MkdirAll(root, 0o700); err != nil {
				t.Fatal(err)
			}
			writeEnvironmentFile(t, root, test.content, 0o600)
			_, _, err := LoadEnvironment(root)
			if err == nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("LoadEnvironment error = %v, want %q", err, test.want)
			}
			for _, detail := range test.wantDetail {
				if !strings.Contains(err.Error(), detail) {
					t.Fatalf("LoadEnvironment error = %v, want host detail %q", err, detail)
				}
			}
			if strings.Contains(err.Error(), secret) {
				t.Fatalf("LoadEnvironment error leaked the secret value: %v", err)
			}
		})
	}
}

func TestMergeEnvironmentOverridesInheritedValues(t *testing.T) {
	merged := MergeEnvironment(
		[]string{"PATH=/bin", "API_KEY=from-process", "KEEP=yes"},
		map[string]string{"API_KEY": "from-file", "EXTRA": "added"},
	)
	values := make(map[string]string)
	for _, entry := range merged {
		parts := strings.SplitN(entry, "=", 2)
		values[parts[0]] = parts[1]
	}
	if values["API_KEY"] != "from-file" || values["EXTRA"] != "added" || values["KEEP"] != "yes" || values["PATH"] != "/bin" {
		t.Fatalf("merged environment = %v", values)
	}
	if len(merged) != 4 {
		t.Fatalf("merged environment has %d entries: %v", len(merged), merged)
	}
}

func writeEnvironmentFile(t *testing.T, root, content string, mode os.FileMode) {
	t.Helper()
	if err := os.WriteFile(EnvironmentPath(root), []byte(content), mode); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(EnvironmentPath(root), mode); err != nil {
		t.Fatal(err)
	}
}
