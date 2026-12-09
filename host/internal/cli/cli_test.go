//go:build unix

package cli

import (
	"bytes"
	"strings"
	"testing"
)

func TestIsChromeOrigin(t *testing.T) {
	tests := []struct {
		name string
		arg  string
		want bool
	}{
		{"origin", "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/", true},
		{"missing slash", "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", false},
		{"wrong scheme", "https://example.com/", false},
		{"command", "doctor", false},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if got := isChromeOrigin(test.arg); got != test.want {
				t.Fatalf("isChromeOrigin(%q) = %v, want %v", test.arg, got, test.want)
			}
		})
	}
}

func TestChromeOriginSelectsNativeMode(t *testing.T) {
	t.Setenv("CAKE_CHROME_NO_AUTOSTART", "1")
	t.Setenv("CAKE_CHROME_STATE_DIR", t.TempDir())

	var stdout, stderr bytes.Buffer
	code := Run(
		[]string{"chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/"},
		strings.NewReader(""),
		&stdout,
		&stderr,
	)
	if code != 1 {
		t.Fatalf("exit code = %d, want 1 (native mode without a running host)", code)
	}
	if strings.Contains(stderr.String(), "unknown command") {
		t.Fatalf("origin was treated as a command: %s", stderr.String())
	}
}
