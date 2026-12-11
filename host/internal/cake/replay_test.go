package cake

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/travisennis/cake-chrome/host/internal/protocol"
)

func TestListSessionsParsesAndBounds(t *testing.T) {
	root := t.TempDir()
	prompt := strings.Repeat("a", protocol.MaxSessionPrompt+50)
	script := `#!/bin/sh
printf '%s\n' '{"status":"warning","checks":[{"status":"warning","message":"ignored"}],"data":{"sessions":[{"session_id":"session-1","timestamp":"2026-12-10T18:00:00Z","first_prompt":"` + prompt + `"},{"session_id":"","timestamp":"2026-12-10T18:00:00Z","first_prompt":"invalid"}]}}'
`
	binary := filepath.Join(root, "fake-cake")
	if err := os.WriteFile(binary, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	sessions, err := ListSessions(context.Background(), Options{
		Binary:      binary,
		Workspace:   root,
		Environment: []string{},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(sessions) != 1 {
		t.Fatalf("sessions = %+v", sessions)
	}
	if sessions[0].SessionID != "session-1" || len([]rune(sessions[0].FirstPrompt)) != protocol.MaxSessionPrompt {
		t.Fatalf("session = %+v, prompt length = %d", sessions[0], len([]rune(sessions[0].FirstPrompt)))
	}
}

func TestListSessionsReportsCakeError(t *testing.T) {
	root := t.TempDir()
	script := `#!/bin/sh
printf '%s\n' '{"status":"error","checks":[{"status":"error","message":"sessions directory is unreadable"}],"data":{"sessions":[]}}'
`
	binary := filepath.Join(root, "fake-cake")
	if err := os.WriteFile(binary, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	_, err := ListSessions(context.Background(), Options{
		Binary:      binary,
		Workspace:   root,
		Environment: []string{},
	})
	if err == nil || !strings.Contains(err.Error(), "sessions directory is unreadable") {
		t.Fatalf("error = %v", err)
	}
}

func TestCakeRecordAcceptsStructuredContent(t *testing.T) {
	var record cakeRecord
	raw := `{"type":"message","role":"assistant","content":[{"type":"text","text":"Hello "},{"type":"image"},{"type":"text","text":"world"}]}`
	if err := json.Unmarshal([]byte(raw), &record); err != nil {
		t.Fatal(err)
	}
	if got := string(record.Content); got != "Hello world" {
		t.Fatalf("content = %q", got)
	}
}

func TestReplayEventTranslatesStoredConversation(t *testing.T) {
	sessionID := "session-1"
	tests := []struct {
		name   string
		record cakeRecord
		event  protocol.Event
	}{
		{
			name:   "user message",
			record: cakeRecord{Type: "message", Role: "user", Content: "question"},
			event:  protocol.Event{Type: "session.message", SessionID: sessionID, Role: "user", Text: "question"},
		},
		{
			name:   "assistant message",
			record: cakeRecord{Type: "message", Role: "assistant", Content: "answer"},
			event:  protocol.Event{Type: "session.message", SessionID: sessionID, Role: "assistant", Text: "answer"},
		},
		{
			name:   "tool call falls back to id",
			record: cakeRecord{Type: "function_call", ID: ptr("call-1"), Name: "Read", Arguments: `{"path":"README.md"}`},
			event:  protocol.Event{Type: "session.tool_call", SessionID: sessionID, CallID: "call-1", Name: "Read", Arguments: `{"path":"README.md"}`},
		},
		{
			name:   "tool output",
			record: cakeRecord{Type: "function_call_output", CallID: "call-1", Output: "# Readme"},
			event:  protocol.Event{Type: "session.tool_output", SessionID: sessionID, CallID: "call-1", Output: "# Readme"},
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			event, ok := replayEvent(sessionID, test.record)
			if !ok || !reflect.DeepEqual(event, test.event) {
				t.Fatalf("event = %+v, ok = %v, want %+v", event, ok, test.event)
			}
		})
	}
}

func TestReplayEventSkipsNonConversationRecords(t *testing.T) {
	for _, record := range []cakeRecord{
		{Type: "session_meta"},
		{Type: "prompt_context", Role: "developer", Content: "ignored"},
		{Type: "task_start"},
		{Type: "reasoning", Content: "ignored"},
		{Type: "task_complete", Result: "answer"},
		{Type: "message", Role: "developer", Content: "ignored"},
		{Type: "function_call", Name: "Read"},
	} {
		if event, ok := replayEvent("session-1", record); ok {
			t.Fatalf("%s produced %+v", record.Type, event)
		}
	}
}

func TestReplayEventBoundsTranscriptText(t *testing.T) {
	event, ok := replayEvent("session-1", cakeRecord{
		Type:    "message",
		Role:    "assistant",
		Content: contentText(strings.Repeat("é", protocol.MaxSessionText)),
	})
	if !ok {
		t.Fatal("long assistant message was dropped")
	}
	if len(event.Text) > protocol.MaxSessionText {
		t.Fatalf("message text is %d bytes, limit is %d", len(event.Text), protocol.MaxSessionText)
	}
	if !strings.HasSuffix(event.Text, "[truncated]") {
		t.Fatalf("message text lacks a truncation marker: %q", event.Text[len(event.Text)-20:])
	}
}

func TestScanReplayReportsReplayError(t *testing.T) {
	input := strings.Join([]string{
		`{"type":"message","role":"user","content":"question"}`,
		`{"type":"replay_error","kind":"corrupt","error":"bad transcript","exit_code":1}`,
	}, "\n")
	var events []protocol.Event
	replayError, err := scanReplay(strings.NewReader(input), "session-1", func(event protocol.Event) {
		events = append(events, event)
	})
	if err != nil {
		t.Fatal(err)
	}
	if replayError != "bad transcript" {
		t.Fatalf("replay error = %q", replayError)
	}
	if len(events) != 1 || events[0].Type != "session.message" {
		t.Fatalf("events = %+v", events)
	}
}

func TestTruncateRunesKeepsLimit(t *testing.T) {
	if got := truncateRunes("abcd", 4); got != "abcd" {
		t.Fatalf("short value = %q", got)
	}
	if got := truncateRunes("abcde", 4); got != "abc…" {
		t.Fatalf("truncated value = %q", got)
	}
	if got := truncateRunes("abc", 1); got != "…" {
		t.Fatalf("one-character limit = %q", got)
	}
}

func ptr[T any](value T) *T {
	return &value
}
