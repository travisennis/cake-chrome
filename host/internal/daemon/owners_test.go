//go:build unix

package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/travisennis/cake-chrome/host/internal/config"
	"github.com/travisennis/cake-chrome/host/internal/protocol"
)

const switchServeCake = `#!/bin/sh
set -eu
printf '%s\n' "$PWD" >> "$CAKE_CHROME_TEST_CWD_LOG"
printf 'ARGS %s\n' "$*" >> "$CAKE_CHROME_TEST_ARGS_LOG"
cat >/dev/null
printf '%s\n' '{"type":"task_start","session_id":"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb","task_id":"tb"}'
printf '%s\n' '{"type":"message","task_id":"tb","role":"assistant","content":"Switch answer","id":"msg-b"}'
printf '%s\n' '{"type":"task_complete","task_id":"tb","session_id":"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb","subtype":"success","is_error":false,"duration_ms":5,"turn_count":1,"result":"Switch answer"}'
`

const envServeCake = `#!/bin/sh
set -eu
if [ "${1:-}" = "sessions" ]; then
  printf '%s\n' '{"schema_version":1,"command":"sessions list","status":"ok","summary":{"count":1},"checks":[],"data":{"sessions":[{"session_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","timestamp":"2026-12-10T18:00:00Z","first_prompt":"First prompt"}]}}'
  exit 0
fi
printf '%s\n' "${CAKE_CHROME_TEST_PRIVATE:-missing}" >> "$CAKE_CHROME_TEST_ENV_LOG"
cat >/dev/null
printf '%s\n' '{"type":"task_start","session_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","task_id":"ta"}'
printf '%s\n' '{"type":"message","task_id":"ta","role":"assistant","content":"Env answer","id":"msg-a"}'
printf '%s\n' '{"type":"task_complete","task_id":"ta","session_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","subtype":"success","is_error":false,"duration_ms":5,"turn_count":1,"result":"Env answer"}'
`

const crashServeCake = `#!/bin/sh
set -eu
if [ "${1:-}" = "sessions" ]; then
  printf '%s\n' '{"schema_version":1,"command":"sessions list","status":"ok","summary":{"count":1},"checks":[],"data":{"sessions":[{"session_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","timestamp":"2026-12-10T18:00:00Z","first_prompt":"First prompt"}]}}'
  exit 0
fi
case " $* " in
  *" --resume aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa "*)
    cat >/dev/null
    printf '%s\n' '{"type":"task_start","session_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","task_id":"ta"}'
    printf '%s\n' '{"type":"message","task_id":"ta","role":"assistant","content":"Recovered","id":"msg-a"}'
    printf '%s\n' '{"type":"task_complete","task_id":"ta","session_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","subtype":"success","is_error":false,"duration_ms":5,"turn_count":1,"result":"Recovered"}'
    ;;
  *)
    cat >/dev/null
    printf '%s\n' '{"type":"task_start","session_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","task_id":"ta"}'
    printf '%s\n' 'provider internal detail RAW_CRASH_SECRET' >&2
    exit 5
    ;;
esac
`

const compactionServeCake = `#!/bin/sh
set -eu
prompt=$(cat)
case "$prompt" in
  *interrupt-compaction*)
    printf '%s\n' '{"type":"task_start","session_id":"cccccccc-cccc-4ccc-8ccc-cccccccccccc","task_id":"tc"}'
    printf '%s\n' '{"type":"compaction_start","session_id":"cccccccc-cccc-4ccc-8ccc-cccccccccccc","task_id":"tc","checkpoint_id":"cp-1","timestamp":"2026-12-23T12:00:01Z","trigger":"threshold","estimated_before_tokens":50000,"estimated_after_tokens":9000,"summary_instruction_version":1}'
    exit 7
    ;;
esac
printf '%s\n' '{"type":"task_start","session_id":"cccccccc-cccc-4ccc-8ccc-cccccccccccc","task_id":"tc"}'
printf '%s\n' '{"type":"compaction_start","session_id":"cccccccc-cccc-4ccc-8ccc-cccccccccccc","task_id":"tc","checkpoint_id":"cp-1","timestamp":"2026-12-23T12:00:01Z","trigger":"threshold","estimated_before_tokens":120000,"summary_instruction_version":1}'
printf '%s\n' '{"type":"compaction","session_id":"cccccccc-cccc-4ccc-8ccc-cccccccccccc","task_id":"tc","checkpoint_id":"cp-1","timestamp":"2026-12-23T12:00:02Z","trigger":"threshold","summary":"RAW_SUMMARY_SECRET","retained":[],"estimated_input":{"before_tokens":120000,"after_tokens":24000},"summary_time_ms":300}'
printf '%s\n' '{"type":"compaction_end","session_id":"cccccccc-cccc-4ccc-8ccc-cccccccccccc","task_id":"tc","checkpoint_id":"cp-1","timestamp":"2026-12-23T12:00:03Z","trigger":"threshold","status":"committed","estimated_before_tokens":120000,"estimated_after_tokens":24000,"elapsed_ms":1600}'
printf '%s\n' '{"type":"compaction_start","session_id":"cccccccc-cccc-4ccc-8ccc-cccccccccccc","task_id":"tc","checkpoint_id":"cp-2","timestamp":"2026-12-23T12:00:04Z","trigger":"threshold","estimated_before_tokens":90000,"estimated_after_tokens":10000,"summary_instruction_version":1}'
printf '%s\n' '{"type":"compaction_end","session_id":"cccccccc-cccc-4ccc-8ccc-cccccccccccc","task_id":"tc","checkpoint_id":"cp-2","timestamp":"2026-12-23T12:00:05Z","trigger":"threshold","status":"no_op","estimated_before_tokens":90000,"elapsed_ms":12}'
printf '%s\n' '{"type":"message","task_id":"tc","role":"assistant","content":"Compact answer","id":"msg-c"}'
printf '%s\n' '{"type":"task_complete","task_id":"tc","session_id":"cccccccc-cccc-4ccc-8ccc-cccccccccccc","subtype":"success","is_error":false,"duration_ms":5,"turn_count":1,"result":"Compact answer"}'
`

func serveLogCount(t *testing.T, path, prefix string) int {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return 0
		}
		t.Fatal(err)
	}
	count := 0
	for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		if strings.HasPrefix(line, prefix) {
			count++
		}
	}
	return count
}

func waitServeLog(t *testing.T, path, prefix string, want int) string {
	t.Helper()
	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		if serveLogCount(t, path, prefix) >= want {
			raw, err := os.ReadFile(path)
			if err == nil {
				return string(raw)
			}
		}
		time.Sleep(10 * time.Millisecond)
	}
	raw, _ := os.ReadFile(path)
	t.Fatalf("timed out waiting for %d %q entries in serve log:\n%s", want, prefix, raw)
	return ""
}

func waitFileLines(t *testing.T, path string, want int) string {
	t.Helper()
	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		if raw, err := os.ReadFile(path); err == nil {
			lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
			if len(lines) >= want {
				return strings.Join(lines, "\n")
			}
		}
		time.Sleep(10 * time.Millisecond)
	}
	raw, _ := os.ReadFile(path)
	t.Fatalf("timed out waiting for %d lines in %s:\n%s", want, path, raw)
	return ""
}

func readTerminalEvent(t *testing.T, conn *testClient) protocol.Event {
	t.Helper()
	for {
		message := readServer(t, conn)
		if message.Type == "error" {
			t.Fatalf("server error: %+v", message)
		}
		if message.Type == "event" && (message.Event.Type == "turn.completed" || message.Event.Type == "turn.failed") {
			return *message.Event
		}
	}
}

func waitForPong(t *testing.T, conn *testClient, requestID string) {
	t.Helper()
	for {
		message := readServer(t, conn)
		if message.Type == "pong" && message.RequestID == requestID {
			return
		}
		if message.Type == "error" {
			t.Fatalf("server error while waiting for pong: %+v", message)
		}
	}
}

func readCurrentState(t *testing.T, socket, conversationID string) protocol.OperationSnapshot {
	t.Helper()
	conn := dial(t, socket)
	defer conn.Close()
	sendHelloWithConversation(t, conn, 0, conversationID)
	for {
		message := readServer(t, conn)
		if message.Type == "state" {
			if message.Operation == nil {
				t.Fatal("state omitted operation")
			}
			return *message.Operation
		}
		if message.Type == "error" {
			t.Fatalf("state lookup failed: %+v", message)
		}
	}
}

func TestServeOwnerPersistsAcrossFollowUpAndNewSessionRetires(t *testing.T) {
	root := shortTempDir(t)
	sessionID := "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
	pageWorkspace := canonicalPageWorkspace(t, root)
	serveLog := filepath.Join(root, "serve.log")
	started := filepath.Join(root, "started")
	t.Setenv("CAKE_CHROME_TEST_SERVE_LOG", serveLog)
	t.Setenv("CAKE_CHROME_TEST_ARGS", filepath.Join(root, "args"))
	t.Setenv("CAKE_CHROME_TEST_PROMPT", filepath.Join(root, "prompt"))
	t.Setenv("CAKE_CHROME_TEST_SESSION_ARGS", filepath.Join(root, "session-args"))
	t.Setenv("CAKE_CHROME_TEST_SESSION_CWD", filepath.Join(root, "session-cwd"))
	t.Setenv("CAKE_CHROME_TEST_STARTED", started)
	t.Setenv("CAKE_CHROME_TEST_ALLOWED_WORKSPACE", pageWorkspace)
	binary := writeCake(t, root, followUpCake)
	ctx, cancel := context.WithCancel(context.Background())
	socket, wait := startDaemon(t, ctx, root, binary)
	defer func() {
		cancel()
		wait()
	}()

	conn := dial(t, socket)
	defer conn.Close()
	sendHelloWithConversation(t, conn, 0, "conv-a")
	expectIdleState(t, conn, nil)

	sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "prompt", RequestID: "req-1", ConversationID: "conv-a", Prompt: "First."})
	if completed := readTerminalEvent(t, conn); completed.Type != "turn.completed" || completed.SessionID != sessionID {
		t.Fatalf("first terminal = %+v", completed)
	}
	waitServeLog(t, serveLog, "start new "+sessionID, 1)
	waitServeLog(t, serveLog, "prompt ", 1)
	if serveLogCount(t, serveLog, "shutdown") != 0 {
		t.Fatalf("owner retired after the first turn:\n%s", readFileEventually(t, serveLog))
	}

	sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "prompt", RequestID: "req-2", ConversationID: "conv-a", Prompt: "Follow up.", SessionID: sessionID})
	if completed := readTerminalEvent(t, conn); completed.Type != "turn.completed" || completed.SessionID != sessionID {
		t.Fatalf("follow-up terminal = %+v", completed)
	}
	waitServeLog(t, serveLog, "prompt ", 2)
	if serveLogCount(t, serveLog, "start ") != 1 {
		t.Fatalf("follow-up started another owner:\n%s", readFileEventually(t, serveLog))
	}
	if got := strings.Count(strings.TrimSpace(readFileEventually(t, started)), "prompt"); got != 2 {
		t.Fatalf("legacy Cake starts = %d, want 2", got)
	}

	ownerState := readCurrentState(t, socket, "conv-a")
	resolvedOwnerWorkspace, err := filepath.EvalSymlinks(ownerState.Workspace)
	if err != nil {
		t.Fatal(err)
	}
	if ownerState.Kind != protocol.OperationIdle || ownerState.ConversationID != "conv-a" ||
		resolvedOwnerWorkspace != pageWorkspace || ownerState.Mode != "page" || ownerState.SessionID != sessionID {
		t.Fatalf("idle owner state = %+v", ownerState)
	}
	otherState := readCurrentState(t, socket, "conv-b")
	if otherState.Kind != protocol.OperationIdle || otherState.SessionID != "" || otherState.Workspace != "" || otherState.Mode != "" {
		t.Fatalf("other conversation state leaked owner identity: %+v", otherState)
	}

	sendClient(t, conn, protocol.ClientMessage{
		V:              1,
		Type:           "new_session",
		RequestID:      "req-new",
		ConversationID: "conv-b",
	})
	if response := readServer(t, conn); response.Type != "error" || response.Code != "invalid_message" || response.RequestID != "req-new" {
		t.Fatalf("mismatched new_session response = %+v", response)
	}

	sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "new_session", RequestID: "req-new-ok", ConversationID: "conv-a"})
	sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "ping", RequestID: "sync"})
	waitForPong(t, conn, "sync")
	waitServeLog(t, serveLog, "shutdown", 1)
	waitServeLog(t, serveLog, "exit", 1)
	if state := readCurrentState(t, socket, "conv-a"); state.Kind != protocol.OperationIdle || state.SessionID != "" {
		t.Fatalf("state after new_session = %+v", state)
	}

	sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "prompt", RequestID: "req-3", ConversationID: "conv-a", Prompt: "Fresh."})
	if completed := readTerminalEvent(t, conn); completed.Type != "turn.completed" {
		t.Fatalf("fresh terminal = %+v", completed)
	}
	waitServeLog(t, serveLog, "start new "+sessionID, 2)
}

func TestServeOwnerRetiresOnWorkspaceModeAndEnvironmentChange(t *testing.T) {
	t.Run("workspace and mode", func(t *testing.T) {
		root := shortTempDir(t)
		pageWorkspace := canonicalPageWorkspace(t, root)
		projectWorkspace := filepath.Join(root, "project")
		if err := os.MkdirAll(projectWorkspace, 0o755); err != nil {
			t.Fatal(err)
		}
		allowed, err := config.AddWorkspace(root, projectWorkspace, "project")
		if err != nil {
			t.Fatal(err)
		}
		cwdLog := filepath.Join(root, "cwd.log")
		argsLog := filepath.Join(root, "args.log")
		serveLog := filepath.Join(root, "serve.log")
		t.Setenv("CAKE_CHROME_TEST_CWD_LOG", cwdLog)
		t.Setenv("CAKE_CHROME_TEST_ARGS_LOG", argsLog)
		t.Setenv("CAKE_CHROME_TEST_SERVE_LOG", serveLog)
		binary := writeCake(t, root, switchServeCake)
		ctx, cancel := context.WithCancel(context.Background())
		socket, wait := startDaemon(t, ctx, root, binary)
		defer func() {
			cancel()
			wait()
		}()

		conn := dial(t, socket)
		defer conn.Close()
		sendHello(t, conn, 0)
		expectIdleState(t, conn, nil)

		sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "prompt", RequestID: "req-page", Prompt: "Page."})
		if event := readTerminalEvent(t, conn); event.Type != "turn.completed" {
			t.Fatalf("page terminal = %+v", event)
		}
		waitFileLines(t, cwdLog, 1)

		sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "prompt", RequestID: "req-project", Prompt: "Project.", Workspace: allowed.Path})
		if event := readTerminalEvent(t, conn); event.Type != "turn.completed" || event.SessionID != "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" {
			t.Fatalf("project terminal = %+v", event)
		}
		waitFileLines(t, cwdLog, 2)
		waitServeLog(t, serveLog, "shutdown", 1)

		cwds := strings.Split(strings.TrimSpace(waitFileLines(t, cwdLog, 2)), "\n")
		if cwds[0] != pageWorkspace || cwds[1] != allowed.Path {
			t.Fatalf("Cake cwds = %v", cwds)
		}
		argsText := waitFileLines(t, argsLog, 2)
		argLines := strings.Split(argsText, "\n")
		if !strings.Contains(argLines[0], "--no-tools") || !strings.Contains(argLines[0], "--no-skills") || !strings.Contains(argLines[0], "--no-project-config") {
			t.Fatalf("page serve arguments = %q", argLines[0])
		}
		if strings.Contains(argLines[1], "--no-tools") || strings.Contains(argLines[1], "--no-skills") || strings.Contains(argLines[1], "--no-project-config") {
			t.Fatalf("project serve inherited page flags = %q", argLines[1])
		}

		sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "prompt", RequestID: "req-page-2", Prompt: "Page again."})
		if event := readTerminalEvent(t, conn); event.Type != "turn.completed" {
			t.Fatalf("second page terminal = %+v", event)
		}
		waitServeLog(t, serveLog, "shutdown", 2)
		if serveLogCount(t, serveLog, "start ") != 3 {
			t.Fatalf("expected three fresh owners after scope switches:\n%s", readFileEventually(t, serveLog))
		}
		if argsText := readFileEventually(t, argsLog); strings.Contains(argsText, "--model") || strings.Contains(argsText, "--profile") || strings.Contains(argsText, "--reasoning-effort") {
			t.Fatalf("unexpected model selection arguments:\n%s", argsText)
		}
	})

	t.Run("environment refresh", func(t *testing.T) {
		root := shortTempDir(t)
		sessionID := "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
		serveLog := filepath.Join(root, "serve.log")
		envLog := filepath.Join(root, "env.log")
		t.Setenv("CAKE_CHROME_TEST_SERVE_LOG", serveLog)
		t.Setenv("CAKE_CHROME_TEST_ENV_LOG", envLog)
		if _, err := config.SetEnvironmentValue(root, "CAKE_CHROME_TEST_PRIVATE", "one"); err != nil {
			t.Fatal(err)
		}
		binary := writeCake(t, root, envServeCake)
		ctx, cancel := context.WithCancel(context.Background())
		socket, wait := startDaemon(t, ctx, root, binary)
		defer func() {
			cancel()
			wait()
		}()

		conn := dial(t, socket)
		defer conn.Close()
		sendHello(t, conn, 0)
		expectIdleState(t, conn, nil)
		sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "prompt", RequestID: "req-env-1", Prompt: "First."})
		if event := readTerminalEvent(t, conn); event.Type != "turn.completed" {
			t.Fatalf("first terminal = %+v", event)
		}
		if got := strings.TrimSpace(waitFileLines(t, envLog, 1)); got != "one" {
			t.Fatalf("first private env = %q", got)
		}

		if _, err := config.SetEnvironmentValue(root, "CAKE_CHROME_TEST_PRIVATE", "two"); err != nil {
			t.Fatal(err)
		}
		sendClient(t, conn, protocol.ClientMessage{
			V:         1,
			Type:      "prompt",
			RequestID: "req-env-2",
			Prompt:    "Second.",
			SessionID: sessionID,
		})
		if event := readTerminalEvent(t, conn); event.Type != "turn.completed" {
			t.Fatalf("second terminal = %+v", event)
		}
		lines := strings.Split(strings.TrimSpace(waitFileLines(t, envLog, 2)), "\n")
		if lines[0] != "one" || lines[1] != "two" {
			t.Fatalf("private env sequence = %v", lines)
		}
		waitServeLog(t, serveLog, "start "+sessionID+" "+sessionID, 1)
		waitServeLog(t, serveLog, "shutdown", 1)
	})
}

func TestServeOwnerIdleRetirementAndResume(t *testing.T) {
	root := shortTempDir(t)
	sessionID := "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
	serveLog := filepath.Join(root, "serve.log")
	argsFile := filepath.Join(root, "args")
	t.Setenv("CAKE_CHROME_TEST_SERVE_LOG", serveLog)
	t.Setenv("CAKE_CHROME_TEST_ARGS", argsFile)
	t.Setenv("CAKE_CHROME_TEST_PROMPT", filepath.Join(root, "prompt"))
	t.Setenv("CAKE_CHROME_TEST_SESSION_ARGS", filepath.Join(root, "session-args"))
	t.Setenv("CAKE_CHROME_TEST_SESSION_CWD", filepath.Join(root, "session-cwd"))
	t.Setenv("CAKE_CHROME_TEST_STARTED", filepath.Join(root, "started"))
	t.Setenv("CAKE_CHROME_TEST_ALLOWED_WORKSPACE", canonicalPageWorkspace(t, root))
	binary := writeCake(t, root, followUpCake)
	ctx, cancel := context.WithCancel(context.Background())
	socket, wait := startDaemonWithOptions(t, ctx, root, binary, Options{OwnerIdleTimeout: 250 * time.Millisecond})
	defer func() {
		cancel()
		wait()
	}()

	conn := dial(t, socket)
	defer conn.Close()
	sendHelloWithConversation(t, conn, 0, "conv-idle")
	expectIdleState(t, conn, nil)

	sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "prompt", RequestID: "req-idle-1", ConversationID: "conv-idle", Prompt: "First."})
	if event := readTerminalEvent(t, conn); event.Type != "turn.completed" || event.SessionID != sessionID {
		t.Fatalf("first terminal = %+v", event)
	}
	waitServeLog(t, serveLog, "start new "+sessionID, 1)
	waitServeLog(t, serveLog, "shutdown", 1)
	waitServeLog(t, serveLog, "exit", 1)

	if state := readCurrentState(t, socket, "conv-idle"); state.Kind != protocol.OperationIdle || state.SessionID != "" {
		t.Fatalf("idle state after retirement = %+v", state)
	}

	sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "prompt", RequestID: "req-idle-2", ConversationID: "conv-idle", Prompt: "Resume.", SessionID: sessionID})
	if event := readTerminalEvent(t, conn); event.Type != "turn.completed" || event.SessionID != sessionID {
		t.Fatalf("resume terminal = %+v", event)
	}
	waitServeLog(t, serveLog, "start "+sessionID+" "+sessionID, 1)
	if args := readFileEventually(t, argsFile); !strings.Contains(args, "--resume\n"+sessionID) {
		t.Fatalf("resumed owner did not pass --resume:\n%s", args)
	}
}

func TestServeOwnerFailureAndNextTurnResumes(t *testing.T) {
	root := shortTempDir(t)
	sessionID := "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
	serveLog := filepath.Join(root, "serve.log")
	t.Setenv("CAKE_CHROME_TEST_SERVE_LOG", serveLog)
	binary := writeCake(t, root, crashServeCake)
	ctx, cancel := context.WithCancel(context.Background())
	socket, wait := startDaemon(t, ctx, root, binary)
	defer func() {
		cancel()
		wait()
	}()

	conn := dial(t, socket)
	defer conn.Close()
	sendHello(t, conn, 0)
	expectIdleState(t, conn, nil)

	sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "prompt", RequestID: "req-crash", Prompt: "Crash."})
	failed := readTerminalEvent(t, conn)
	if failed.Type != "turn.failed" || failed.Error != eventErrorFailed || strings.Contains(failed.Error, "RAW_CRASH_SECRET") {
		t.Fatalf("crash terminal = %+v", failed)
	}
	waitServeLog(t, serveLog, "exit", 1)

	sendClient(t, conn, protocol.ClientMessage{
		V:         1,
		Type:      "prompt",
		RequestID: "req-recover",
		Prompt:    "Recover.",
		SessionID: sessionID,
	})
	completed := readTerminalEvent(t, conn)
	if completed.Type != "turn.completed" || completed.SessionID != sessionID || completed.Result != "Recovered" {
		t.Fatalf("recovered terminal = %+v", completed)
	}
	waitServeLog(t, serveLog, "start "+sessionID+" "+sessionID, 1)
}

func TestServeCompactionEventsAndInterruption(t *testing.T) {
	t.Run("repeated compaction", func(t *testing.T) {
		root := shortTempDir(t)
		binary := writeCake(t, root, compactionServeCake)
		ctx, cancel := context.WithCancel(context.Background())
		socket, wait := startDaemon(t, ctx, root, binary)
		defer func() {
			cancel()
			wait()
		}()

		conn := dial(t, socket)
		defer conn.Close()
		sendHello(t, conn, 0)
		expectIdleState(t, conn, nil)
		sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "prompt", RequestID: "req-compact", Prompt: "Compact."})

		var events []protocol.Event
		for {
			message := readServer(t, conn)
			if message.Type == "error" {
				t.Fatalf("server error: %+v", message)
			}
			if message.Type != "event" {
				continue
			}
			events = append(events, *message.Event)
			if message.Event.Type == "turn.completed" {
				break
			}
		}
		var types []string
		for _, event := range events {
			types = append(types, event.Type)
		}
		want := []string{
			"turn.accepted",
			"turn.started",
			"compaction.started",
			"compaction.completed",
			"compaction.started",
			"compaction.completed",
			"assistant.message",
			"turn.completed",
		}
		if strings.Join(types, ",") != strings.Join(want, ",") {
			t.Fatalf("event types = %v, want %v", types, want)
		}
		first := events[3]
		if first.Status != "committed" || first.BeforeTokens == nil || *first.BeforeTokens != 120000 ||
			first.AfterTokens == nil || *first.AfterTokens != 24000 || first.ElapsedMS == nil || *first.ElapsedMS != 1600 {
			t.Fatalf("first compaction.completed = %+v", first)
		}
		second := events[5]
		if second.Status != "no_op" || second.BeforeTokens == nil || *second.BeforeTokens != 90000 || second.AfterTokens != nil || second.ElapsedMS == nil || *second.ElapsedMS != 12 {
			t.Fatalf("second compaction.completed = %+v", second)
		}
		raw, err := json.Marshal(events)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(raw), "RAW_SUMMARY_SECRET") {
			t.Fatalf("compaction summary leaked into events: %s", raw)
		}
		for _, event := range events {
			if err := event.Validate(); err != nil {
				t.Fatalf("invalid event %+v: %v", event, err)
			}
		}
	})

	t.Run("interrupted owner settles compaction", func(t *testing.T) {
		root := shortTempDir(t)
		binary := writeCake(t, root, compactionServeCake)
		ctx, cancel := context.WithCancel(context.Background())
		socket, wait := startDaemon(t, ctx, root, binary)
		defer func() {
			cancel()
			wait()
		}()

		conn := dial(t, socket)
		defer conn.Close()
		sendHello(t, conn, 0)
		expectIdleState(t, conn, nil)
		sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "prompt", RequestID: "req-interrupt", Prompt: "interrupt-compaction"})
		var events []protocol.Event
		for {
			message := readServer(t, conn)
			if message.Type == "error" {
				t.Fatalf("server error: %+v", message)
			}
			if message.Type != "event" {
				continue
			}
			events = append(events, *message.Event)
			if message.Event.Type == "turn.failed" {
				break
			}
		}
		var compacted *protocol.Event
		for index := range events {
			if events[index].Type == "compaction.completed" {
				compacted = &events[index]
			}
		}
		if compacted == nil || compacted.Status != "interrupted" || compacted.BeforeTokens == nil || *compacted.BeforeTokens != 50000 || compacted.AfterTokens != nil {
			t.Fatalf("interrupted compaction = %+v in %+v", compacted, events)
		}
		last := events[len(events)-1]
		if last.Type != "turn.failed" || last.Error != eventErrorFailed {
			t.Fatalf("interrupted terminal = %+v", last)
		}
	})
}

func TestServeFallbackPreservesPolicyAndStaysDisabled(t *testing.T) {
	variants := []struct {
		name  string
		serve string
	}{
		{
			name:  "unsupported subcommand",
			serve: `printf '%s\n' "error: unrecognized subcommand 'serve'" >&2; exit 2`,
		},
		{
			name: "incompatible ready",
			serve: `printf '%s\n' '{"type":"ready","protocol":"bogus","version":1,"session_id":"dddddddd-dddd-4ddd-8ddd-dddddddddddd","resumed":false,"cwd":"/tmp","features":["prompt_cancelled"]}'
exit 0`,
		},
	}
	for _, variant := range variants {
		t.Run(variant.name, func(t *testing.T) {
			root := shortTempDir(t)
			projectWorkspace := filepath.Join(root, "project")
			if err := os.MkdirAll(projectWorkspace, 0o755); err != nil {
				t.Fatal(err)
			}
			allowed, err := config.AddWorkspace(root, projectWorkspace, "project")
			if err != nil {
				t.Fatal(err)
			}
			serveCount := filepath.Join(root, "serve-count")
			argsFile := filepath.Join(root, "args")
			cwdFile := filepath.Join(root, "cwd")
			envFile := filepath.Join(root, "env-log")
			tokenFile := filepath.Join(root, "token")
			promptFile := filepath.Join(root, "prompt")
			t.Setenv("CAKE_CHROME_TEST_SERVE_COUNT", serveCount)
			t.Setenv("CAKE_CHROME_TEST_ARGS", argsFile)
			t.Setenv("CAKE_CHROME_TEST_CWD", cwdFile)
			t.Setenv("CAKE_CHROME_TEST_ENV", envFile)
			t.Setenv("CAKE_CHROME_TEST_TOKEN", tokenFile)
			t.Setenv("CAKE_CHROME_TEST_PROMPT", promptFile)
			t.Setenv("CAKE_CHROME_APPROVAL_TOKEN", "must-not-leak")
			if _, err := config.SetEnvironmentValue(root, "CAKE_CHROME_TEST_PRIVATE", "fallback-one"); err != nil {
				t.Fatal(err)
			}
			script := `#!/bin/sh
set -eu
if [ "${1:-}" = "serve" ]; then
  printf 'serve\n' >> "$CAKE_CHROME_TEST_SERVE_COUNT"
  ` + variant.serve + `
fi
printf 'ARGS %s\n' "$*" >> "$CAKE_CHROME_TEST_ARGS"
printf '%s\n' "$PWD" >> "$CAKE_CHROME_TEST_CWD"
printf '%s\n' "${CAKE_CHROME_TEST_PRIVATE:-missing}" >> "$CAKE_CHROME_TEST_ENV"
printf '%s\n' "${CAKE_CHROME_APPROVAL_TOKEN:-unset}" >> "$CAKE_CHROME_TEST_TOKEN"
cat > "$CAKE_CHROME_TEST_PROMPT"
printf '%s\n' '{"type":"task_start","session_id":"dddddddd-dddd-4ddd-8ddd-dddddddddddd","task_id":"td"}'
printf '%s\n' '{"type":"message","task_id":"td","role":"assistant","content":"Fallback answer","id":"msg-d"}'
printf '%s\n' '{"type":"task_complete","task_id":"td","session_id":"dddddddd-dddd-4ddd-8ddd-dddddddddddd","subtype":"success","is_error":false,"duration_ms":5,"turn_count":1,"result":"Fallback answer"}'
`
			binary := writeExecutable(t, filepath.Join(root, "fake-cake"), script)
			ctx, cancel := context.WithCancel(context.Background())
			socket, wait := startDaemon(t, ctx, root, binary)
			defer func() {
				cancel()
				wait()
			}()

			conn := dial(t, socket)
			defer conn.Close()
			sendHello(t, conn, 0)
			expectIdleState(t, conn, nil)

			sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "prompt", RequestID: "req-fallback-project", Prompt: "Project.", Workspace: allowed.Path})
			if event := readTerminalEvent(t, conn); event.Type != "turn.completed" || event.Result != "Fallback answer" {
				t.Fatalf("project fallback terminal = %+v", event)
			}
			if got := waitFileLines(t, cwdFile, 1); got != allowed.Path {
				t.Fatalf("project fallback cwd = %q, want %q", got, allowed.Path)
			}
			if got := waitFileLines(t, envFile, 1); got != "fallback-one" {
				t.Fatalf("project fallback private env = %q", got)
			}
			if got := waitFileLines(t, tokenFile, 1); got != "unset" {
				t.Fatalf("project fallback inherited retired approval token = %q", got)
			}

			sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "prompt", RequestID: "req-fallback-page", Prompt: "Page."})
			if event := readTerminalEvent(t, conn); event.Type != "turn.completed" {
				t.Fatalf("page fallback terminal = %+v", event)
			}
			waitFileLines(t, cwdFile, 2)

			serveRaw, err := os.ReadFile(serveCount)
			if err != nil {
				t.Fatal(err)
			}
			if strings.TrimSpace(string(serveRaw)) != "serve" {
				t.Fatalf("serve was invoked after fallback:\n%s", serveRaw)
			}
			argsText := waitFileLines(t, argsFile, 2)
			argLines := strings.Split(argsText, "\n")
			if strings.Contains(argsText, "--model") || strings.Contains(argsText, "--profile") || strings.Contains(argsText, "--reasoning-effort") {
				t.Fatalf("fallback passed model selection flags:\n%s", argsText)
			}
			if strings.Contains(argLines[0], "--no-tools") || strings.Contains(argLines[0], "--no-skills") || strings.Contains(argLines[0], "--no-project-config") {
				t.Fatalf("project fallback inherited page flags: %q", argLines[0])
			}
			if !strings.Contains(argLines[1], "--no-tools") || !strings.Contains(argLines[1], "--no-skills") || !strings.Contains(argLines[1], "--no-project-config") {
				t.Fatalf("page fallback omitted page flags: %q", argLines[1])
			}
			if strings.Contains(argsText, "must-not-leak") {
				t.Fatalf("fallback leaked approval token:\n%s", argsText)
			}
		})
	}
}

func TestServeOwnerStopKeepsOwnerForFollowUp(t *testing.T) {
	root := shortTempDir(t)
	sessionID := "22222222-2222-2222-2222-222222222222"
	serveLog := filepath.Join(root, "serve.log")
	t.Setenv("CAKE_CHROME_TEST_SERVE_LOG", serveLog)
	script := `#!/bin/sh
set -eu
if [ "${1:-}" = "sessions" ]; then
  printf '%s\n' '{"schema_version":1,"command":"sessions list","status":"ok","summary":{"count":1},"checks":[],"data":{"sessions":[{"session_id":"22222222-2222-2222-2222-222222222222","timestamp":"2026-12-10T18:00:00Z","first_prompt":"Wait"}]}}'
  exit 0
fi
prompt=$(cat)
case "$prompt" in
  *follow-up*)
    printf '%s\n' '{"type":"task_start","session_id":"22222222-2222-2222-2222-222222222222","task_id":"t2"}'
    printf '%s\n' '{"type":"task_complete","task_id":"t2","session_id":"22222222-2222-2222-2222-222222222222","subtype":"success","is_error":false,"duration_ms":5,"turn_count":1,"result":"Followed"}'
    exit 0
    ;;
esac
trap 'printf "%s\n" "{\"type\":\"task_complete\",\"task_id\":\"t2\",\"session_id\":\"22222222-2222-2222-2222-222222222222\",\"subtype\":\"interrupted\",\"is_error\":true,\"error\":\"stopped by user\",\"duration_ms\":5,\"turn_count\":1}"; exit 130' INT
printf '%s\n' '{"type":"task_start","session_id":"22222222-2222-2222-2222-222222222222","task_id":"t2"}'
printf '%s\n' '{"type":"message_delta","task_id":"t2","delta":"Waiting","id":"msg-2"}'
while :; do sleep 0.1; done
`
	binary := writeCake(t, root, script)
	ctx, cancel := context.WithCancel(context.Background())
	socket, wait := startDaemon(t, ctx, root, binary)
	defer func() {
		cancel()
		wait()
	}()

	conn := dial(t, socket)
	defer conn.Close()
	sendHello(t, conn, 0)
	expectIdleState(t, conn, nil)
	sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "prompt", RequestID: "req-stop-owner", Prompt: "Wait."})
	var turnID string
	for {
		message := readServer(t, conn)
		if message.Type == "error" {
			t.Fatalf("server error: %+v", message)
		}
		if message.Type != "event" {
			continue
		}
		switch message.Event.Type {
		case "turn.accepted":
			turnID = message.Event.TurnID
		case "assistant.delta":
			sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "stop", RequestID: "req-stop-owner", TurnID: turnID})
		case "turn.completed":
			if message.Event.Subtype != "interrupted" {
				t.Fatalf("stop completion = %+v", message.Event)
			}
			goto stopped
		}
	}
stopped:
	waitServeLog(t, serveLog, "prompt ", 1)
	if serveLogCount(t, serveLog, "start ") != 1 {
		t.Fatalf("unexpected serve starts:\n%s", readFileEventually(t, serveLog))
	}
	if serveLogCount(t, serveLog, "shutdown") != 0 || serveLogCount(t, serveLog, "exit") != 0 {
		t.Fatalf("owner retired after Stop:\n%s", readFileEventually(t, serveLog))
	}

	sendClient(t, conn, protocol.ClientMessage{
		V:         1,
		Type:      "prompt",
		RequestID: "req-follow-up-owner",
		Prompt:    "follow-up",
		SessionID: sessionID,
	})
	if event := readTerminalEvent(t, conn); event.Type != "turn.completed" || event.Result != "Followed" {
		t.Fatalf("follow-up after stop = %+v", event)
	}
	waitServeLog(t, serveLog, "prompt ", 2)
	if serveLogCount(t, serveLog, "start ") != 1 {
		t.Fatalf("follow-up after stop started another owner:\n%s", readFileEventually(t, serveLog))
	}
}
