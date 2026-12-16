//go:build unix

package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/travisennis/cake-chrome/host/internal/config"
	"github.com/travisennis/cake-chrome/host/internal/protocol"
)

const (
	syntheticProviderName  = "SYNTHETIC_PROVIDER_010"
	syntheticSecretValue   = "synthetic-credential-value-010"
	syntheticStderrDetail  = "synthetic-stderr-detail-010"
	syntheticWorkspacePath = "synthetic-workspace-detail-010"
)

const missingCredentialCake = `#!/bin/sh
set -eu
cat >/dev/null
printf "%s\n" "Error: Environment variable 'SYNTHETIC_PROVIDER_010' is not set. Please set it to your API key: synthetic-stderr-detail-010" >&2
exit 3
`

const parserFailureCake = `#!/bin/sh
set -eu
cat >/dev/null
printf '%s\n' '{not-json synthetic-stderr-detail-010'
printf '%s\n' 'stderr error: synthetic-stderr-detail-010' >&2
exit 4
`

const silentExitCake = `#!/bin/sh
set -eu
cat >/dev/null
printf '%s\n' 'exit failure synthetic-stderr-detail-010' >&2
exit 0
`

const taskCompleteCredentialCake = `#!/bin/sh
set -eu
cat >/dev/null
cat <<'RECORD'
{"type":"task_complete","task_id":"t1","session_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","subtype":"error_during_execution","is_error":true,"error":"Environment variable 'SYNTHETIC_PROVIDER_010' is not set: synthetic-stderr-detail-010","duration_ms":5,"turn_count":1}
RECORD
`

const taskCompleteGenericCake = `#!/bin/sh
set -eu
cat >/dev/null
cat <<'RECORD'
{"type":"task_complete","task_id":"t1","session_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","subtype":"error_during_execution","is_error":true,"error":"provider failed: synthetic-stderr-detail-010","duration_ms":5,"turn_count":1}
RECORD
`

const sessionErrorCake = `#!/bin/sh
set -eu
if [ "${1:-}" = "sessions" ]; then
  printf '%s\n' "sessions list failed for SYNTHETIC_PROVIDER_010: synthetic-stderr-detail-010" >&2
  exit 2
fi
exit 9
`

const replayFailureCake = `#!/bin/sh
set -eu
if [ "${1:-}" = "sessions" ]; then
  printf '%s\n' '{"schema_version":1,"command":"sessions list","status":"ok","summary":{"count":1},"checks":[],"data":{"sessions":[{"session_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","timestamp":"2026-12-10T18:00:00Z","first_prompt":"Legacy"}]}}'
  exit 0
fi
case " $* " in
  *" replay "*)
    printf '%s\n' '{"type":"replay_error","kind":"corrupt","error":"replay failed SYNTHETIC_PROVIDER_010 synthetic-stderr-detail-010","exit_code":1}'
    printf '%s\n' 'replay stderr SYNTHETIC_PROVIDER_010 synthetic-stderr-detail-010' >&2
    exit 1
    ;;
esac
exit 2
`

type capturedLogBuffer struct {
	mu sync.Mutex
	bytes.Buffer
}

func (b *capturedLogBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.Buffer.Write(p)
}

func (b *capturedLogBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.Buffer.String()
}

func captureHostLog(t *testing.T) *capturedLogBuffer {
	t.Helper()
	buffer := &capturedLogBuffer{}
	previous := log.Writer()
	log.SetOutput(buffer)
	t.Cleanup(func() { log.SetOutput(previous) })
	return buffer
}

func readTerminalTurn(t *testing.T, conn *testClient) protocol.Event {
	t.Helper()
	for {
		message := readServer(t, conn)
		if message.Type == "error" {
			t.Fatalf("server error: %+v", message)
		}
		if message.Type == "event" && message.Event != nil &&
			(message.Event.Type == "turn.failed" || message.Event.Type == "turn.completed") {
			return *message.Event
		}
	}
}

func readReplayedEvents(t *testing.T, conn *testClient) []protocol.Event {
	t.Helper()
	var events []protocol.Event
	for {
		message := readServer(t, conn)
		switch message.Type {
		case "event":
			if message.Event != nil {
				events = append(events, *message.Event)
			}
		case "state":
			return events
		case "error":
			t.Fatalf("server error during replay: %+v", message)
		}
	}
}

func requireNoMarkers(t *testing.T, label, text string, markers ...string) {
	t.Helper()
	for _, marker := range markers {
		if strings.Contains(text, marker) {
			t.Fatalf("%s leaked %q: %s", label, marker, text)
		}
	}
}

func requireMarkers(t *testing.T, label, text string, markers ...string) {
	t.Helper()
	for _, marker := range markers {
		if !strings.Contains(text, marker) {
			t.Fatalf("%s lacks %q: %s", label, marker, text)
		}
	}
}

func encodeForInspection(t *testing.T, value any) string {
	t.Helper()
	raw, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func TestEnvironmentUnavailableResponsesAreSanitized(t *testing.T) {
	tests := []struct {
		name          string
		file          string
		mode          os.FileMode
		hostMarkers   []string
		absentMarkers []string
	}{
		{
			name:          "malformed",
			file:          syntheticProviderName + "=\nOTHER=" + syntheticSecretValue + "\n",
			mode:          0o600,
			hostMarkers:   []string{syntheticProviderName, "has an empty value"},
			absentMarkers: []string{syntheticSecretValue},
		},
		{
			name:          "unsafe permissions",
			file:          syntheticProviderName + "=" + syntheticSecretValue + "\n",
			mode:          0o644,
			hostMarkers:   []string{"0644", "expected 0600"},
			absentMarkers: []string{syntheticSecretValue},
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			root := shortTempDir(t)
			started := filepath.Join(root, "cake-started")
			t.Setenv("CAKE_CHROME_TEST_STARTED", started)
			hostLog := captureHostLog(t)
			if err := os.WriteFile(config.EnvironmentPath(root), []byte(test.file), test.mode); err != nil {
				t.Fatal(err)
			}
			if err := os.Chmod(config.EnvironmentPath(root), test.mode); err != nil {
				t.Fatal(err)
			}
			binary := writeCake(t, root, markerCake)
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

			requests := []protocol.ClientMessage{
				{V: 1, Type: "prompt", RequestID: "req-env-prompt", Prompt: "Answer."},
				{V: 1, Type: "sessions", RequestID: "req-env-sessions"},
				{V: 1, Type: "replay", RequestID: "req-env-replay", SessionID: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"},
			}
			for _, request := range requests {
				sendClient(t, conn, request)
				response := readServer(t, conn)
				if response.Type != "error" || response.Code != "environment_unavailable" || response.Message != clientErrorEnvironmentUnavailable {
					t.Fatalf("%s response = %+v", request.Type, response)
				}
				raw := encodeForInspection(t, response)
				requireNoMarkers(t, request.Type+" response", raw,
					syntheticProviderName, syntheticSecretValue, config.EnvironmentPath(root), "0644", "empty value")
			}
			if _, err := os.Stat(started); !os.IsNotExist(err) {
				t.Fatalf("Cake started despite the environment file error: %v", err)
			}
			logText := hostLog.String()
			requireMarkers(t, "host log", logText, append(test.hostMarkers, "request environment_unavailable rejected")...)
			requireNoMarkers(t, "host log", logText, test.absentMarkers...)
		})
	}
}

func TestMissingCredentialTurnIsSanitizedAndReplayed(t *testing.T) {
	root := shortTempDir(t)
	hostLog := captureHostLog(t)
	binary := writeCake(t, root, missingCredentialCake)
	ctx, cancel := context.WithCancel(context.Background())
	socket, wait := startDaemon(t, ctx, root, binary)
	conn := dial(t, socket)
	sendHello(t, conn, 0)
	expectIdleState(t, conn, nil)
	sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "prompt", RequestID: "req-credential", Prompt: "Answer."})
	failed := readTerminalTurn(t, conn)
	if failed.Type != "turn.failed" || failed.Error != eventErrorCredentialMissing {
		t.Fatalf("credential failure = %+v", failed)
	}
	rawEvent := encodeForInspection(t, failed)
	requireNoMarkers(t, "turn.failed event", rawEvent, syntheticProviderName, syntheticSecretValue, syntheticStderrDetail, "env set "+syntheticProviderName)
	historyRaw, err := os.ReadFile(config.HistoryPath(root))
	if err != nil {
		t.Fatal(err)
	}
	requireNoMarkers(t, "history.jsonl", string(historyRaw), syntheticProviderName, syntheticSecretValue, syntheticStderrDetail)
	requireMarkers(t, "history.jsonl", string(historyRaw), eventErrorCredentialMissing)

	logText := hostLog.String()
	requireMarkers(t, "host log", logText, syntheticProviderName, syntheticStderrDetail, "cake-chrome-host env set "+syntheticProviderName)
	requireNoMarkers(t, "host log", logText, syntheticSecretValue)

	_ = conn.Close()
	cancel()
	wait()

	secondCtx, stopSecond := context.WithCancel(context.Background())
	socket, waitSecond := startDaemon(t, secondCtx, root, binary)
	defer func() {
		stopSecond()
		waitSecond()
	}()
	replayed := dial(t, socket)
	defer replayed.Close()
	sendHello(t, replayed, 0)
	events := readReplayedEvents(t, replayed)
	var replayedFailure *protocol.Event
	for index := range events {
		if events[index].Type == "turn.failed" {
			replayedFailure = &events[index]
		}
	}
	if replayedFailure == nil || replayedFailure.Error != eventErrorCredentialMissing {
		t.Fatalf("replayed turn.failed = %+v", replayedFailure)
	}
	requireNoMarkers(t, "replayed failure", encodeForInspection(t, replayedFailure), syntheticProviderName, syntheticSecretValue, syntheticStderrDetail)
}

func TestTurnFailureSanitizesStderrAndParserErrors(t *testing.T) {
	tests := []struct {
		name   string
		script string
	}{
		{name: "stderr and invalid stream record", script: parserFailureCake},
		{name: "exit without task_complete", script: silentExitCake},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			root := shortTempDir(t)
			hostLog := captureHostLog(t)
			binary := writeCake(t, root, test.script)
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
			sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "prompt", RequestID: "req-failure", Prompt: "Answer."})
			failed := readTerminalTurn(t, conn)
			if failed.Type != "turn.failed" || failed.Error != eventErrorFailed {
				t.Fatalf("turn failure = %+v", failed)
			}
			requireNoMarkers(t, "turn.failed event", encodeForInspection(t, failed), syntheticStderrDetail, syntheticProviderName)
			historyRaw, err := os.ReadFile(config.HistoryPath(root))
			if err != nil {
				t.Fatal(err)
			}
			requireNoMarkers(t, "history.jsonl", string(historyRaw), syntheticStderrDetail, syntheticProviderName)
			requireMarkers(t, "history.jsonl", string(historyRaw), eventErrorFailed)
			requireMarkers(t, "host log", hostLog.String(), syntheticStderrDetail, "turn ")
		})
	}
}

func TestTaskCompleteErrorsAreSanitized(t *testing.T) {
	tests := []struct {
		name        string
		script      string
		safeError   string
		hostMarkers []string
	}{
		{
			name:        "credential",
			script:      taskCompleteCredentialCake,
			safeError:   eventErrorCredentialMissing,
			hostMarkers: []string{syntheticProviderName, syntheticStderrDetail, "cake-chrome-host env set " + syntheticProviderName},
		},
		{
			name:        "generic",
			script:      taskCompleteGenericCake,
			safeError:   eventErrorCompleted,
			hostMarkers: []string{syntheticStderrDetail},
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			root := shortTempDir(t)
			hostLog := captureHostLog(t)
			binary := writeCake(t, root, test.script)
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
			sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "prompt", RequestID: "req-complete", Prompt: "Answer."})
			completed := readTerminalTurn(t, conn)
			if completed.Type != "turn.completed" || !completed.IsError || completed.Error != test.safeError {
				t.Fatalf("task_complete error = %+v", completed)
			}
			requireNoMarkers(t, "turn.completed event", encodeForInspection(t, completed),
				syntheticProviderName, syntheticSecretValue, syntheticStderrDetail)
			historyRaw, err := os.ReadFile(config.HistoryPath(root))
			if err != nil {
				t.Fatal(err)
			}
			requireNoMarkers(t, "history.jsonl", string(historyRaw), syntheticProviderName, syntheticSecretValue, syntheticStderrDetail)
			requireMarkers(t, "history.jsonl", string(historyRaw), test.safeError)
			requireMarkers(t, "host log", hostLog.String(), test.hostMarkers...)
		})
	}
}

func TestStartFailureIsSanitized(t *testing.T) {
	root := shortTempDir(t)
	hostLog := captureHostLog(t)
	binary := filepath.Join(root, syntheticWorkspacePath+"-missing-cake")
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
	sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "prompt", RequestID: "req-start-failure", Prompt: "Answer."})
	failed := readTerminalTurn(t, conn)
	if failed.Type != "turn.failed" || failed.Error != eventErrorStart {
		t.Fatalf("start failure = %+v", failed)
	}
	requireNoMarkers(t, "start failure event", encodeForInspection(t, failed), syntheticWorkspacePath, root)
	historyRaw, err := os.ReadFile(config.HistoryPath(root))
	if err != nil {
		t.Fatal(err)
	}
	requireNoMarkers(t, "history.jsonl", string(historyRaw), syntheticWorkspacePath)
	requireMarkers(t, "host log", hostLog.String(), syntheticWorkspacePath, "start cake")
}

func TestWorkspaceAndSessionErrorsAreSanitized(t *testing.T) {
	t.Run("workspace resolution", func(t *testing.T) {
		root := shortTempDir(t)
		hostLog := captureHostLog(t)
		unlisted := filepath.Join(root, syntheticWorkspacePath)
		if err := os.MkdirAll(unlisted, 0o755); err != nil {
			t.Fatal(err)
		}
		binary := writeCake(t, root, normalCake)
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

		sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "prompt", RequestID: "req-unlisted", Prompt: "Answer.", Workspace: unlisted})
		response := readServer(t, conn)
		if response.Type != "error" || response.Code != "workspace_not_allowed" || response.Message != clientErrorWorkspaceNotAllowed {
			t.Fatalf("unlisted workspace response = %+v", response)
		}
		requireNoMarkers(t, "workspace_not_allowed response", encodeForInspection(t, response), syntheticWorkspacePath, root)
		requireMarkers(t, "host log", hostLog.String(), syntheticWorkspacePath, "request workspace_not_allowed rejected")

		allowlist := "{\"version\":1,\"workspaces\":[{\"path\":\"relative-" + syntheticWorkspacePath + "\"}]}\n"
		if err := os.WriteFile(config.WorkspacesPath(root), []byte(allowlist), 0o600); err != nil {
			t.Fatal(err)
		}
		sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "workspaces", RequestID: "req-allowlist"})
		response = readServer(t, conn)
		if response.Type != "error" || response.Code != "workspaces_unavailable" || response.Message != clientErrorWorkspacesUnavailable {
			t.Fatalf("allowlist response = %+v", response)
		}
		requireNoMarkers(t, "workspaces_unavailable response", encodeForInspection(t, response), syntheticWorkspacePath, root)
		sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "prompt", RequestID: "req-bad-allowlist", Prompt: "Answer.", Workspace: unlisted})
		response = readServer(t, conn)
		if response.Type != "error" || response.Code != "workspaces_unavailable" || response.Message != clientErrorWorkspacesUnavailable {
			t.Fatalf("prompt with broken allowlist = %+v", response)
		}
		requireNoMarkers(t, "prompt workspaces_unavailable response", encodeForInspection(t, response), syntheticWorkspacePath, root)
		requireMarkers(t, "host log", hostLog.String(), syntheticWorkspacePath, "request workspaces_unavailable rejected")
	})

	t.Run("session list", func(t *testing.T) {
		root := shortTempDir(t)
		hostLog := captureHostLog(t)
		binary := writeCake(t, root, sessionErrorCake)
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

		requests := []protocol.ClientMessage{
			{V: 1, Type: "sessions", RequestID: "req-sessions-error"},
			{V: 1, Type: "prompt", RequestID: "req-session-prompt", Prompt: "Answer.", SessionID: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"},
			{V: 1, Type: "replay", RequestID: "req-session-replay", SessionID: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"},
		}
		for _, request := range requests {
			sendClient(t, conn, request)
			response := readServer(t, conn)
			if response.Type != "error" || response.Code != "sessions_unavailable" || response.Message != clientErrorSessionsUnavailable {
				t.Fatalf("%s response = %+v", request.Type, response)
			}
			requireNoMarkers(t, request.Type+" sessions_unavailable", encodeForInspection(t, response), syntheticProviderName, syntheticStderrDetail)
		}
		logText := hostLog.String()
		requireMarkers(t, "host log", logText, syntheticProviderName, syntheticStderrDetail, "request sessions_unavailable rejected")
		if historyRaw, err := os.ReadFile(config.HistoryPath(root)); err == nil {
			requireNoMarkers(t, "history.jsonl", string(historyRaw), syntheticProviderName, syntheticStderrDetail)
		} else if !os.IsNotExist(err) {
			t.Fatal(err)
		}
	})
}

func TestReplayFailureIsSanitizedAndReplayed(t *testing.T) {
	root := shortTempDir(t)
	hostLog := captureHostLog(t)
	binary := writeCake(t, root, replayFailureCake)
	ctx, cancel := context.WithCancel(context.Background())
	socket, wait := startDaemon(t, ctx, root, binary)
	conn := dial(t, socket)
	sendHello(t, conn, 0)
	expectIdleState(t, conn, nil)
	sessionID := "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
	sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "replay", RequestID: "req-replay-failure", SessionID: sessionID})
	var failed protocol.Event
	for {
		message := readServer(t, conn)
		if message.Type == "error" {
			t.Fatalf("server error: %+v", message)
		}
		if message.Type == "event" && message.Event != nil && message.Event.Type == "session.replay.failed" {
			failed = *message.Event
			break
		}
	}
	if failed.Error != eventErrorReplay {
		t.Fatalf("replay failure = %+v", failed)
	}
	requireNoMarkers(t, "session.replay.failed event", encodeForInspection(t, failed), syntheticProviderName, syntheticStderrDetail)
	historyRaw, err := os.ReadFile(config.HistoryPath(root))
	if err != nil {
		t.Fatal(err)
	}
	requireNoMarkers(t, "history.jsonl", string(historyRaw), syntheticProviderName, syntheticStderrDetail)
	requireMarkers(t, "history.jsonl", string(historyRaw), eventErrorReplay)
	requireMarkers(t, "host log", hostLog.String(), syntheticProviderName, syntheticStderrDetail, "replay "+sessionID)
	_ = conn.Close()
	cancel()
	wait()

	secondCtx, stopSecond := context.WithCancel(context.Background())
	socket, waitSecond := startDaemon(t, secondCtx, root, binary)
	defer func() {
		stopSecond()
		waitSecond()
	}()
	replayed := dial(t, socket)
	defer replayed.Close()
	sendHello(t, replayed, 0)
	events := readReplayedEvents(t, replayed)
	var replayedFailure *protocol.Event
	for index := range events {
		if events[index].Type == "session.replay.failed" {
			replayedFailure = &events[index]
		}
	}
	if replayedFailure == nil || replayedFailure.Error != eventErrorReplay {
		t.Fatalf("replayed replay failure = %+v", replayedFailure)
	}
	requireNoMarkers(t, "replayed replay failure", encodeForInspection(t, replayedFailure), syntheticProviderName, syntheticStderrDetail)
}

func TestProtocolErrorsAreSanitized(t *testing.T) {
	root := shortTempDir(t)
	hostLog := captureHostLog(t)
	binary := writeCake(t, root, normalCake)
	ctx, cancel := context.WithCancel(context.Background())
	socket, wait := startDaemon(t, ctx, root, binary)
	defer func() {
		cancel()
		wait()
	}()

	conn := dial(t, socket)
	defer conn.Close()
	malformed := `{"v":1,"type":"prompt","request_id":"req-bad","prompt":"` + syntheticStderrDetail + `"` + "\n"
	if _, err := conn.Write([]byte(malformed)); err != nil {
		t.Fatal(err)
	}
	response := readServer(t, conn)
	if response.Type != "error" || response.Code != "invalid_json" || response.Message != clientErrorInvalidJSON {
		t.Fatalf("invalid_json response = %+v", response)
	}
	requireNoMarkers(t, "invalid_json response", encodeForInspection(t, response), syntheticStderrDetail)
	requireMarkers(t, "host log", hostLog.String(), "request invalid_json rejected", "unexpected end of JSON input")

	sendHello(t, conn, 0)
	expectIdleState(t, conn, nil)
	sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "unknown-" + syntheticStderrDetail, RequestID: "req-unknown"})
	response = readServer(t, conn)
	if response.Type != "error" || response.Code != "invalid_message" || response.Message != clientErrorInvalidMessage {
		t.Fatalf("invalid_message response = %+v", response)
	}
	requireNoMarkers(t, "invalid_message response", encodeForInspection(t, response), syntheticStderrDetail)
	requireMarkers(t, "host log", hostLog.String(), syntheticStderrDetail, "request invalid_message rejected")
	sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "ping", RequestID: "req-ping"})
	if pong := readServer(t, conn); pong.Type != "pong" || pong.RequestID != "req-ping" {
		t.Fatalf("connection unusable after rejected messages: %+v", pong)
	}
}

func TestTaskCompleteFailureWithoutErrorGetsSafeMessage(t *testing.T) {
	event := protocol.Event{Type: "turn.completed", TurnID: "turn-1", Subtype: "error_during_execution", IsError: true}
	sanitized := sanitizeEvent(event)
	if sanitized.Error != eventErrorCompleted {
		t.Fatalf("sanitized empty task_complete error = %q, want %q", sanitized.Error, eventErrorCompleted)
	}
	if normalized := normalizeHistoryEvent(event); normalized.Error != eventErrorCompleted {
		t.Fatalf("normalized empty history error = %q, want %q", normalized.Error, eventErrorCompleted)
	}
	interrupted := protocol.Event{Type: "turn.completed", TurnID: "turn-2", Subtype: "interrupted", IsError: true}
	if got := sanitizeEvent(interrupted); got.Error != "" {
		t.Fatalf("interrupted event without error gained %q", got.Error)
	}
}

func TestLegacyHistoryErrorsAreNormalized(t *testing.T) {
	root := shortTempDir(t)
	hostLog := captureHostLog(t)
	sessionID := "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
	events := []protocol.Event{
		{Type: "turn.accepted", TurnID: "turn-1", RequestID: "req-1", Workspace: "/tmp/page", Mode: "page"},
		{Type: "turn.completed", TurnID: "turn-1", Subtype: "error_during_execution", IsError: true, Error: "legacy task " + syntheticProviderName + " " + syntheticStderrDetail},
		{Type: "session.replay.started", SessionID: sessionID, Workspace: "/tmp/page", Mode: "page"},
		{Type: "session.replay.failed", SessionID: sessionID, Error: "legacy replay " + syntheticProviderName + " " + syntheticStderrDetail},
		{Type: "turn.failed", TurnID: "turn-2", Error: "legacy turn " + syntheticProviderName + " " + syntheticStderrDetail},
		{Type: "turn.completed", TurnID: "turn-3", Subtype: "interrupted", IsError: true, Error: eventErrorStopped},
		{Type: "turn.failed", TurnID: "turn-4", Error: eventErrorFailed},
	}
	messages := make([]protocol.ServerMessage, 0, len(events))
	for index, event := range events {
		messages = append(messages, protocol.EventMessage(uint64(index+1), event))
	}
	if _, err := writeHistory(config.HistoryPath(root), messages); err != nil {
		t.Fatal(err)
	}
	binary := writeCake(t, root, normalCake)
	ctx, cancel := context.WithCancel(context.Background())
	socket, wait := startDaemon(t, ctx, root, binary)
	defer func() {
		cancel()
		wait()
	}()

	conn := dial(t, socket)
	defer conn.Close()
	sendHello(t, conn, 0)
	replayed := readReplayedEvents(t, conn)
	if len(replayed) != len(events) {
		t.Fatalf("replayed %d events, want %d", len(replayed), len(events))
	}
	wantErrors := map[int]string{
		1: eventErrorCompleted,
		3: eventErrorReplay,
		4: eventErrorFailed,
		5: eventErrorStopped,
		6: eventErrorFailed,
	}
	for index, want := range wantErrors {
		if replayed[index].Error != want {
			t.Fatalf("replayed event %d error = %q, want %q", index+1, replayed[index].Error, want)
		}
	}
	requireNoMarkers(t, "replayed legacy events", encodeForInspection(t, replayed), syntheticProviderName, syntheticStderrDetail)

	rewritten, err := os.ReadFile(config.HistoryPath(root))
	if err != nil {
		t.Fatal(err)
	}
	requireNoMarkers(t, "rewritten history.jsonl", string(rewritten), syntheticProviderName, syntheticStderrDetail)
	requireMarkers(t, "rewritten history.jsonl", string(rewritten), eventErrorCompleted, eventErrorReplay, eventErrorFailed, eventErrorStopped)
	logText := hostLog.String()
	requireMarkers(t, "host log", logText,
		"history: unrecognized turn.completed error detail:", "legacy task "+syntheticProviderName,
		"history: unrecognized session.replay.failed error detail:", "legacy replay "+syntheticProviderName,
		"history: unrecognized turn.failed error detail:", "legacy turn "+syntheticProviderName)
}
