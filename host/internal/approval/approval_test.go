package approval

import (
	"bytes"
	"context"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/travisennis/cake-chrome/host/internal/protocol"
)

func TestHookWithoutTurnAllows(t *testing.T) {
	t.Setenv(EnvSocket, "")
	t.Setenv(EnvToken, "")
	t.Setenv(EnvTurn, "")
	t.Setenv(EnvTimeout, "")
	var stdout, stderr bytes.Buffer
	code := RunHook(context.Background(), strings.NewReader(`{"hook_event_name":"PreToolUse","tool_name":"Bash"}`), &stdout, &stderr)
	if code != 0 {
		t.Fatalf("exit code = %d: %s", code, stderr.String())
	}
	var decision decision
	if err := json.Unmarshal(stdout.Bytes(), &decision); err != nil {
		t.Fatal(err)
	}
	if !decision.Continue || decision.Permission != "" {
		t.Fatalf("unexpected decision: %+v", decision)
	}
}

func TestHookAsksDaemon(t *testing.T) {
	socket := filepath.Join(t.TempDir(), "approval.sock")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	done := make(chan error, 1)
	go func() {
		conn, err := listener.Accept()
		if err != nil {
			done <- err
			return
		}
		defer conn.Close()
		var request protocol.ClientMessage
		if err := json.NewDecoder(conn).Decode(&request); err != nil {
			done <- err
			return
		}
		if request.Type != "approval.request" || request.Token != "token-1" || request.ToolName != "Bash" || request.CallID != "call-1" {
			done <- &requestError{message: "unexpected approval request"}
			return
		}
		if !strings.Contains(request.ToolInput, "go test") {
			done <- &requestError{message: "request lost tool input"}
			return
		}
		done <- json.NewEncoder(conn).Encode(protocol.ApprovalResponseMessage("approval-1", protocol.ApprovalAllow, "Approved"))
	}()
	t.Setenv(EnvSocket, socket)
	t.Setenv(EnvToken, "token-1")
	t.Setenv(EnvTurn, "turn-1")
	t.Setenv(EnvTimeout, "1000")
	var stdout, stderr bytes.Buffer
	payload := `{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_use_id":"call-1","tool_input_json":"{\"command\":\"go test ./...\"}"}`
	code := RunHook(context.Background(), strings.NewReader(payload), &stdout, &stderr)
	if code != 0 {
		t.Fatalf("exit code = %d: %s", code, stderr.String())
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	var decision decision
	if err := json.Unmarshal(stdout.Bytes(), &decision); err != nil {
		t.Fatal(err)
	}
	if decision.Permission != protocol.ApprovalAllow || !decision.Continue {
		t.Fatalf("unexpected decision: %+v", decision)
	}
}

func TestHookUnavailableDenies(t *testing.T) {
	t.Setenv(EnvSocket, filepath.Join(t.TempDir(), "missing.sock"))
	t.Setenv(EnvToken, "token-1")
	t.Setenv(EnvTimeout, "1")
	var stdout, stderr bytes.Buffer
	code := RunHook(context.Background(), strings.NewReader(`{"hook_event_name":"PreToolUse","tool_name":"Bash"}`), &stdout, &stderr)
	if code != 0 {
		t.Fatalf("exit code = %d: %s", code, stderr.String())
	}
	var decision decision
	if err := json.Unmarshal(stdout.Bytes(), &decision); err != nil {
		t.Fatal(err)
	}
	if decision.Permission != protocol.ApprovalDeny || decision.Continue {
		t.Fatalf("unexpected decision: %+v", decision)
	}
}

type requestError struct {
	message string
}

func (e *requestError) Error() string {
	return e.message
}

func TestEnvironmentDropsInheritedTurn(t *testing.T) {
	base := []string{"PATH=/bin", EnvSocket + "=/old", EnvToken + "=old", "HOME=/tmp"}
	env := WithoutTurn(base)
	for _, entry := range env {
		if strings.HasPrefix(entry, "CAKE_CHROME_APPROVAL_") {
			t.Fatalf("inherited approval variable survived: %s", entry)
		}
	}
	if len(env) != 2 {
		t.Fatalf("environment = %v", env)
	}
	if got := os.Getenv(EnvSocket); got != "" {
		t.Fatalf("test process unexpectedly has %s", got)
	}
}
