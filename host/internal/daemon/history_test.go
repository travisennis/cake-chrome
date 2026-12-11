//go:build unix

package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/travisennis/cake-chrome/host/internal/config"
	"github.com/travisennis/cake-chrome/host/internal/protocol"
)

func TestHistoryPersistsAcrossDaemonRestart(t *testing.T) {
	root := shortTempDir(t)
	promptFile := filepath.Join(root, "prompt.txt")
	t.Setenv("CAKE_CHROME_TEST_PROMPT", promptFile)
	binary := writeCake(t, root, normalCake)

	firstCtx, stopFirst := context.WithCancel(context.Background())
	socket, waitFirst := startDaemon(t, firstCtx, root, binary)
	conn := dial(t, socket)
	sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "hello", LastSeq: ptr(uint64(0))})
	readServer(t, conn)
	sendClient(t, conn, protocol.ClientMessage{
		V:         1,
		Type:      "prompt",
		RequestID: "req-before-restart",
		Prompt:    "Answer before the restart.",
	})
	firstLatest := uint64(0)
	for {
		message := readServer(t, conn)
		if message.Type == "error" {
			t.Fatalf("server error: %+v", message)
		}
		if message.Type == "event" && message.Event.Type == "turn.completed" {
			firstLatest = message.Seq
			break
		}
	}
	_ = conn.Close()
	stopFirst()
	waitFirst()

	info, err := os.Stat(config.HistoryPath(root))
	if err != nil {
		t.Fatal(err)
	}
	if got := info.Mode().Perm(); got != 0o600 {
		t.Fatalf("history mode = %o, want 600", got)
	}
	if firstLatest == 0 {
		t.Fatal("first daemon ended without a sequenced turn")
	}

	secondCtx, stopSecond := context.WithCancel(context.Background())
	socket, waitSecond := startDaemon(t, secondCtx, root, binary)
	defer func() {
		stopSecond()
		waitSecond()
	}()

	replay := dial(t, socket)
	sendClient(t, replay, protocol.ClientMessage{V: 1, Type: "hello", LastSeq: ptr(uint64(0))})
	hello := readServer(t, replay)
	if hello.LatestSeq == nil || *hello.LatestSeq != firstLatest {
		t.Fatalf("restarted daemon latest_seq = %v, want %d", hello.LatestSeq, firstLatest)
	}
	replayed := uint64(0)
	for replayed < firstLatest {
		message := readServer(t, replay)
		if message.Type == "reset" {
			t.Fatalf("unexpected reset after a clean restart: %+v", message)
		}
		if message.Type == "event" {
			replayed = message.Seq
		}
	}
	if replayed != firstLatest {
		t.Fatalf("replay ended at %d, want %d", replayed, firstLatest)
	}
	_ = replay.Close()

	resumed := dial(t, socket)
	defer resumed.Close()
	sendClient(t, resumed, protocol.ClientMessage{V: 1, Type: "hello", LastSeq: ptr(firstLatest)})
	hello = readServer(t, resumed)
	if hello.LatestSeq == nil || *hello.LatestSeq != firstLatest {
		t.Fatalf("resumed daemon latest_seq = %v, want %d", hello.LatestSeq, firstLatest)
	}
	sendClient(t, resumed, protocol.ClientMessage{V: 1, Type: "ping", RequestID: "ping-after-restart"})
	if pong := readServer(t, resumed); pong.Type != "pong" {
		t.Fatalf("up-to-date reconnect replayed an event instead of the pong: %+v", pong)
	}

	sendClient(t, resumed, protocol.ClientMessage{
		V:         1,
		Type:      "prompt",
		RequestID: "req-after-restart",
		Prompt:    "Answer after the restart.",
	})
	nextSeq := uint64(0)
	for {
		message := readServer(t, resumed)
		if message.Type == "error" {
			t.Fatalf("server error after restart: %+v", message)
		}
		if message.Type == "event" {
			if nextSeq == 0 {
				nextSeq = message.Seq
			}
			if message.Event.Type == "turn.completed" {
				break
			}
		}
	}
	if nextSeq != firstLatest+1 {
		t.Fatalf("first event after restart = %d, want %d", nextSeq, firstLatest+1)
	}
}

func TestHistoryDiscardsCorruptSuffix(t *testing.T) {
	tests := []struct {
		name string
		data func(first, second protocol.ServerMessage) []byte
	}{
		{
			name: "corrupt middle",
			data: func(first, second protocol.ServerMessage) []byte {
				var raw bytes.Buffer
				for _, message := range []protocol.ServerMessage{first} {
					encoded, _ := json.Marshal(message)
					raw.Write(encoded)
					raw.WriteByte('\n')
				}
				raw.WriteString("{not json\n")
				encoded, _ := json.Marshal(second)
				raw.Write(encoded)
				raw.WriteByte('\n')
				return raw.Bytes()
			},
		},
		{
			name: "partial tail",
			data: func(first, second protocol.ServerMessage) []byte {
				encoded, _ := json.Marshal(first)
				return append(encoded, []byte("\n{\"v\":1,\"type\":\"event\",\"seq\":")...)
			},
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			root := t.TempDir()
			path := config.HistoryPath(root)
			first := protocol.EventMessage(4, protocol.Event{Type: "turn.accepted", TurnID: "turn-1"})
			second := protocol.EventMessage(5, protocol.Event{Type: "turn.completed", TurnID: "turn-1"})
			if err := os.WriteFile(path, test.data(first, second), 0o600); err != nil {
				t.Fatal(err)
			}
			store, history, latest, err := openHistoryStore(root)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = store.close() }()
			if latest != 4 {
				t.Fatalf("latest sequence = %d, want 4", latest)
			}
			if len(history) != 1 || history[0].Seq != 4 || history[0].Event.Type != "turn.accepted" {
				t.Fatalf("retained history = %+v", history)
			}
			rewritten, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			if bytes.Contains(rewritten, []byte("not json")) || bytes.Contains(rewritten, []byte(`"seq":5`)) {
				t.Fatalf("corrupt suffix survived compaction:\n%s", rewritten)
			}
		})
	}
}

func TestHistoryCompactionBoundsFile(t *testing.T) {
	root := t.TempDir()
	store, history, latest, err := openHistoryStore(root)
	if err != nil {
		t.Fatal(err)
	}
	hub := newHub("test", store, history, latest)
	total := historyCompactEventCount + 25
	for index := 0; index < total; index++ {
		hub.broadcast(protocol.Event{
			Type:   "assistant.delta",
			TurnID: "turn-1",
			Text:   "x",
		})
	}
	if len(hub.history) > maxHistory {
		t.Fatalf("in-memory history has %d events, limit is %d", len(hub.history), maxHistory)
	}
	if store.events > historyCompactEventCount {
		t.Fatalf("history store has %d events after compaction, want at most %d", store.events, historyCompactEventCount)
	}
	if err := store.close(); err != nil {
		t.Fatal(err)
	}

	store, history, latest, err = openHistoryStore(root)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.close() }()
	if latest != uint64(total) {
		t.Fatalf("latest sequence after compaction = %d, want %d", latest, total)
	}
	if len(history) > maxHistory {
		t.Fatalf("reopened history has %d events, limit is %d", len(history), maxHistory)
	}
	raw, err := os.ReadFile(config.HistoryPath(root))
	if err != nil {
		t.Fatal(err)
	}
	if lines := bytes.Count(raw, []byte{'\n'}); lines > historyCompactEventCount {
		t.Fatalf("history file has %d lines, want at most %d", lines, historyCompactEventCount)
	}
}

func TestHistoryRecoversInterruptedTurn(t *testing.T) {
	tests := []struct {
		name    string
		events  []protocol.Event
		recover bool
	}{
		{
			name: "open turn",
			events: []protocol.Event{
				{Type: "turn.accepted", TurnID: "turn-1"},
				{Type: "assistant.delta", TurnID: "turn-1", Text: "partial"},
			},
			recover: true,
		},
		{
			name: "open turn after its start was trimmed",
			events: []protocol.Event{
				{Type: "assistant.delta", TurnID: "turn-1", Text: "partial"},
				{Type: "tool.output", TurnID: "turn-1", CallID: "call-1", Output: "tail"},
			},
			recover: true,
		},
		{
			name: "completed turn",
			events: []protocol.Event{
				{Type: "turn.accepted", TurnID: "turn-1"},
				{Type: "turn.completed", TurnID: "turn-1", Subtype: "success"},
			},
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			root := t.TempDir()
			var messages []protocol.ServerMessage
			for index, event := range test.events {
				messages = append(messages, protocol.EventMessage(uint64(index+1), event))
			}
			if _, err := writeHistory(config.HistoryPath(root), messages); err != nil {
				t.Fatal(err)
			}
			store, history, latest, err := openHistoryStore(root)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = store.close() }()
			hub := newHub("test", store, history, latest)
			hub.recoverInterruptedTurn()
			expected := uint64(len(test.events))
			if test.recover {
				expected++
			}
			if hub.nextSeq != expected {
				t.Fatalf("latest sequence = %d, want %d", hub.nextSeq, expected)
			}
			last := hub.history[len(hub.history)-1]
			if test.recover {
				if last.Event.Type != "turn.failed" || last.Event.TurnID != "turn-1" {
					t.Fatalf("recovery event = %+v", last.Event)
				}
				if !strings.Contains(last.Event.Error, "restarted") {
					t.Fatalf("recovery error is not actionable: %q", last.Event.Error)
				}
			} else if last.Event.Type != "turn.completed" {
				t.Fatalf("completed history was changed: %+v", last.Event)
			}
		})
	}
}

func TestHistoryRecoversInterruptedReplay(t *testing.T) {
	tests := []struct {
		name    string
		events  []protocol.Event
		recover bool
	}{
		{
			name: "open replay",
			events: []protocol.Event{
				{Type: "session.replay.started", SessionID: "session-1"},
				{Type: "session.message", SessionID: "session-1", Role: "user", Text: "question"},
			},
			recover: true,
		},
		{
			name: "open replay after its start was trimmed",
			events: []protocol.Event{
				{Type: "session.message", SessionID: "session-1", Role: "assistant", Text: "partial"},
				{Type: "session.tool_output", SessionID: "session-1", CallID: "call-1", Output: "tail"},
			},
			recover: true,
		},
		{
			name: "open replay after a completed turn",
			events: []protocol.Event{
				{Type: "turn.accepted", TurnID: "turn-1"},
				{Type: "turn.completed", TurnID: "turn-1", Subtype: "success"},
				{Type: "session.replay.started", SessionID: "session-1"},
				{Type: "session.message", SessionID: "session-1", Role: "user", Text: "question"},
			},
			recover: true,
		},
		{
			name: "completed replay",
			events: []protocol.Event{
				{Type: "session.replay.started", SessionID: "session-1"},
				{Type: "session.message", SessionID: "session-1", Role: "assistant", Text: "answer"},
				{Type: "session.replay.completed", SessionID: "session-1"},
			},
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			root := t.TempDir()
			var messages []protocol.ServerMessage
			for index, event := range test.events {
				messages = append(messages, protocol.EventMessage(uint64(index+1), event))
			}
			if _, err := writeHistory(config.HistoryPath(root), messages); err != nil {
				t.Fatal(err)
			}
			store, history, latest, err := openHistoryStore(root)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = store.close() }()
			hub := newHub("test", store, history, latest)
			hub.recoverInterruptedTurn()
			expected := uint64(len(test.events))
			if test.recover {
				expected++
			}
			if hub.nextSeq != expected {
				t.Fatalf("latest sequence = %d, want %d", hub.nextSeq, expected)
			}
			last := hub.history[len(hub.history)-1]
			if test.recover {
				if last.Event.Type != "session.replay.failed" || last.Event.SessionID != "session-1" {
					t.Fatalf("recovery event = %+v", last.Event)
				}
				if !strings.Contains(last.Event.Error, "restarted") {
					t.Fatalf("recovery error is not actionable: %q", last.Event.Error)
				}
			} else if last.Event.Type != "session.replay.completed" {
				t.Fatalf("completed replay history was changed: %+v", last.Event)
			}
		})
	}
}

func TestHistoryResetsAheadSequence(t *testing.T) {
	root := t.TempDir()
	store, history, latest, err := openHistoryStore(root)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.close() }()
	hub := newHub("test", store, history, latest)
	client := &client{out: make(chan protocol.ServerMessage, 4)}
	if !hub.attach(client, 10) {
		t.Fatal("attach failed")
	}
	if hello := <-client.out; hello.Type != "hello" || hello.LatestSeq == nil || *hello.LatestSeq != 0 {
		t.Fatalf("unexpected hello: %+v", hello)
	}
	reset := <-client.out
	if reset.Type != "reset" || reset.Reason != "sequence_ahead" {
		t.Fatalf("unexpected reset: %+v", reset)
	}
}

func TestHistoryRejectsSymlink(t *testing.T) {
	root := t.TempDir()
	target := filepath.Join(root, "elsewhere")
	if err := os.WriteFile(target, []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, config.HistoryPath(root)); err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := openHistoryStore(root); err == nil {
		t.Fatal("openHistoryStore accepted a symlinked history file")
	}
}
