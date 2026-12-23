//go:build unix

package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/travisennis/cake-chrome/host/internal/config"
	"github.com/travisennis/cake-chrome/host/internal/protocol"
)

const normalCake = `#!/bin/sh
set -eu
cat > "${CAKE_CHROME_TEST_PROMPT:-/dev/null}"
printf '%s\n' '{"type":"task_start","session_id":"11111111-1111-1111-1111-111111111111","task_id":"t1","model":"fake-model","model_config":"fake"}'
printf '%s\n' '{"type":"message_delta","task_id":"t1","delta":"Hello ","id":"msg-1"}'
printf '%s\n' '{"type":"message_delta","task_id":"t1","delta":"world","id":"msg-1"}'
printf '%s\n' '{"type":"message","task_id":"t1","role":"assistant","content":"Hello world","id":"msg-1"}'
printf '%s\n' '{"type":"turn_usage","task_id":"t1","usage":{"input_tokens":10,"output_tokens":2,"total_tokens":12},"context_window":100,"remaining_context_tokens":90}'
printf '%s\n' '{"type":"task_complete","task_id":"t1","session_id":"11111111-1111-1111-1111-111111111111","subtype":"success","is_error":false,"duration_ms":5,"turn_count":1,"tool_call_count":0,"result":"Hello world"}'
`

const projectCake = `#!/bin/sh
set -eu
printf '%s\n' "$PWD" > "$CAKE_CHROME_TEST_CWD"
printf '%s\n' "$@" > "$CAKE_CHROME_TEST_ARGS"
printf '%s' "${CAKE_CHROME_APPROVAL_TOKEN:-}" > "$CAKE_CHROME_TEST_LEGACY_TOKEN"
cat > "$CAKE_CHROME_TEST_PROMPT"
printf '%s\n' '{"type":"task_start","session_id":"33333333-3333-3333-3333-333333333333","task_id":"t3"}'
printf '%s\n' '{"type":"message","task_id":"t3","role":"assistant","content":"Project answer","id":"msg-3"}'
printf '%s\n' '{"type":"task_complete","task_id":"t3","session_id":"33333333-3333-3333-3333-333333333333","subtype":"success","is_error":false,"duration_ms":5,"turn_count":1,"result":"Project answer"}'
`

const followUpCake = `#!/bin/sh
set -eu
if [ "${1:-}" = "sessions" ]; then
  printf '%s\n' "$PWD" >> "$CAKE_CHROME_TEST_SESSION_CWD"
  printf '%s\n' "$@" >> "$CAKE_CHROME_TEST_SESSION_ARGS"
  if [ "$PWD" = "${CAKE_CHROME_TEST_ALLOWED_WORKSPACE:-}" ]; then
    printf '%s\n' '{"schema_version":1,"command":"sessions list","status":"ok","summary":{"count":1},"checks":[],"data":{"sessions":[{"session_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","timestamp":"2026-12-10T18:00:00Z","first_prompt":"First prompt"}]}}'
  else
    printf '%s\n' '{"schema_version":1,"command":"sessions list","status":"ok","summary":{"count":0},"checks":[],"data":{"sessions":[]}}'
  fi
  exit 0
fi
printf 'prompt\n' >> "$CAKE_CHROME_TEST_STARTED"
printf '%s\n' "$@" > "$CAKE_CHROME_TEST_ARGS"
cat > "$CAKE_CHROME_TEST_PROMPT"
printf '%s\n' '{"type":"task_start","session_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","task_id":"t1"}'
printf '%s\n' '{"type":"message","task_id":"t1","role":"assistant","content":"Answer","id":"msg-1"}'
printf '%s\n' '{"type":"task_complete","task_id":"t1","session_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","subtype":"success","is_error":false,"duration_ms":5,"turn_count":1,"result":"Answer"}'
`

const markerCake = `#!/bin/sh
set -eu
printf 'started\n' > "$CAKE_CHROME_TEST_STARTED"
cat > "$CAKE_CHROME_TEST_PROMPT"
printf '%s\n' '{"type":"task_start","session_id":"66666666-6666-6666-6666-666666666666","task_id":"t6"}'
printf '%s\n' '{"type":"task_complete","task_id":"t6","session_id":"66666666-6666-6666-6666-666666666666","subtype":"success","is_error":false,"duration_ms":5,"turn_count":1,"result":"Marker answer"}'
`

const stoppableCake = `#!/bin/sh
set -eu
trap 'printf "%s\n" "{\"type\":\"task_complete\",\"task_id\":\"t2\",\"session_id\":\"22222222-2222-2222-2222-222222222222\",\"subtype\":\"interrupted\",\"is_error\":true,\"error\":\"stopped by user\",\"duration_ms\":5,\"turn_count\":1}"; exit 130' INT
cat >/dev/null
printf '%s\n' '{"type":"task_start","session_id":"22222222-2222-2222-2222-222222222222","task_id":"t2"}'
printf '%s\n' '{"type":"message_delta","task_id":"t2","delta":"Waiting","id":"msg-2"}'
while :; do sleep 0.1; done
`

const sessionCake = `#!/bin/sh
set -eu
if [ "$1" = "sessions" ]; then
  printf '%s\n' "$PWD" >> "$CAKE_CHROME_TEST_SESSION_CWD"
  printf '%s\n' "$@" >> "$CAKE_CHROME_TEST_SESSION_ARGS"
  printf '%s\n' '{"schema_version":1,"command":"sessions list","status":"ok","summary":{"count":2},"checks":[],"data":{"sessions":[{"session_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","timestamp":"2026-12-10T18:00:00Z","first_prompt":"First prompt"},{"session_id":"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb","timestamp":"2026-12-09T18:00:00Z","first_prompt":"Second prompt"}]}}'
  exit 0
fi
case " $* " in
  *" replay "*)
    printf '%s\n' "$PWD" >> "$CAKE_CHROME_TEST_REPLAY_CWD"
    printf '%s\n' "$@" >> "$CAKE_CHROME_TEST_REPLAY_ARGS"
    if [ -n "${CAKE_CHROME_TEST_REPLAY_DELAY:-}" ]; then
      sleep "$CAKE_CHROME_TEST_REPLAY_DELAY"
    fi
    if [ -n "${CAKE_CHROME_TEST_REPLAY_FAIL:-}" ]; then
      printf '%s\n' '{"type":"replay_error","kind":"corrupt","error":"bad transcript","exit_code":1}'
      exit 1
    fi
    printf '%s\n' '{"type":"session_meta","session_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","working_directory":"'"$PWD"'"}'
    printf '%s\n' '{"type":"prompt_context","role":"developer","content":"ignored"}'
    printf '%s\n' '{"type":"task_start","task_id":"t1","session_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","model":"fake"}'
    printf '%s\n' '{"type":"message","role":"user","content":"What is this?"}'
    printf '%s\n' '{"type":"function_call","id":"call-1","call_id":"call-1","name":"Read","arguments":"{\"path\":\"README.md\"}"}'
    printf '%s\n' '{"type":"function_call_output","call_id":"call-1","output":"# Readme"}'
    printf '%s\n' '{"type":"message","role":"assistant","content":"An answer."}'
    printf '%s\n' '{"type":"task_complete","task_id":"t1","session_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","subtype":"success","result":"An answer."}'
    exit 0
    ;;
esac
exit 3
`

const gatedTurnCake = `#!/bin/sh
set -eu
cat >/dev/null
printf 'started\n' > "$CAKE_CHROME_TEST_CHILD_STARTED"
while [ ! -f "$CAKE_CHROME_TEST_RELEASE_START" ]; do sleep 0.02; done
printf '%s\n' '{"type":"task_start","session_id":"44444444-4444-4444-4444-444444444444","task_id":"t1"}'
printf 'started\n' > "$CAKE_CHROME_TEST_TASK_STARTED"
while [ ! -f "$CAKE_CHROME_TEST_RELEASE_END" ]; do sleep 0.02; done
printf '%s\n' '{"type":"message","task_id":"t1","role":"assistant","content":"Gated answer","id":"msg-1"}'
printf '%s\n' '{"type":"task_complete","task_id":"t1","session_id":"44444444-4444-4444-4444-444444444444","subtype":"success","is_error":false,"duration_ms":5,"turn_count":1,"result":"Gated answer"}'
`

func TestTurnStreamsAndReplays(t *testing.T) {
	root := t.TempDir()
	promptFile := filepath.Join(root, "prompt.txt")
	t.Setenv("CAKE_CHROME_TEST_PROMPT", promptFile)
	binary := writeCake(t, root, normalCake)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	socket, wait := startDaemon(t, ctx, root, binary)

	conn := dial(t, socket)
	defer conn.Close()
	hello := sendHello(t, conn, 0)
	if hello.Type != "hello" || hello.ProtocolVersion != 1 {
		t.Fatalf("unexpected hello: %+v", hello)
	}
	if !slices.Contains(hello.Capabilities, protocol.CapabilityPages) {
		t.Fatalf("hello lacks the pages capability: %+v", hello)
	}
	expectIdleState(t, conn, ptr(uint64(0)))
	sendClient(t, conn, protocol.ClientMessage{
		V:         1,
		Type:      "prompt",
		RequestID: "req-1",
		Prompt:    "Summarize the page.",
		Page: &protocol.Page{
			URL:   "https://example.com/",
			Title: "Example",
			Text:  "This is the attached page.",
		},
	})

	var lastSeq uint64
	var deltas []string
	var final string
	var completed *protocol.Event
	for completed == nil {
		message := readServer(t, conn)
		if message.Type == "error" {
			t.Fatalf("server error: %+v", message)
		}
		if message.Type != "event" {
			continue
		}
		if message.Seq <= lastSeq {
			t.Fatalf("sequence did not advance: %d then %d", lastSeq, message.Seq)
		}
		lastSeq = message.Seq
		event := message.Event
		switch event.Type {
		case "assistant.delta":
			deltas = append(deltas, event.Text)
		case "assistant.message":
			final = event.Text
		case "usage":
			if event.TotalTokens == nil || *event.TotalTokens != 12 {
				t.Fatalf("unexpected usage: %+v", event)
			}
		case "turn.completed":
			copy := *event
			completed = &copy
		}
	}
	if strings.Join(deltas, "") != "Hello world" {
		t.Fatalf("deltas = %q", deltas)
	}
	if final != "Hello world" {
		t.Fatalf("final message = %q", final)
	}
	if completed.Subtype != "success" || completed.IsError {
		t.Fatalf("unexpected completion: %+v", completed)
	}
	if completed.SessionID == "" {
		t.Fatal("completion omitted the session id")
	}
	prompt, err := os.ReadFile(promptFile)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(prompt), "This is the attached page.") {
		t.Fatalf("cake did not receive the page text:\n%s", prompt)
	}

	replay := dial(t, socket)
	defer replay.Close()
	sendClient(t, replay, protocol.ClientMessage{V: 1, Type: "hello", LastSeq: ptr(uint64(0))})
	replayed := 0
	for {
		message := readServer(t, replay)
		if message.Type == "event" && message.Event.Type == "turn.completed" {
			replayed = int(message.Seq)
			break
		}
	}
	if replayed != int(lastSeq) {
		t.Fatalf("replay ended at %d, want %d", replayed, lastSeq)
	}
	cancel()
	wait()
}

func TestAcceptedPromptByteBound(t *testing.T) {
	root := shortTempDir(t)
	t.Setenv("CAKE_CHROME_TEST_PROMPT", filepath.Join(root, "prompt.txt"))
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
	expectIdleState(t, conn, ptr(uint64(0)))

	prompt := strings.Repeat("é", protocol.MaxPrompt/2)
	if len(prompt) != protocol.MaxPrompt {
		t.Fatalf("prompt bytes = %d, want %d", len(prompt), protocol.MaxPrompt)
	}
	sendClient(t, conn, protocol.ClientMessage{
		V:         1,
		Type:      "prompt",
		RequestID: "req-max-prompt",
		Prompt:    prompt,
	})
	var accepted *protocol.Event
	for {
		message := readServer(t, conn)
		if message.Type == "error" {
			t.Fatalf("server error: %+v", message)
		}
		if message.Type != "event" || message.Event == nil {
			continue
		}
		switch message.Event.Type {
		case "turn.accepted":
			copy := *message.Event
			accepted = &copy
		case "turn.completed":
			goto completed
		}
	}

completed:
	if accepted == nil || accepted.Prompt != prompt {
		t.Fatalf("maximum prompt acceptance = %+v", accepted)
	}
	raw, err := os.ReadFile(config.HistoryPath(root))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), prompt) {
		t.Fatal("history did not retain the exact maximum prompt")
	}

	sendClient(t, conn, protocol.ClientMessage{
		V:         1,
		Type:      "prompt",
		RequestID: "req-over-prompt",
		Prompt:    prompt + "a",
	})
	response := readServer(t, conn)
	if response.Type != "error" || response.Code != "invalid_message" || response.Message != clientErrorInvalidMessage {
		t.Fatalf("oversized prompt response = %+v", response)
	}
}

func TestFollowUpResumesSession(t *testing.T) {
	root := shortTempDir(t)
	sessionID := "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
	pageWorkspace := canonicalPageWorkspace(t, root)
	argsFile := filepath.Join(root, "args")
	promptFile := filepath.Join(root, "prompt")
	sessionArgs := filepath.Join(root, "session-args")
	sessionCwd := filepath.Join(root, "session-cwd")
	started := filepath.Join(root, "started")
	t.Setenv("CAKE_CHROME_TEST_ARGS", argsFile)
	t.Setenv("CAKE_CHROME_TEST_PROMPT", promptFile)
	t.Setenv("CAKE_CHROME_TEST_SESSION_ARGS", sessionArgs)
	t.Setenv("CAKE_CHROME_TEST_SESSION_CWD", sessionCwd)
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
	sendHello(t, conn, 0)
	expectIdleState(t, conn, nil)

	sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "prompt", RequestID: "req-first", Prompt: "First question."})
	completed := readCompletedTurn(t, conn)
	if completed.SessionID != sessionID {
		t.Fatalf("first session = %q, want %q", completed.SessionID, sessionID)
	}
	firstArgs := readFileEventually(t, argsFile)
	if strings.Contains(firstArgs, "--resume") {
		t.Fatalf("first prompt unexpectedly resumed a session:\n%s", firstArgs)
	}

	sendClient(t, conn, protocol.ClientMessage{
		V:         1,
		Type:      "prompt",
		RequestID: "req-follow-up",
		Prompt:    "What did I just ask?",
		SessionID: sessionID,
	})
	completed = readCompletedTurn(t, conn)
	if completed.SessionID != sessionID {
		t.Fatalf("follow-up session = %q, want %q", completed.SessionID, sessionID)
	}
	followUpArgs := readFileEventually(t, argsFile)
	if !strings.Contains(followUpArgs, "--resume\n"+sessionID) {
		t.Fatalf("follow-up did not resume %s:\n%s", sessionID, followUpArgs)
	}
	sessionArgsText := readFileEventually(t, sessionArgs)
	if !strings.Contains(sessionArgsText, "sessions\nlist\n--json") {
		t.Fatalf("follow-up did not recheck session membership:\n%s", sessionArgsText)
	}
	if got := readFileEventually(t, sessionCwd); got != pageWorkspace {
		t.Fatalf("session list cwd = %q, want %q", got, pageWorkspace)
	}
	if got := strings.Count(readFileEventually(t, started), "prompt"); got != 2 {
		t.Fatalf("Cake starts = %d, want 2", got)
	}
}

func TestNewSessionStartsFreshCakeSession(t *testing.T) {
	root := shortTempDir(t)
	sessionID := "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
	pageWorkspace := canonicalPageWorkspace(t, root)
	argsFile := filepath.Join(root, "args")
	t.Setenv("CAKE_CHROME_TEST_ARGS", argsFile)
	t.Setenv("CAKE_CHROME_TEST_PROMPT", filepath.Join(root, "prompt"))
	t.Setenv("CAKE_CHROME_TEST_SESSION_ARGS", filepath.Join(root, "session-args"))
	t.Setenv("CAKE_CHROME_TEST_SESSION_CWD", filepath.Join(root, "session-cwd"))
	t.Setenv("CAKE_CHROME_TEST_STARTED", filepath.Join(root, "started"))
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
	sendHello(t, conn, 0)
	expectIdleState(t, conn, nil)

	sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "prompt", RequestID: "req-resume", Prompt: "Continue.", SessionID: sessionID})
	readCompletedTurn(t, conn)
	if args := readFileEventually(t, argsFile); !strings.Contains(args, "--resume\n"+sessionID) {
		t.Fatalf("first prompt did not resume the supplied session:\n%s", args)
	}

	sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "prompt", RequestID: "req-new", Prompt: "Start over."})
	readCompletedTurn(t, conn)
	if args := readFileEventually(t, argsFile); strings.Contains(args, "--resume") {
		t.Fatalf("prompt after New session resumed the old session:\n%s", args)
	}
}

func TestPromptRejectsSessionOutsideWorkspace(t *testing.T) {
	root := shortTempDir(t)
	sessionID := "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
	pageWorkspace := canonicalPageWorkspace(t, root)
	started := filepath.Join(root, "started")
	t.Setenv("CAKE_CHROME_TEST_ARGS", filepath.Join(root, "args"))
	t.Setenv("CAKE_CHROME_TEST_PROMPT", filepath.Join(root, "prompt"))
	t.Setenv("CAKE_CHROME_TEST_SESSION_ARGS", filepath.Join(root, "session-args"))
	t.Setenv("CAKE_CHROME_TEST_SESSION_CWD", filepath.Join(root, "session-cwd"))
	t.Setenv("CAKE_CHROME_TEST_STARTED", started)
	t.Setenv("CAKE_CHROME_TEST_ALLOWED_WORKSPACE", pageWorkspace)
	binary := writeCake(t, root, followUpCake)

	project := filepath.Join(root, "project")
	if err := os.MkdirAll(project, 0o755); err != nil {
		t.Fatal(err)
	}
	allowed, err := config.AddWorkspace(root, project, "project")
	if err != nil {
		t.Fatal(err)
	}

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

	sendClient(t, conn, protocol.ClientMessage{
		V:         1,
		Type:      "prompt",
		RequestID: "req-cross-workspace",
		Prompt:    "Use the page session here.",
		Workspace: allowed.Path,
		SessionID: sessionID,
	})
	response := readServer(t, conn)
	if response.Type != "error" || response.Code != "session_not_found" || response.Message != clientErrorSessionNotFound {
		t.Fatalf("cross-workspace prompt = %+v, want session_not_found", response)
	}
	if _, err := os.Stat(started); err == nil {
		t.Fatal("Cake started for a session outside the selected workspace")
	} else if !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}

	sendClient(t, conn, protocol.ClientMessage{
		V:         1,
		Type:      "prompt",
		RequestID: "req-page-workspace",
		Prompt:    "Use the page session here.",
		SessionID: sessionID,
	})
	completed := readCompletedTurn(t, conn)
	if completed.SessionID != sessionID {
		t.Fatalf("page session = %q, want %q", completed.SessionID, sessionID)
	}
	if args := readFileEventually(t, filepath.Join(root, "args")); !strings.Contains(args, "--resume\n"+sessionID) {
		t.Fatalf("page prompt did not resume the listed session:\n%s", args)
	}
}

func TestMultiPagePromptReachesCake(t *testing.T) {
	root := t.TempDir()
	promptFile := filepath.Join(root, "prompt.txt")
	t.Setenv("CAKE_CHROME_TEST_PROMPT", promptFile)
	binary := writeCake(t, root, normalCake)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	socket, wait := startDaemon(t, ctx, root, binary)

	conn := dial(t, socket)
	defer conn.Close()
	hello := sendHello(t, conn, 0)
	if !slices.Contains(hello.Capabilities, protocol.CapabilityPages) {
		t.Fatalf("hello lacks the pages capability: %+v", hello)
	}
	expectIdleState(t, conn, nil)
	sendClient(t, conn, protocol.ClientMessage{
		V:         1,
		Type:      "prompt",
		RequestID: "req-pages",
		Prompt:    "Compare these pages.",
		Pages: []protocol.Page{
			{URL: "https://example.com/alpha", Title: "Alpha", Text: "Alpha page text."},
			{URL: "https://example.com/beta", Title: "Beta", Text: "Beta page text.", Selection: "Beta selection."},
		},
	})

	for {
		message := readServer(t, conn)
		if message.Type == "error" {
			t.Fatalf("server error: %+v", message)
		}
		if message.Type == "event" && message.Event != nil && message.Event.Type == "turn.completed" {
			break
		}
	}

	prompt, err := os.ReadFile(promptFile)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"PAGES JSON",
		"END PAGES JSON",
		`"index":1`,
		`"index":2`,
		"Alpha page text.",
		"Beta page text.",
		"Beta selection.",
	} {
		if !strings.Contains(string(prompt), want) {
			t.Fatalf("cake prompt lacks %q:\n%s", want, prompt)
		}
	}
	cancel()
	wait()
}

func TestProjectLinkPagesReachCake(t *testing.T) {
	root := shortTempDir(t)
	promptFile := filepath.Join(root, "prompt.txt")
	t.Setenv("CAKE_CHROME_TEST_PROMPT", promptFile)
	binary := writeCake(t, root, normalCake)
	workspace := filepath.Join(root, "project")
	if err := os.MkdirAll(workspace, 0o755); err != nil {
		t.Fatal(err)
	}
	allowed, err := config.AddWorkspace(root, workspace, "project")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	socket, wait := startDaemon(t, ctx, root, binary)

	conn := dial(t, socket)
	defer conn.Close()
	hello := sendHello(t, conn, 0)
	if !slices.Contains(hello.Capabilities, protocol.CapabilityProjectLinks) {
		t.Fatalf("hello lacks the project-links capability: %+v", hello)
	}
	expectIdleState(t, conn, nil)
	sendClient(t, conn, protocol.ClientMessage{
		V:         1,
		Type:      "prompt",
		RequestID: "req-project-links",
		Prompt:    "Compare these pages.",
		Workspace: allowed.Path,
		Pages: []protocol.Page{
			{URL: "https://example.com/alpha", Title: "Alpha"},
			{URL: "https://example.com/beta", Title: "Beta"},
		},
	})

	var accepted *protocol.Event
	var completed *protocol.Event
	for completed == nil {
		message := readServer(t, conn)
		if message.Type == "error" {
			t.Fatalf("server error: %+v", message)
		}
		if message.Type != "event" || message.Event == nil {
			continue
		}
		switch message.Event.Type {
		case "turn.accepted":
			copy := *message.Event
			accepted = &copy
		case "turn.completed":
			copy := *message.Event
			completed = &copy
		}
	}
	if accepted == nil || accepted.Mode != "project" || accepted.Workspace != allowed.Path {
		t.Fatalf("project link acceptance = %+v", accepted)
	}

	prompt, err := os.ReadFile(promptFile)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"PAGES JSON",
		"only URLs and titles",
		"use your available tools",
		`"url":"https://example.com/alpha"`,
		`"url":"https://example.com/beta"`,
		`"title":"Alpha"`,
		`"text":""`,
	} {
		if !strings.Contains(string(prompt), want) {
			t.Fatalf("cake prompt lacks %q:\n%s", want, prompt)
		}
	}
	cancel()
	wait()
}

func TestPageModeRejectsLinkOnlyPages(t *testing.T) {
	root := shortTempDir(t)
	promptFile := filepath.Join(root, "prompt.txt")
	startedFile := filepath.Join(root, "started.txt")
	t.Setenv("CAKE_CHROME_TEST_PROMPT", promptFile)
	t.Setenv("CAKE_CHROME_TEST_STARTED", startedFile)
	binary := writeCake(t, root, markerCake)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	socket, wait := startDaemon(t, ctx, root, binary)

	conn := dial(t, socket)
	defer conn.Close()
	sendHello(t, conn, 0)
	expectIdleState(t, conn, nil)
	sendClient(t, conn, protocol.ClientMessage{
		V:         1,
		Type:      "prompt",
		RequestID: "req-page-links",
		Prompt:    "Compare these pages.",
		Pages: []protocol.Page{
			{URL: "https://example.com/alpha", Title: "Alpha"},
		},
	})
	rejected := readServer(t, conn)
	if rejected.Type != "error" || rejected.Code != "invalid_message" || rejected.Message != clientErrorInvalidMessage {
		t.Fatalf("page-mode link pages response = %+v", rejected)
	}
	if _, err := os.Stat(startedFile); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("Cake started for page-mode link-only pages: %v", err)
	}
	cancel()
	wait()
}

func TestProjectMode(t *testing.T) {
	root := t.TempDir()
	promptFile := filepath.Join(root, "project-prompt.txt")
	cwdFile := filepath.Join(root, "project-cwd.txt")
	argsFile := filepath.Join(root, "project-args.txt")
	legacyTokenFile := filepath.Join(root, "legacy-token.txt")
	t.Setenv("CAKE_CHROME_TEST_PROMPT", promptFile)
	t.Setenv("CAKE_CHROME_TEST_CWD", cwdFile)
	t.Setenv("CAKE_CHROME_TEST_ARGS", argsFile)
	t.Setenv("CAKE_CHROME_TEST_LEGACY_TOKEN", legacyTokenFile)
	t.Setenv("CAKE_CHROME_APPROVAL_TOKEN", "inherited-token-must-not-leak")
	binary := writeCake(t, root, projectCake)
	workspace := filepath.Join(root, "project")
	if err := os.MkdirAll(workspace, 0o755); err != nil {
		t.Fatal(err)
	}
	allowed, err := config.AddWorkspace(root, workspace, "project")
	if err != nil {
		t.Fatal(err)
	}
	other := filepath.Join(root, "other")
	if err := os.MkdirAll(other, 0o755); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	socket, wait := startDaemon(t, ctx, root, binary)

	conn := dial(t, socket)
	defer conn.Close()
	sendHello(t, conn, 0)
	expectIdleState(t, conn, nil)
	sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "workspaces", RequestID: "ws-1"})
	list := readServer(t, conn)
	if list.Type != "workspaces" || list.Workspaces == nil || len(*list.Workspaces) != 1 {
		t.Fatalf("unexpected workspace list: %+v", list)
	}
	if (*list.Workspaces)[0].Path != allowed.Path {
		t.Fatalf("workspace list = %+v, want %s", *list.Workspaces, allowed.Path)
	}

	sendClient(t, conn, protocol.ClientMessage{
		V:         1,
		Type:      "prompt",
		RequestID: "req-project",
		Prompt:    "Fix the build.",
		Workspace: allowed.Path,
	})
	var accepted *protocol.Event
	var completed *protocol.Event
	for completed == nil {
		message := readServer(t, conn)
		if message.Type == "error" {
			t.Fatalf("server error: %+v", message)
		}
		if message.Type != "event" {
			continue
		}
		switch message.Event.Type {
		case "turn.accepted":
			copy := *message.Event
			accepted = &copy
		case "turn.completed":
			copy := *message.Event
			completed = &copy
		}
	}
	if accepted == nil || accepted.Mode != "project" || accepted.Workspace != allowed.Path {
		t.Fatalf("unexpected project acceptance: %+v", accepted)
	}
	if completed.Subtype != "success" || completed.ResumeCommand == "" {
		t.Fatalf("unexpected project completion: %+v", completed)
	}

	cwd, err := os.ReadFile(cwdFile)
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.TrimSpace(string(cwd)); got != allowed.Path {
		t.Fatalf("cake cwd = %q, want %q", got, allowed.Path)
	}
	args, err := os.ReadFile(argsFile)
	if err != nil {
		t.Fatal(err)
	}
	argsText := string(args)
	if strings.Contains(argsText, "--no-tools") || strings.Contains(argsText, "--no-skills") || strings.Contains(argsText, "--no-project-config") || strings.Contains(argsText, "--trust-project") {
		t.Fatalf("project mode changed Cake's normal authority flags:\n%s", argsText)
	}
	if !strings.Contains(argsText, "--output-format\nstream-json") || !strings.Contains(argsText, "--fail-on-error") {
		t.Fatalf("project mode did not use stream-json:\n%s", argsText)
	}
	legacyToken, err := os.ReadFile(legacyTokenFile)
	if err != nil {
		t.Fatal(err)
	}
	if len(legacyToken) != 0 {
		t.Fatalf("inherited approval token reached Cake: %q", legacyToken)
	}
	prompt, err := os.ReadFile(promptFile)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(prompt), "project-mode turn") {
		t.Fatalf("cake did not receive the project prompt:\n%s", prompt)
	}

	sendClient(t, conn, protocol.ClientMessage{
		V:         1,
		Type:      "prompt",
		RequestID: "req-other",
		Prompt:    "Read the other directory.",
		Workspace: other,
	})
	rejected := readServer(t, conn)
	if rejected.Type != "error" || rejected.Code != "workspace_not_allowed" || rejected.Message != clientErrorWorkspaceNotAllowed {
		t.Fatalf("unexpected unallowlisted workspace response: %+v", rejected)
	}
	if strings.Contains(rejected.Message, other) {
		t.Fatalf("workspace rejection leaked the requested path: %+v", rejected)
	}

	cancel()
	wait()
}

func TestSessionListAndReplay(t *testing.T) {
	root := shortTempDir(t)
	sessionCWD := filepath.Join(root, "session-cwd")
	sessionArgs := filepath.Join(root, "session-args")
	replayCWD := filepath.Join(root, "replay-cwd")
	replayArgs := filepath.Join(root, "replay-args")
	t.Setenv("CAKE_CHROME_TEST_SESSION_CWD", sessionCWD)
	t.Setenv("CAKE_CHROME_TEST_SESSION_ARGS", sessionArgs)
	t.Setenv("CAKE_CHROME_TEST_REPLAY_CWD", replayCWD)
	t.Setenv("CAKE_CHROME_TEST_REPLAY_ARGS", replayArgs)
	binary := writeCake(t, root, sessionCake)
	workspace := filepath.Join(root, "project")
	if err := os.MkdirAll(workspace, 0o755); err != nil {
		t.Fatal(err)
	}
	allowed, err := config.AddWorkspace(root, workspace, "project")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	socket, wait := startDaemon(t, ctx, root, binary)
	defer wait()
	defer cancel()

	conn := dial(t, socket)
	defer conn.Close()
	sendHello(t, conn, 0)
	expectIdleState(t, conn, nil)

	sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "sessions", RequestID: "sessions-project", Workspace: allowed.Path})
	projectList := readServer(t, conn)
	if projectList.Type != "sessions" || projectList.Sessions == nil || len(*projectList.Sessions) != 2 {
		t.Fatalf("unexpected project session list: %+v", projectList)
	}
	if projectList.Workspace != allowed.Path || projectList.Mode != "project" {
		t.Fatalf("project session list context = %+v", projectList)
	}
	if (*projectList.Sessions)[0].SessionID == "" || (*projectList.Sessions)[0].FirstPrompt != "First prompt" {
		t.Fatalf("session list entry = %+v", (*projectList.Sessions)[0])
	}

	sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "sessions", RequestID: "sessions-page"})
	pageList := readServer(t, conn)
	if pageList.Type != "sessions" || pageList.Workspace != config.PageWorkspace(root) || pageList.Mode != "page" {
		t.Fatalf("unexpected page session list: %+v", pageList)
	}

	cwdRaw, err := os.ReadFile(sessionCWD)
	if err != nil {
		t.Fatal(err)
	}
	cwdLines := strings.Split(strings.TrimSpace(string(cwdRaw)), "\n")
	pageWorkspace, err := filepath.EvalSymlinks(config.PageWorkspace(root))
	if err != nil {
		t.Fatal(err)
	}
	if len(cwdLines) != 2 || cwdLines[0] != allowed.Path || cwdLines[1] != pageWorkspace {
		t.Fatalf("session list cwd = %q, want project then page workspace", cwdLines)
	}
	argsRaw, err := os.ReadFile(sessionArgs)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(argsRaw), "sessions\nlist\n--json") {
		t.Fatalf("session list args = %q", argsRaw)
	}

	sessionID := "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
	sendClient(t, conn, protocol.ClientMessage{
		V:         1,
		Type:      "replay",
		RequestID: "replay-1",
		Workspace: allowed.Path,
		SessionID: sessionID,
	})
	var eventTypes []string
	var started protocol.Event
	for {
		message := readServer(t, conn)
		if message.Type == "error" {
			t.Fatalf("replay error: %+v", message)
		}
		if message.Type != "event" || message.Event == nil {
			continue
		}
		event := *message.Event
		eventTypes = append(eventTypes, event.Type)
		if event.Type == "session.replay.started" {
			started = event
		}
		if event.Type == "session.replay.completed" || event.Type == "session.replay.failed" {
			break
		}
	}
	wantTypes := []string{
		"session.replay.started",
		"session.message",
		"session.tool_call",
		"session.tool_output",
		"session.message",
		"session.replay.completed",
	}
	if strings.Join(eventTypes, ",") != strings.Join(wantTypes, ",") {
		t.Fatalf("replay event types = %v, want %v", eventTypes, wantTypes)
	}
	if started.SessionID != sessionID || started.Workspace != allowed.Path || started.Mode != "project" {
		t.Fatalf("replay start = %+v", started)
	}
	if !strings.Contains(started.ResumeCommand, allowed.Path) || !strings.Contains(started.ResumeCommand, sessionID) {
		t.Fatalf("replay resume command = %q", started.ResumeCommand)
	}

	replayRaw, err := os.ReadFile(replayArgs)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(replayRaw), "--output-format\nstream-json\nreplay\n"+sessionID) {
		t.Fatalf("replay args = %q", replayRaw)
	}
	if strings.Contains(string(replayRaw), "--no-project-config") {
		t.Fatalf("replay must not use agent-run flags: %q", replayRaw)
	}
	replayCwdRaw, err := os.ReadFile(replayCWD)
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.TrimSpace(string(replayCwdRaw)); got != allowed.Path {
		t.Fatalf("replay cwd = %q, want %q", got, allowed.Path)
	}

	replayConn := dial(t, socket)
	defer replayConn.Close()
	sendHello(t, replayConn, 0)
	var replayed []string
	for {
		message := readServer(t, replayConn)
		if message.Type != "event" || message.Event == nil {
			continue
		}
		replayed = append(replayed, message.Event.Type)
		if message.Event.Type == "session.replay.completed" {
			break
		}
	}
	if strings.Join(replayed, ",") != strings.Join(wantTypes, ",") {
		t.Fatalf("replayed session history = %v, want %v", replayed, wantTypes)
	}
	expectIdleState(t, replayConn, ptr(uint64(6)))
}

func TestReplayRejectsUnlistedAndBusy(t *testing.T) {
	root := shortTempDir(t)
	t.Setenv("CAKE_CHROME_TEST_SESSION_CWD", filepath.Join(root, "session-cwd"))
	t.Setenv("CAKE_CHROME_TEST_SESSION_ARGS", filepath.Join(root, "session-args"))
	replayArgs := filepath.Join(root, "replay-args")
	t.Setenv("CAKE_CHROME_TEST_REPLAY_CWD", filepath.Join(root, "replay-cwd"))
	t.Setenv("CAKE_CHROME_TEST_REPLAY_ARGS", replayArgs)
	t.Setenv("CAKE_CHROME_TEST_REPLAY_DELAY", "1")
	binary := writeCake(t, root, sessionCake)
	ctx, cancel := context.WithCancel(context.Background())
	socket, wait := startDaemon(t, ctx, root, binary)
	defer wait()
	defer cancel()

	conn := dial(t, socket)
	defer conn.Close()
	sendHello(t, conn, 0)
	expectIdleState(t, conn, nil)

	sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "replay", RequestID: "replay-missing", SessionID: "cccccccc-cccc-4ccc-8ccc-cccccccccccc"})
	missing := readServer(t, conn)
	if missing.Type != "error" || missing.Code != "session_not_found" || missing.Message != clientErrorSessionNotFound {
		t.Fatalf("unknown session response = %+v", missing)
	}
	if _, err := os.Stat(replayArgs); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("replay started for an unlisted session: %v", err)
	}

	sessionID := "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
	sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "replay", RequestID: "replay-busy", SessionID: sessionID})
	started := readServer(t, conn)
	if started.Type != "event" || started.Event == nil || started.Event.Type != "session.replay.started" {
		t.Fatalf("replay start = %+v", started)
	}
	sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "prompt", RequestID: "req-during-replay", Prompt: "Do not start."})
	busy := readServer(t, conn)
	if busy.Type != "error" || busy.Code != "busy" {
		t.Fatalf("prompt during replay = %+v", busy)
	}
	for {
		message := readServer(t, conn)
		if message.Type == "event" && message.Event != nil && message.Event.Type == "session.replay.completed" {
			break
		}
	}
}

func TestReplayFailureIsReported(t *testing.T) {
	root := shortTempDir(t)
	t.Setenv("CAKE_CHROME_TEST_SESSION_CWD", filepath.Join(root, "session-cwd"))
	t.Setenv("CAKE_CHROME_TEST_SESSION_ARGS", filepath.Join(root, "session-args"))
	t.Setenv("CAKE_CHROME_TEST_REPLAY_CWD", filepath.Join(root, "replay-cwd"))
	t.Setenv("CAKE_CHROME_TEST_REPLAY_ARGS", filepath.Join(root, "replay-args"))
	t.Setenv("CAKE_CHROME_TEST_REPLAY_FAIL", "1")
	binary := writeCake(t, root, sessionCake)
	ctx, cancel := context.WithCancel(context.Background())
	socket, wait := startDaemon(t, ctx, root, binary)
	defer wait()
	defer cancel()

	conn := dial(t, socket)
	defer conn.Close()
	sendHello(t, conn, 0)
	expectIdleState(t, conn, nil)
	sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "replay", RequestID: "replay-fail", SessionID: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"})
	var failed *protocol.Event
	for {
		message := readServer(t, conn)
		if message.Type != "event" || message.Event == nil {
			continue
		}
		if message.Event.Type == "session.replay.failed" {
			copy := *message.Event
			failed = &copy
			break
		}
	}
	if failed == nil || failed.Error != eventErrorReplay {
		t.Fatalf("replay failure = %+v", failed)
	}
}

func canonicalPageWorkspace(t *testing.T, root string) string {
	t.Helper()
	dir, err := config.EnsurePageWorkspace(root)
	if err != nil {
		t.Fatal(err)
	}
	resolved, err := filepath.EvalSymlinks(dir)
	if err != nil {
		t.Fatal(err)
	}
	return resolved
}

func readCompletedTurn(t *testing.T, conn *testClient) *protocol.Event {
	t.Helper()
	for {
		message := readServer(t, conn)
		if message.Type == "error" {
			t.Fatalf("server error: %+v", message)
		}
		if message.Type != "event" || message.Event.Type != "turn.completed" {
			continue
		}
		completed := *message.Event
		return &completed
	}
}

func readFileEventually(t *testing.T, path string) string {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		raw, err := os.ReadFile(path)
		if err == nil && len(raw) > 0 {
			return strings.TrimSpace(string(raw))
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", path)
	return ""
}

func TestStopInterruptsTurn(t *testing.T) {
	root := t.TempDir()
	binary := writeCake(t, root, stoppableCake)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	socket, wait := startDaemon(t, ctx, root, binary)

	conn := dial(t, socket)
	defer conn.Close()
	sendHello(t, conn, 0)
	expectIdleState(t, conn, nil)
	sendClient(t, conn, protocol.ClientMessage{
		V:         1,
		Type:      "prompt",
		RequestID: "req-stop",
		Prompt:    "Wait until I stop you.",
	})

	var turnID string
	var completed *protocol.Event
	for completed == nil {
		message := readServer(t, conn)
		if message.Type != "event" {
			if message.Type == "error" {
				t.Fatalf("server error: %+v", message)
			}
			continue
		}
		switch message.Event.Type {
		case "turn.accepted":
			turnID = message.Event.TurnID
		case "assistant.delta":
			sendClient(t, conn, protocol.ClientMessage{
				V:         1,
				Type:      "stop",
				RequestID: "req-stop",
				TurnID:    turnID,
			})
		case "turn.completed":
			copy := *message.Event
			completed = &copy
		}
	}
	if completed.Subtype != "interrupted" || !completed.IsError || completed.Error != eventErrorStopped {
		t.Fatalf("unexpected completion: %+v", completed)
	}
	cancel()
	wait()
}

func TestAttachStateRestoresAcceptedAndStartedTurn(t *testing.T) {
	root := shortTempDir(t)
	childStarted := filepath.Join(root, "child-started")
	taskStarted := filepath.Join(root, "task-started")
	releaseStart := filepath.Join(root, "release-start")
	releaseEnd := filepath.Join(root, "release-end")
	t.Setenv("CAKE_CHROME_TEST_CHILD_STARTED", childStarted)
	t.Setenv("CAKE_CHROME_TEST_TASK_STARTED", taskStarted)
	t.Setenv("CAKE_CHROME_TEST_RELEASE_START", releaseStart)
	t.Setenv("CAKE_CHROME_TEST_RELEASE_END", releaseEnd)
	binary := writeCake(t, root, gatedTurnCake)
	ctx, cancel := context.WithCancel(context.Background())
	socket, wait := startDaemon(t, ctx, root, binary)
	defer func() {
		cancel()
		wait()
	}()
	pageWorkspace := config.PageWorkspace(root)

	conn := dial(t, socket)
	defer conn.Close()
	sendHello(t, conn, 0)
	expectIdleState(t, conn, ptr(uint64(0)))
	sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "prompt", RequestID: "req-gated", Prompt: "Wait for the release file."})

	var accepted protocol.Event
	var acceptedSeq uint64
	for acceptedSeq == 0 {
		message := readServer(t, conn)
		if message.Type == "error" {
			t.Fatalf("server error: %+v", message)
		}
		if message.Type == "event" && message.Event != nil && message.Event.Type == "turn.accepted" {
			accepted = *message.Event
			acceptedSeq = message.Seq
		}
	}
	readFileEventually(t, childStarted)

	reconnected := dial(t, socket)
	defer reconnected.Close()
	sendHello(t, reconnected, 0)
	replay := readServer(t, reconnected)
	if replay.Type != "event" || replay.Event == nil || replay.Event.Type != "turn.accepted" || replay.Seq != acceptedSeq {
		t.Fatalf("replayed before-state history = %+v, want turn.accepted seq %d", replay, acceptedSeq)
	}
	state := readState(t, reconnected)
	if state.AsOfSeq == nil || *state.AsOfSeq != acceptedSeq {
		t.Fatalf("state as_of_seq = %v, want %d", state.AsOfSeq, acceptedSeq)
	}
	operation := *state.Operation
	if operation.Kind != protocol.OperationTurn || operation.TurnID != accepted.TurnID || operation.RequestID != "req-gated" || operation.Workspace != pageWorkspace || operation.Mode != "page" || operation.SessionID != "" {
		t.Fatalf("accepted state operation = %+v", operation)
	}

	if err := os.WriteFile(releaseStart, []byte("release"), 0o600); err != nil {
		t.Fatal(err)
	}
	var started protocol.Event
	for started.TurnID == "" {
		message := readServer(t, conn)
		if message.Type == "error" {
			t.Fatalf("server error after release: %+v", message)
		}
		if message.Type == "event" && message.Event != nil && message.Event.Type == "turn.started" {
			started = *message.Event
		}
	}
	if started.SessionID != "44444444-4444-4444-4444-444444444444" {
		t.Fatalf("turn.started session = %q", started.SessionID)
	}
	if got := readFileEventually(t, taskStarted); got != "started" {
		t.Fatalf("task-started marker = %q", got)
	}
	live := readServer(t, reconnected)
	if live.Type != "event" || live.Event == nil || live.Event.Type != "turn.started" || live.Seq != acceptedSeq+1 {
		t.Fatalf("live event after state = %+v, want turn.started seq %d", live, acceptedSeq+1)
	}

	third := dial(t, socket)
	defer third.Close()
	sendHello(t, third, 0)
	first := readServer(t, third)
	second := readServer(t, third)
	if first.Type != "event" || first.Event == nil || first.Event.Type != "turn.accepted" {
		t.Fatalf("third replay event 1 = %+v", first)
	}
	if second.Type != "event" || second.Event == nil || second.Event.Type != "turn.started" {
		t.Fatalf("third replay event 2 = %+v", second)
	}
	thirdState := readState(t, third)
	if thirdState.AsOfSeq == nil || *thirdState.AsOfSeq != second.Seq {
		t.Fatalf("third state as_of_seq = %v, want %d", thirdState.AsOfSeq, second.Seq)
	}
	startedOp := *thirdState.Operation
	if startedOp.Kind != protocol.OperationTurn || startedOp.TurnID != accepted.TurnID || startedOp.RequestID != "req-gated" || startedOp.Workspace != pageWorkspace || startedOp.Mode != "page" || startedOp.SessionID != started.SessionID {
		t.Fatalf("started state operation = %+v", startedOp)
	}

	if err := os.WriteFile(releaseEnd, []byte("release"), 0o600); err != nil {
		t.Fatal(err)
	}
	var completedSeq uint64
	for completedSeq == 0 {
		message := readServer(t, conn)
		if message.Type == "error" {
			t.Fatalf("server error after turn: %+v", message)
		}
		if message.Type == "event" && message.Event != nil && message.Event.Type == "turn.completed" {
			completedSeq = message.Seq
		}
	}

	after := dial(t, socket)
	defer after.Close()
	sendHello(t, after, 0)
	for {
		message := readServer(t, after)
		if message.Type == "state" {
			t.Fatalf("state arrived before the turn terminal event: %+v", message)
		}
		if message.Type == "event" && message.Event != nil && message.Event.Type == "turn.completed" {
			break
		}
	}
	afterState := readState(t, after)
	if afterState.AsOfSeq == nil || *afterState.AsOfSeq != completedSeq || afterState.Operation == nil || afterState.Operation.Kind != protocol.OperationIdle {
		t.Fatalf("post-completion state = %+v, want idle at seq %d", afterState, completedSeq)
	}
}

func TestAttachStateRestoresActiveReplay(t *testing.T) {
	root := shortTempDir(t)
	t.Setenv("CAKE_CHROME_TEST_SESSION_CWD", filepath.Join(root, "session-cwd"))
	t.Setenv("CAKE_CHROME_TEST_SESSION_ARGS", filepath.Join(root, "session-args"))
	t.Setenv("CAKE_CHROME_TEST_REPLAY_CWD", filepath.Join(root, "replay-cwd"))
	t.Setenv("CAKE_CHROME_TEST_REPLAY_ARGS", filepath.Join(root, "replay-args"))
	t.Setenv("CAKE_CHROME_TEST_REPLAY_DELAY", "1")
	binary := writeCake(t, root, sessionCake)
	ctx, cancel := context.WithCancel(context.Background())
	socket, wait := startDaemon(t, ctx, root, binary)
	defer func() {
		cancel()
		wait()
	}()
	pageWorkspace := config.PageWorkspace(root)

	conn := dial(t, socket)
	defer conn.Close()
	sendHello(t, conn, 0)
	expectIdleState(t, conn, ptr(uint64(0)))
	sessionID := "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
	sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "replay", RequestID: "replay-active", SessionID: sessionID})
	startedMessage := readServer(t, conn)
	if startedMessage.Type != "event" || startedMessage.Event == nil || startedMessage.Event.Type != "session.replay.started" {
		t.Fatalf("replay start = %+v", startedMessage)
	}
	started := *startedMessage.Event

	reconnected := dial(t, socket)
	defer reconnected.Close()
	sendHello(t, reconnected, 0)
	replay := readServer(t, reconnected)
	if replay.Type != "event" || replay.Event == nil || replay.Event.Type != "session.replay.started" || replay.Seq != startedMessage.Seq {
		t.Fatalf("replayed replay start = %+v", replay)
	}
	state := readState(t, reconnected)
	if state.AsOfSeq == nil || *state.AsOfSeq != startedMessage.Seq {
		t.Fatalf("replay state as_of_seq = %v, want %d", state.AsOfSeq, startedMessage.Seq)
	}
	operation := *state.Operation
	if operation.Kind != protocol.OperationReplay || operation.RequestID != "replay-active" || operation.SessionID != sessionID || operation.Workspace != pageWorkspace || operation.Mode != "page" || operation.ResumeCommand != started.ResumeCommand || operation.ResumeCommand == "" {
		t.Fatalf("replay state operation = %+v", operation)
	}

	var completedSeq uint64
	for completedSeq == 0 {
		message := readServer(t, conn)
		if message.Type == "error" {
			t.Fatalf("replay error: %+v", message)
		}
		if message.Type == "event" && message.Event != nil && message.Event.Type == "session.replay.completed" {
			completedSeq = message.Seq
		}
	}

	after := dial(t, socket)
	defer after.Close()
	sendHello(t, after, 0)
	for {
		message := readServer(t, after)
		if message.Type == "state" {
			t.Fatalf("state arrived before replayed terminal event: %+v", message)
		}
		if message.Type == "event" && message.Event != nil && message.Event.Type == "session.replay.completed" {
			break
		}
	}
	afterState := readState(t, after)
	if afterState.AsOfSeq == nil || *afterState.AsOfSeq != completedSeq {
		t.Fatalf("completed state as_of_seq = %v, want %d", afterState.AsOfSeq, completedSeq)
	}
	if afterState.Operation.Kind != protocol.OperationIdle {
		t.Fatalf("completed state operation = %+v, want idle", *afterState.Operation)
	}
}

func TestAttachStateIgnoresPreAcceptTurn(t *testing.T) {
	d := &Daemon{hub: newHub("test", nil, nil, 0)}
	d.active = &activeTurn{
		id:             "turn-pre",
		requestID:      "req-pre",
		conversationID: "conv-a",
		mode:           "page",
		workspace:      "/tmp/page",
		accepted:       false,
	}
	for _, conversationID := range []string{"conv-a", "conv-b"} {
		client := &client{out: make(chan protocol.ServerMessage, 4), conversationID: conversationID}
		if !d.attach(client, 0) {
			t.Fatal("attach failed")
		}
		if hello := <-client.out; hello.Type != "hello" {
			t.Fatalf("expected hello, got %+v", hello)
		}
		state := <-client.out
		if state.Type != "state" || state.AsOfSeq == nil || *state.AsOfSeq != 0 || state.Operation == nil || state.Operation.Kind != protocol.OperationIdle || state.Operation.Busy {
			t.Fatalf("pre-accept state for %s = %+v, want idle", conversationID, state)
		}
	}
	d.active.accepted = true
	client := &client{out: make(chan protocol.ServerMessage, 4), conversationID: "conv-b"}
	if !d.attach(client, 0) {
		t.Fatal("attach failed")
	}
	<-client.out
	state := <-client.out
	if state.Operation == nil || state.Operation.Kind != protocol.OperationIdle || !state.Operation.Busy || state.Operation.BusyReason != protocol.BusyReasonOtherConversation {
		t.Fatalf("accepted other-conversation state = %+v, want busy", state)
	}
}

func TestConversationScopesEventsBusyStateAndStop(t *testing.T) {
	root := shortTempDir(t)
	childStarted := filepath.Join(root, "child-started")
	taskStarted := filepath.Join(root, "task-started")
	releaseStart := filepath.Join(root, "release-start")
	releaseEnd := filepath.Join(root, "release-end")
	t.Setenv("CAKE_CHROME_TEST_CHILD_STARTED", childStarted)
	t.Setenv("CAKE_CHROME_TEST_TASK_STARTED", taskStarted)
	t.Setenv("CAKE_CHROME_TEST_RELEASE_START", releaseStart)
	t.Setenv("CAKE_CHROME_TEST_RELEASE_END", releaseEnd)
	binary := writeCake(t, root, gatedTurnCake)
	ctx, cancel := context.WithCancel(context.Background())
	socket, wait := startDaemon(t, ctx, root, binary)
	defer func() {
		cancel()
		wait()
	}()

	connA := dial(t, socket)
	defer connA.Close()
	sendHelloWithConversation(t, connA, 0, "conv-a")
	expectIdleState(t, connA, ptr(uint64(0)))

	connB := dial(t, socket)
	defer connB.Close()
	sendHelloWithConversation(t, connB, 0, "conv-b")
	expectIdleState(t, connB, ptr(uint64(0)))

	sendClient(t, connA, protocol.ClientMessage{
		V:              1,
		Type:           "prompt",
		ConversationID: "conv-a",
		RequestID:      "req-a",
		Prompt:         "From window A.",
	})
	var accepted protocol.Event
	var acceptedSeq uint64
	for acceptedSeq == 0 {
		message := readServer(t, connA)
		if message.Type == "error" {
			t.Fatalf("conversation A error: %+v", message)
		}
		if message.Type == "event" && message.Event != nil && message.Event.Type == "turn.accepted" {
			accepted = *message.Event
			acceptedSeq = message.Seq
		}
	}
	if accepted.ConversationID != "conv-a" {
		t.Fatalf("turn.accepted conversation = %q, want conv-a", accepted.ConversationID)
	}
	readFileEventually(t, childStarted)

	busyState := readState(t, connB)
	if busyState.AsOfSeq == nil || *busyState.AsOfSeq != acceptedSeq {
		t.Fatalf("conversation B busy state as_of_seq = %v, want %d", busyState.AsOfSeq, acceptedSeq)
	}
	if busyState.Operation.Kind != protocol.OperationIdle || !busyState.Operation.Busy || busyState.Operation.BusyReason != protocol.BusyReasonOtherConversation {
		t.Fatalf("conversation B busy state = %+v", *busyState.Operation)
	}

	sendClient(t, connB, protocol.ClientMessage{
		V:              1,
		Type:           "prompt",
		ConversationID: "conv-b",
		RequestID:      "req-b-busy",
		Prompt:         "Rejected while A runs.",
	})
	busyError := readServer(t, connB)
	if busyError.Type != "error" || busyError.Code != "busy" {
		t.Fatalf("conversation B concurrent prompt = %+v, want busy error", busyError)
	}

	sendClient(t, connB, protocol.ClientMessage{
		V:              1,
		Type:           "stop",
		ConversationID: "conv-b",
		RequestID:      "req-stop",
		TurnID:         accepted.TurnID,
	})
	stopError := readServer(t, connB)
	if stopError.Type != "error" || stopError.Code != "turn_mismatch" {
		t.Fatalf("conversation B stop = %+v, want turn_mismatch", stopError)
	}

	lateOther := dial(t, socket)
	defer lateOther.Close()
	sendHelloWithConversation(t, lateOther, 0, "conv-b")
	lateBusy := readState(t, lateOther)
	if lateBusy.Operation.Kind != protocol.OperationIdle || !lateBusy.Operation.Busy || lateBusy.Operation.BusyReason != protocol.BusyReasonOtherConversation {
		t.Fatalf("late conversation B attach state = %+v", *lateBusy.Operation)
	}

	owner := dial(t, socket)
	defer owner.Close()
	sendHelloWithConversation(t, owner, 0, "conv-a")
	ownerReplay := readServer(t, owner)
	if ownerReplay.Type != "event" || ownerReplay.Event == nil || ownerReplay.Event.Type != "turn.accepted" || ownerReplay.Event.ConversationID != "conv-a" {
		t.Fatalf("conversation A replay = %+v", ownerReplay)
	}
	ownerState := readState(t, owner)
	if ownerState.Operation.Kind != protocol.OperationTurn || ownerState.Operation.ConversationID != "conv-a" || ownerState.Operation.TurnID != accepted.TurnID {
		t.Fatalf("conversation A attach state = %+v", *ownerState.Operation)
	}

	if err := os.WriteFile(releaseStart, []byte("release"), 0o600); err != nil {
		t.Fatal(err)
	}
	readFileEventually(t, taskStarted)
	if err := os.WriteFile(releaseEnd, []byte("release"), 0o600); err != nil {
		t.Fatal(err)
	}

	var completedSeq uint64
	for completedSeq == 0 {
		message := readServer(t, connA)
		if message.Type == "error" {
			t.Fatalf("conversation A error: %+v", message)
		}
		if message.Type == "event" && message.Event != nil {
			if message.Event.ConversationID != "conv-a" {
				t.Fatalf("conversation A event %s carried conversation %q", message.Event.Type, message.Event.ConversationID)
			}
			if message.Event.Type == "turn.completed" {
				completedSeq = message.Seq
			}
		}
	}
	idleState := readState(t, connB)
	if idleState.AsOfSeq == nil || *idleState.AsOfSeq != completedSeq || idleState.Operation.Kind != protocol.OperationIdle || idleState.Operation.Busy {
		t.Fatalf("conversation B post-turn state = %+v", idleState)
	}

	sendClient(t, connB, protocol.ClientMessage{
		V:              1,
		Type:           "prompt",
		ConversationID: "conv-b",
		RequestID:      "req-b",
		Prompt:         "From window B.",
	})
	var bAccepted protocol.Event
	for bAccepted.TurnID == "" {
		message := readServer(t, connB)
		if message.Type == "error" {
			t.Fatalf("conversation B error: %+v", message)
		}
		if message.Type == "event" && message.Event != nil && message.Event.Type == "turn.accepted" {
			bAccepted = *message.Event
		}
	}
	if bAccepted.ConversationID != "conv-b" {
		t.Fatalf("conversation B turn.accepted = %q, want conv-b", bAccepted.ConversationID)
	}

	busyForA := readState(t, connA)
	if busyForA.Operation.Kind != protocol.OperationIdle || !busyForA.Operation.Busy || busyForA.Operation.BusyReason != protocol.BusyReasonOtherConversation {
		t.Fatalf("conversation A busy state after B started = %+v", *busyForA.Operation)
	}

	var bCompleted bool
	for !bCompleted {
		message := readServer(t, connB)
		if message.Type == "error" {
			t.Fatalf("conversation B error: %+v", message)
		}
		if message.Type == "event" && message.Event != nil {
			if message.Event.ConversationID != "conv-b" {
				t.Fatalf("conversation B event %s carried conversation %q", message.Event.Type, message.Event.ConversationID)
			}
			if message.Event.Type == "turn.completed" {
				bCompleted = true
			}
		}
	}
	idleForA := readState(t, connA)
	if idleForA.Operation.Kind != protocol.OperationIdle || idleForA.Operation.Busy {
		t.Fatalf("conversation A post-B state = %+v", idleForA)
	}
}

func TestConversationScopesReplayEvents(t *testing.T) {
	root := shortTempDir(t)
	t.Setenv("CAKE_CHROME_TEST_SESSION_CWD", filepath.Join(root, "session-cwd"))
	t.Setenv("CAKE_CHROME_TEST_SESSION_ARGS", filepath.Join(root, "session-args"))
	t.Setenv("CAKE_CHROME_TEST_REPLAY_CWD", filepath.Join(root, "replay-cwd"))
	t.Setenv("CAKE_CHROME_TEST_REPLAY_ARGS", filepath.Join(root, "replay-args"))
	t.Setenv("CAKE_CHROME_TEST_REPLAY_DELAY", "0.4")
	binary := writeCake(t, root, sessionCake)
	ctx, cancel := context.WithCancel(context.Background())
	socket, wait := startDaemon(t, ctx, root, binary)
	defer func() {
		cancel()
		wait()
	}()

	connA := dial(t, socket)
	defer connA.Close()
	sendHelloWithConversation(t, connA, 0, "conv-a")
	expectIdleState(t, connA, ptr(uint64(0)))

	connB := dial(t, socket)
	defer connB.Close()
	sendHelloWithConversation(t, connB, 0, "conv-b")
	expectIdleState(t, connB, ptr(uint64(0)))

	sessionID := "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
	sendClient(t, connA, protocol.ClientMessage{
		V:              1,
		Type:           "replay",
		ConversationID: "conv-a",
		RequestID:      "replay-a",
		SessionID:      sessionID,
	})
	started := readServer(t, connA)
	if started.Type != "event" || started.Event == nil || started.Event.Type != "session.replay.started" || started.Event.ConversationID != "conv-a" {
		t.Fatalf("replay start = %+v", started)
	}
	busyState := readState(t, connB)
	if busyState.Operation.Kind != protocol.OperationIdle || !busyState.Operation.Busy || busyState.Operation.BusyReason != protocol.BusyReasonOtherConversation {
		t.Fatalf("conversation B replay busy state = %+v", *busyState.Operation)
	}

	var completedSeq uint64
	for completedSeq == 0 {
		message := readServer(t, connA)
		if message.Type == "error" {
			t.Fatalf("replay error: %+v", message)
		}
		if message.Type == "event" && message.Event != nil {
			if message.Event.ConversationID != "conv-a" {
				t.Fatalf("replay event %s carried conversation %q", message.Event.Type, message.Event.ConversationID)
			}
			if message.Event.Type == "session.replay.completed" {
				completedSeq = message.Seq
			}
		}
	}
	idleState := readState(t, connB)
	if idleState.AsOfSeq == nil || *idleState.AsOfSeq != completedSeq || idleState.Operation.Kind != protocol.OperationIdle || idleState.Operation.Busy {
		t.Fatalf("conversation B post-replay state = %+v", idleState)
	}
}

func TestAttachStateOrdersTerminalAroundAttach(t *testing.T) {
	for iteration := 0; iteration < 100; iteration++ {
		for _, replay := range []bool{false, true} {
			hub := newHub("test", nil, nil, 0)
			d := &Daemon{hub: hub}
			wantKind := protocol.OperationTurn
			var terminalType string
			var finish func()
			if replay {
				d.replaying = true
				d.replayRequestID = "replay-1"
				d.replaySessionID = "session-1"
				d.replayWorkspace = "/tmp/page"
				d.replayMode = "page"
				d.replayResumeCommand = "cd '/tmp/page' && cake --resume 'session-1'"
				hub.broadcast(protocol.Event{Type: "session.replay.started", SessionID: "session-1", Workspace: "/tmp/page", Mode: "page", ResumeCommand: d.replayResumeCommand})
				wantKind = protocol.OperationReplay
				terminalType = "session.replay.completed"
				finish = func() {
					d.finishReplay(&protocol.Event{Type: "session.replay.completed", SessionID: "session-1"})
				}
			} else {
				active := &activeTurn{id: "turn-1", requestID: "req-1", mode: "page", workspace: "/tmp/page", accepted: true, sessionID: "session-1"}
				d.active = active
				hub.broadcast(protocol.Event{Type: "turn.accepted", TurnID: "turn-1", RequestID: "req-1", Workspace: "/tmp/page", Mode: "page"})
				terminalType = "turn.completed"
				finish = func() {
					d.finishWithEvents(active, []protocol.Event{{Type: "turn.completed", TurnID: "turn-1", Subtype: "success"}})
				}
			}
			client := &client{out: make(chan protocol.ServerMessage, 8)}
			start := make(chan struct{})
			var wg sync.WaitGroup
			wg.Add(2)
			go func() {
				defer wg.Done()
				<-start
				d.attach(client, 0)
			}()
			go func() {
				defer wg.Done()
				<-start
				finish()
			}()
			close(start)
			wg.Wait()

			messages := make([]protocol.ServerMessage, 4)
			for index := range messages {
				messages[index] = <-client.out
			}
			if messages[0].Type != "hello" || messages[1].Type != "event" || messages[1].Seq != 1 {
				t.Fatalf("iteration %d replay=%v: unexpected prefix %+v", iteration, replay, messages[:2])
			}
			switch {
			case messages[2].Type == "state":
				if messages[2].Operation == nil || messages[2].Operation.Kind != wantKind || messages[2].AsOfSeq == nil || *messages[2].AsOfSeq != 1 {
					t.Fatalf("iteration %d replay=%v: state before terminal = %+v", iteration, replay, messages[2])
				}
				if messages[3].Type != "event" || messages[3].Seq != 2 || messages[3].Event == nil || messages[3].Event.Type != terminalType {
					t.Fatalf("iteration %d replay=%v: terminal after state = %+v", iteration, replay, messages[3])
				}
			case messages[2].Type == "event":
				if messages[2].Seq != 2 || messages[2].Event == nil || messages[2].Event.Type != terminalType {
					t.Fatalf("iteration %d replay=%v: terminal before state = %+v", iteration, replay, messages[2])
				}
				if messages[3].Type != "state" || messages[3].Operation == nil || messages[3].Operation.Kind != protocol.OperationIdle || messages[3].AsOfSeq == nil || *messages[3].AsOfSeq != 2 {
					t.Fatalf("iteration %d replay=%v: idle state after terminal = %+v", iteration, replay, messages[3])
				}
			default:
				t.Fatalf("iteration %d replay=%v: unexpected message order %+v", iteration, replay, messages)
			}
		}
	}
}

func startDaemon(t *testing.T, ctx context.Context, root, binary string) (string, func()) {
	t.Helper()
	return startDaemonWithOptions(t, ctx, root, binary, Options{})
}

func startDaemonWithOptions(t *testing.T, ctx context.Context, root, binary string, opts Options) (string, func()) {
	t.Helper()
	socket := opts.Socket
	if socket == "" {
		socket = filepath.Join(root, "host.sock")
	}
	opts.Root = root
	opts.Socket = socket
	opts.CakeBin = binary
	if opts.Version == "" {
		opts.Version = "test"
	}
	done := make(chan error, 1)
	go func() {
		done <- Run(ctx, opts)
	}()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		select {
		case err := <-done:
			t.Fatalf("daemon exited before start: %v", err)
		default:
		}
		conn, err := dialOnce(socket)
		if err == nil {
			_ = conn.Close()
			return socket, func() {
				select {
				case err := <-done:
					if err != nil {
						t.Errorf("daemon: %v", err)
					}
				case <-time.After(5 * time.Second):
					t.Error("daemon did not stop")
				}
			}
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatal("daemon did not start")
	return "", nil
}

func shortTempDir(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "cc-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return dir
}

func writeCake(t *testing.T, root, script string) string {
	t.Helper()
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	legacyFile, err := os.CreateTemp(root, "fake-cake-legacy-*")
	if err != nil {
		t.Fatal(err)
	}
	legacy := legacyFile.Name()
	if _, err := legacyFile.WriteString(script); err != nil {
		_ = legacyFile.Close()
		t.Fatal(err)
	}
	if err := legacyFile.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(legacy, 0o700); err != nil {
		t.Fatal(err)
	}
	wrapper := fmt.Sprintf("#!/bin/sh\nexport %s=1\nexport %s=%s\nexport %s=%s\nexec %s \"$@\"\n",
		fakeCakeHelperEnv,
		fakeCakeLegacyEnv, shellQuoteTest(legacy),
		fakeCakeSelfEnv, shellQuoteTest(self),
		shellQuoteTest(self))
	return writeExecutable(t, filepath.Join(root, "fake-cake"), wrapper)
}

func shellQuoteTest(value string) string {
	return "'" + strings.ReplaceAll(value, "'", "'\\''") + "'"
}

func writeExecutable(t *testing.T, path, script string) string {
	t.Helper()
	if err := os.WriteFile(path, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	return path
}

type testClient struct {
	net.Conn
	decoder *json.Decoder
}

func dialOnce(socket string) (net.Conn, error) {
	return net.DialTimeout("unix", socket, 250*time.Millisecond)
}

func dial(t *testing.T, socket string) *testClient {
	t.Helper()
	conn, err := dialOnce(socket)
	if err != nil {
		t.Fatal(err)
	}
	return &testClient{Conn: conn, decoder: json.NewDecoder(conn)}
}

func sendClient(t *testing.T, conn *testClient, message protocol.ClientMessage) {
	t.Helper()
	if err := conn.SetWriteDeadline(time.Now().Add(5 * time.Second)); err != nil {
		t.Fatal(err)
	}
	if err := json.NewEncoder(conn).Encode(message); err != nil {
		t.Fatal(err)
	}
}

func sendHello(t *testing.T, conn *testClient, lastSeq uint64) protocol.ServerMessage {
	t.Helper()
	return sendHelloWithConversation(t, conn, lastSeq, "")
}

func sendHelloWithConversation(t *testing.T, conn *testClient, lastSeq uint64, conversationID string) protocol.ServerMessage {
	t.Helper()
	sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "hello", LastSeq: ptr(lastSeq), ConversationID: conversationID})
	hello := readServer(t, conn)
	if hello.Type != "hello" {
		t.Fatalf("expected hello, got %+v", hello)
	}
	return hello
}

func expectIdleState(t *testing.T, conn *testClient, asOfSeq *uint64) protocol.ServerMessage {
	t.Helper()
	state := readState(t, conn)
	if state.Operation.Kind != protocol.OperationIdle {
		t.Fatalf("state operation = %+v, want idle", *state.Operation)
	}
	if asOfSeq != nil && (state.AsOfSeq == nil || *state.AsOfSeq != *asOfSeq) {
		t.Fatalf("state as_of_seq = %v, want %d", state.AsOfSeq, *asOfSeq)
	}
	return state
}

func readState(t *testing.T, conn *testClient) protocol.ServerMessage {
	t.Helper()
	state := readServer(t, conn)
	if state.Type != "state" || state.Operation == nil || state.AsOfSeq == nil {
		t.Fatalf("expected state snapshot, got %+v", state)
	}
	return state
}

func readServer(t *testing.T, conn *testClient) protocol.ServerMessage {
	t.Helper()
	if err := conn.SetReadDeadline(time.Now().Add(5 * time.Second)); err != nil {
		t.Fatal(err)
	}
	var message protocol.ServerMessage
	if err := conn.decoder.Decode(&message); err != nil {
		t.Fatal(err)
	}
	return message
}

func ptr[T any](value T) *T {
	return &value
}

func diagnosticNamed(t *testing.T, report protocol.DiagnosticsReport, id string) protocol.DiagnosticCheck {
	t.Helper()
	for _, check := range report.Checks {
		if check.ID == id {
			return check
		}
	}
	t.Fatalf("diagnostics report has no %s check: %+v", id, report.Checks)
	return protocol.DiagnosticCheck{}
}

const environmentCake = `#!/bin/sh
set -eu
printf '%s' "${FAKE_API_KEY:-missing}" > "$CAKE_CHROME_TEST_ENV"
cat >/dev/null
printf '%s\n' '{"type":"task_start","session_id":"77777777-7777-7777-7777-777777777777","task_id":"t7"}'
printf '%s\n' '{"type":"message","task_id":"t7","role":"assistant","content":"Env answer","id":"msg-7"}'
printf '%s\n' '{"type":"task_complete","task_id":"t7","session_id":"77777777-7777-7777-7777-777777777777","subtype":"success","is_error":false,"duration_ms":5,"turn_count":1,"result":"Env answer"}'
`

const diagnosticsCake = `#!/bin/sh
set -eu
case "$1" in
  --version)
    printf '%s\n' 'cake 0.0.0-qa'
    ;;
  debug)
    if [ -n "${FAKE_CAKE_ARGS:-}" ]; then
      printf '%s\n' "$@" > "$FAKE_CAKE_ARGS"
    fi
    cat "$FAKE_CAKE_CONFIG"
    ;;
  *)
    exit 2
    ;;
esac
`

func TestPrivateEnvironmentReachesCake(t *testing.T) {
	root := shortTempDir(t)
	valueFile := filepath.Join(root, "cake-env")
	t.Setenv("CAKE_CHROME_TEST_ENV", valueFile)
	t.Setenv("FAKE_API_KEY", "from-process")
	if _, err := config.SetEnvironmentValue(root, "FAKE_API_KEY", "from-private-file"); err != nil {
		t.Fatal(err)
	}
	binary := writeCake(t, root, environmentCake)
	ctx, cancel := context.WithCancel(context.Background())
	socket, wait := startDaemon(t, ctx, root, binary)
	defer wait()
	defer cancel()

	conn := dial(t, socket)
	defer conn.Close()
	sendHello(t, conn, 0)
	expectIdleState(t, conn, nil)
	sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "prompt", RequestID: "req-env", Prompt: "Answer."})
	for {
		message := readServer(t, conn)
		if message.Type == "error" {
			t.Fatalf("server error: %+v", message)
		}
		if message.Type == "event" && message.Event.Type == "turn.completed" {
			break
		}
	}
	raw, err := os.ReadFile(valueFile)
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.TrimSpace(string(raw)); got != "from-private-file" {
		t.Fatalf("Cake received %q, want the private env value", got)
	}
}

func TestInvalidPrivateEnvironmentRejectsBeforeCake(t *testing.T) {
	root := shortTempDir(t)
	started := filepath.Join(root, "cake-started")
	t.Setenv("CAKE_CHROME_TEST_STARTED", started)
	t.Setenv("CAKE_CHROME_TEST_PROMPT", filepath.Join(root, "prompt.txt"))
	if err := os.WriteFile(config.EnvironmentPath(root), []byte("FAKE_API_KEY=value\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	_ = os.Chmod(config.EnvironmentPath(root), 0o644)
	binary := writeCake(t, root, markerCake)
	ctx, cancel := context.WithCancel(context.Background())
	socket, wait := startDaemon(t, ctx, root, binary)
	defer wait()
	defer cancel()

	conn := dial(t, socket)
	defer conn.Close()
	sendHello(t, conn, 0)
	expectIdleState(t, conn, nil)
	sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "prompt", RequestID: "req-invalid-env", Prompt: "Answer."})
	response := readServer(t, conn)
	if response.Type != "error" || response.Code != "environment_unavailable" || response.Message != clientErrorEnvironmentUnavailable {
		t.Fatalf("invalid env response = %+v, want environment_unavailable", response)
	}
	if strings.Contains(response.Message, config.EnvironmentPath(root)) || strings.Contains(response.Message, "0644") || strings.Contains(response.Message, "FAKE_API_KEY") {
		t.Fatalf("environment error leaked host detail: %+v", response)
	}
	observer := dial(t, socket)
	defer observer.Close()
	hello := sendHello(t, observer, 0)
	if hello.LatestSeq == nil || *hello.LatestSeq != 0 {
		t.Fatalf("pre-accept rejection published history: latest_seq = %v, want 0", hello.LatestSeq)
	}
	expectIdleState(t, observer, ptr(uint64(0)))
	time.Sleep(150 * time.Millisecond)
	if _, err := os.Stat(started); err == nil {
		t.Fatal("Cake started despite the invalid private environment")
	} else if !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}

	if err := os.Chmod(config.EnvironmentPath(root), 0o600); err != nil {
		t.Fatal(err)
	}
	sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "prompt", RequestID: "req-fixed-env", Prompt: "Answer."})
	for {
		message := readServer(t, conn)
		if message.Type == "error" {
			t.Fatalf("prompt after fixing the env file failed: %+v", message)
		}
		if message.Type == "event" && message.Event.Type == "turn.completed" {
			break
		}
	}
	if _, err := os.Stat(started); err != nil {
		t.Fatalf("Cake did not start after the env file was fixed: %v", err)
	}
}

func TestEnvironmentHint(t *testing.T) {
	raw := "exit status 3: Error: Environment variable 'OPENCODE_ZEN_API_TOKEN' is not set. Please set it to your API key: environment variable not found"
	if !missingCredential(raw) {
		t.Fatalf("missingCredential(%q) = false", raw)
	}
	hint := environmentHint(raw)
	if !strings.Contains(hint, "cake-chrome-host env set OPENCODE_ZEN_API_TOKEN") {
		t.Fatalf("environment hint is not actionable: %q", hint)
	}
	if !strings.Contains(hint, "environment variable not found\n\nStore it") {
		t.Fatalf("environment hint did not extend the original error: %q", hint)
	}
	if missingCredential("Environment variable 'OPENCODE_ZEN_API_TOKEN' is set but empty") {
		t.Fatal("empty credential value matched the missing-credential pattern")
	}
	already := raw + "\nRun cake-chrome-host env set OPENCODE_ZEN_API_TOKEN"
	if got := environmentHint(already); got != already {
		t.Fatalf("environment hint duplicated itself: %q", got)
	}
}

func TestDiagnosticsReportsPageEnvironment(t *testing.T) {
	const secret = "daemon-diagnostics-secret-do-not-print"
	root := shortTempDir(t)
	configPath := filepath.Join(root, "model.json")
	if err := os.WriteFile(configPath, []byte(`{"status":"ok","data":{"model":{"name":"fake-model","source":"default_model","configured":true,"credential":{"name":"FAKE_API_KEY","present":true}}}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("FAKE_CAKE_CONFIG", configPath)
	t.Setenv("FAKE_API_KEY", secret)
	binary := writeCake(t, root, diagnosticsCake)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	socket, wait := startDaemon(t, ctx, root, binary)
	conn := dial(t, socket)
	defer conn.Close()
	sendHello(t, conn, 0)
	expectIdleState(t, conn, nil)

	sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "diagnostics", RequestID: "diagnostics-1"})
	response := readServer(t, conn)
	if response.Type != "diagnostics" || response.RequestID != "diagnostics-1" || response.Diagnostics == nil {
		t.Fatalf("unexpected diagnostics response: %+v", response)
	}
	report := *response.Diagnostics
	if report.Mode != "page" || report.Workspace == "" {
		t.Fatalf("diagnostics mode/workspace = %q/%q", report.Mode, report.Workspace)
	}
	if check := diagnosticNamed(t, report, "host"); !strings.Contains(check.Summary, "cake-chrome-host test") {
		t.Fatalf("host check = %+v", check)
	}
	if check := diagnosticNamed(t, report, "model"); check.Status != "ok" || !strings.Contains(check.Summary, "fake-model") {
		t.Fatalf("model check = %+v", check)
	}
	if check := diagnosticNamed(t, report, "credential"); check.Status != "warn" || !strings.Contains(check.Summary, "process environment") {
		t.Fatalf("credential check = %+v", check)
	}
	raw, err := json.Marshal(response)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), secret) || strings.Contains(string(raw), "FAKE_API_KEY") {
		t.Fatalf("diagnostics response leaked a credential: %s", raw)
	}

	sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "diagnostics", RequestID: "diagnostics-2", Workspace: root})
	unlisted := readServer(t, conn)
	if unlisted.Type != "error" || unlisted.Code != "workspace_not_allowed" || unlisted.Message != clientErrorWorkspaceNotAllowed {
		t.Fatalf("unlisted diagnostics workspace = %+v", unlisted)
	}

	cancel()
	wait()
}
