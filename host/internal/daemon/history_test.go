//go:build unix

package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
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
	sendHello(t, conn, 0)
	expectIdleState(t, conn, ptr(uint64(0)))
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
	hello := sendHello(t, replay, 0)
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
	expectIdleState(t, replay, ptr(firstLatest))
	_ = replay.Close()

	resumed := dial(t, socket)
	defer resumed.Close()
	hello = sendHello(t, resumed, firstLatest)
	if hello.LatestSeq == nil || *hello.LatestSeq != firstLatest {
		t.Fatalf("resumed daemon latest_seq = %v, want %d", hello.LatestSeq, firstLatest)
	}
	expectIdleState(t, resumed, ptr(firstLatest))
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

func TestAcceptedPromptReplaysAndSurvivesRestartWithoutPageData(t *testing.T) {
	root := shortTempDir(t)
	promptFile := filepath.Join(root, "prompt.txt")
	t.Setenv("CAKE_CHROME_TEST_PROMPT", promptFile)
	binary := writeCake(t, root, normalCake)

	page := protocol.Page{
		URL:       "https://secret.example/unique-url-008",
		Title:     "UNIQUE_PAGE_TITLE_008",
		Text:      "UNIQUE_PAGE_TEXT_008",
		Selection: "UNIQUE_SELECTION_008",
	}
	firstPrompt := "First typed question?"
	secondPrompt := "Second typed question?"
	pageMarkers := []string{page.URL, page.Title, page.Text, page.Selection}

	ctx, cancel := context.WithCancel(context.Background())
	socket, wait := startDaemon(t, ctx, root, binary)
	conn := dial(t, socket)
	sendHello(t, conn, 0)
	expectIdleState(t, conn, ptr(uint64(0)))

	readTurn := func() (protocol.Event, uint64) {
		t.Helper()
		var accepted *protocol.Event
		var completedSeq uint64
		for completedSeq == 0 {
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
				completedSeq = message.Seq
			}
		}
		if accepted == nil {
			t.Fatal("turn completed without turn.accepted")
		}
		return *accepted, completedSeq
	}

	sendClient(t, conn, protocol.ClientMessage{
		V:         1,
		Type:      "prompt",
		RequestID: "req-008-first",
		Prompt:    firstPrompt,
		Page:      &page,
	})
	firstAccepted, _ := readTurn()
	sendClient(t, conn, protocol.ClientMessage{
		V:         1,
		Type:      "prompt",
		RequestID: "req-008-second",
		Prompt:    secondPrompt,
	})
	secondAccepted, latest := readTurn()
	if firstAccepted.Prompt != firstPrompt || secondAccepted.Prompt != secondPrompt {
		t.Fatalf("live turn.accepted prompts = %q, %q; want %q, %q", firstAccepted.Prompt, secondAccepted.Prompt, firstPrompt, secondPrompt)
	}
	for index, accepted := range []protocol.Event{firstAccepted, secondAccepted} {
		encoded, err := json.Marshal(accepted)
		if err != nil {
			t.Fatal(err)
		}
		for _, marker := range pageMarkers {
			if strings.Contains(string(encoded), marker) {
				t.Fatalf("turn.accepted %d leaked page marker %q: %s", index+1, marker, encoded)
			}
		}
	}
	_ = conn.Close()
	cancel()
	wait()

	raw, err := os.ReadFile(config.HistoryPath(root))
	if err != nil {
		t.Fatal(err)
	}
	historyText := string(raw)
	for _, marker := range pageMarkers {
		if strings.Contains(historyText, marker) {
			t.Fatalf("history.jsonl leaked page marker %q", marker)
		}
	}
	if strings.Contains(historyText, "Attached page") {
		t.Fatal("history.jsonl leaked an attachment label")
	}
	for _, field := range []string{`"url":`, `"title":`, `"selection":`, `"page":`, `"pages":`} {
		if strings.Contains(historyText, field) {
			t.Fatalf("history.jsonl contains attachment field %s", field)
		}
	}
	if !strings.Contains(historyText, firstPrompt) || !strings.Contains(historyText, secondPrompt) {
		t.Fatal("history.jsonl did not retain both typed prompts")
	}
	loaded, _, err := readHistory(config.HistoryPath(root))
	if err != nil {
		t.Fatal(err)
	}
	var persistedPrompts []string
	for _, message := range loaded {
		if message.Type == "event" && message.Event != nil && message.Event.Type == "turn.accepted" {
			persistedPrompts = append(persistedPrompts, message.Event.Prompt)
		}
	}
	if len(persistedPrompts) != 2 || persistedPrompts[0] != firstPrompt || persistedPrompts[1] != secondPrompt {
		t.Fatalf("persisted turn.accepted prompts = %q, want [%q %q]", persistedPrompts, firstPrompt, secondPrompt)
	}

	secondCtx, stopSecond := context.WithCancel(context.Background())
	socket, waitSecond := startDaemon(t, secondCtx, root, binary)
	defer func() {
		stopSecond()
		waitSecond()
	}()
	replayed := dial(t, socket)
	defer replayed.Close()
	hello := sendHello(t, replayed, 0)
	if hello.LatestSeq == nil || *hello.LatestSeq != latest {
		t.Fatalf("replayed latest_seq = %v, want %d", hello.LatestSeq, latest)
	}
	var replayedPrompts []string
	completions := 0
	for {
		message := readServer(t, replayed)
		if message.Type == "reset" {
			t.Fatalf("unexpected reset during prompt replay: %+v", message)
		}
		if message.Type == "event" && message.Event != nil {
			switch message.Event.Type {
			case "turn.accepted":
				replayedPrompts = append(replayedPrompts, message.Event.Prompt)
			case "turn.completed":
				completions++
			}
		}
		if message.Type == "state" {
			break
		}
	}
	if completions != 2 {
		t.Fatalf("replayed turn completions = %d, want 2", completions)
	}
	if len(replayedPrompts) != 2 || replayedPrompts[0] != firstPrompt || replayedPrompts[1] != secondPrompt {
		t.Fatalf("replayed prompts = %q, want [%q %q]", replayedPrompts, firstPrompt, secondPrompt)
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
	if !hub.attach(client, 10, protocol.OperationSnapshot{Kind: protocol.OperationIdle}) {
		t.Fatal("attach failed")
	}
	if hello := <-client.out; hello.Type != "hello" || hello.LatestSeq == nil || *hello.LatestSeq != 0 {
		t.Fatalf("unexpected hello: %+v", hello)
	}
	reset := <-client.out
	if reset.Type != "reset" || reset.Reason != "sequence_ahead" {
		t.Fatalf("unexpected reset: %+v", reset)
	}
	state := <-client.out
	if state.Type != "state" || state.AsOfSeq == nil || *state.AsOfSeq != 0 || state.Operation == nil || state.Operation.Kind != protocol.OperationIdle {
		t.Fatalf("unexpected state after reset: %+v", state)
	}
}

func TestHistoryAttachStateAfterTrimmedReplay(t *testing.T) {
	root := t.TempDir()
	store, history, latest, err := openHistoryStore(root)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.close() }()
	if len(history) != 0 || latest != 0 {
		t.Fatalf("unexpected fresh history: len=%d latest=%d", len(history), latest)
	}
	hub := newHub("test", nil, []protocol.ServerMessage{
		protocol.EventMessage(10, protocol.Event{Type: "assistant.delta", TurnID: "turn-1", Text: "a"}),
		protocol.EventMessage(11, protocol.Event{Type: "assistant.delta", TurnID: "turn-1", Text: "b"}),
	}, 11)
	client := &client{out: make(chan protocol.ServerMessage, 8)}
	if !hub.attach(client, 0, protocol.OperationSnapshot{Kind: protocol.OperationIdle}) {
		t.Fatal("attach failed")
	}
	messages := make([]protocol.ServerMessage, 5)
	for index := range messages {
		messages[index] = <-client.out
	}
	if messages[0].Type != "hello" || messages[0].LatestSeq == nil || *messages[0].LatestSeq != 11 {
		t.Fatalf("hello = %+v", messages[0])
	}
	if messages[1].Type != "reset" || messages[1].Reason != "history_expired" || messages[1].OldestSeq == nil || *messages[1].OldestSeq != 10 {
		t.Fatalf("reset = %+v", messages[1])
	}
	if messages[2].Type != "event" || messages[2].Seq != 10 || messages[3].Type != "event" || messages[3].Seq != 11 {
		t.Fatalf("replayed events = %+v", messages[2:4])
	}
	if messages[4].Type != "state" || messages[4].AsOfSeq == nil || *messages[4].AsOfSeq != 11 || messages[4].Operation == nil || messages[4].Operation.Kind != protocol.OperationIdle {
		t.Fatalf("state after trimmed replay = %+v", messages[4])
	}
	if len(hub.history) != 2 {
		t.Fatalf("state changed retained history: len=%d", len(hub.history))
	}
}

func TestHistoryAttachFiltersByConversation(t *testing.T) {
	history := []protocol.ServerMessage{
		protocol.EventMessage(1, protocol.Event{Type: "turn.accepted", ConversationID: "conv-a", TurnID: "turn-a", RequestID: "req-a", Workspace: "/tmp/page", Mode: "page"}),
		protocol.EventMessage(2, protocol.Event{Type: "assistant.delta", ConversationID: "conv-a", TurnID: "turn-a", Text: "a"}),
		protocol.EventMessage(3, protocol.Event{Type: "turn.completed", ConversationID: "conv-a", TurnID: "turn-a", Subtype: "success"}),
		protocol.EventMessage(4, protocol.Event{Type: "turn.accepted", ConversationID: "conv-b", TurnID: "turn-b", RequestID: "req-b", Workspace: "/tmp/page", Mode: "page"}),
		protocol.EventMessage(5, protocol.Event{Type: "assistant.delta", ConversationID: "conv-b", TurnID: "turn-b", Text: "b"}),
		protocol.EventMessage(6, protocol.Event{Type: "turn.completed", ConversationID: "conv-b", TurnID: "turn-b", Subtype: "success"}),
	}
	trimmed := history[2:]
	tests := []struct {
		name         string
		history      []protocol.ServerMessage
		conversation string
		lastSeq      uint64
		wantSeqs     []uint64
		wantReset    bool
		resetOldest  uint64
	}{
		{name: "first conversation", history: history, conversation: "conv-a", wantSeqs: []uint64{1, 2, 3}},
		{name: "second conversation", history: history, conversation: "conv-b", wantSeqs: []uint64{4, 5, 6}},
		{name: "resume first", history: history, conversation: "conv-a", lastSeq: 2, wantSeqs: []uint64{3}},
		{name: "fresh conversation", history: history, conversation: "conv-c"},
		{name: "trimmed resume", history: trimmed, conversation: "conv-a", lastSeq: 1, wantSeqs: []uint64{3}, wantReset: true, resetOldest: 3},
		{name: "trimmed fresh", history: trimmed, conversation: "conv-c"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			hub := newHub("test", nil, test.history, 6)
			client := &client{out: make(chan protocol.ServerMessage, 16), conversationID: test.conversation}
			if !hub.attach(client, test.lastSeq, protocol.OperationSnapshot{Kind: protocol.OperationIdle}) {
				t.Fatal("attach failed")
			}
			var messages []protocol.ServerMessage
			for {
				message := <-client.out
				messages = append(messages, message)
				if message.Type == "state" {
					break
				}
			}
			if messages[0].Type != "hello" {
				t.Fatalf("first message = %+v, want hello", messages[0])
			}
			var gotSeqs []uint64
			var reset *protocol.ServerMessage
			for index := 1; index < len(messages); index++ {
				message := messages[index]
				switch message.Type {
				case "reset":
					copy := message
					reset = &copy
				case "event":
					gotSeqs = append(gotSeqs, message.Seq)
					if message.Event == nil || message.Event.ConversationID != test.conversation {
						t.Fatalf("event %d leaked conversation %+v", message.Seq, message.Event)
					}
				}
			}
			if !slices.Equal(gotSeqs, test.wantSeqs) {
				t.Fatalf("replayed seqs = %v, want %v", gotSeqs, test.wantSeqs)
			}
			if test.wantReset {
				if reset == nil || reset.Reason != "history_expired" || reset.OldestSeq == nil || *reset.OldestSeq != test.resetOldest {
					t.Fatalf("reset = %+v, want history_expired from %d", reset, test.resetOldest)
				}
			} else if reset != nil {
				t.Fatalf("unexpected reset: %+v", *reset)
			}
		})
	}
}

func TestHistoryRestartRecoveryPreservesConversation(t *testing.T) {
	root := shortTempDir(t)
	messages := []protocol.ServerMessage{
		protocol.EventMessage(1, protocol.Event{Type: "turn.accepted", ConversationID: "conv-a", TurnID: "turn-1", RequestID: "req-1", Workspace: "/tmp/page", Mode: "page"}),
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

	owner := dial(t, socket)
	defer owner.Close()
	hello := sendHelloWithConversation(t, owner, 0, "conv-a")
	if hello.LatestSeq == nil || *hello.LatestSeq != 2 {
		t.Fatalf("recovered latest_seq = %v, want 2", hello.LatestSeq)
	}
	accepted := readServer(t, owner)
	failed := readServer(t, owner)
	if accepted.Type != "event" || accepted.Event == nil || accepted.Event.Type != "turn.accepted" || accepted.Event.ConversationID != "conv-a" {
		t.Fatalf("recovered accepted event = %+v", accepted)
	}
	if failed.Type != "event" || failed.Event == nil || failed.Event.Type != "turn.failed" || failed.Event.ConversationID != "conv-a" {
		t.Fatalf("recovered failed event = %+v", failed)
	}
	expectIdleState(t, owner, ptr(uint64(2)))

	other := dial(t, socket)
	defer other.Close()
	sendHelloWithConversation(t, other, 0, "conv-b")
	expectIdleState(t, other, ptr(uint64(2)))
}

func TestHistoryRestartRecoveryReplaysTerminalBeforeIdleState(t *testing.T) {
	root := shortTempDir(t)
	messages := []protocol.ServerMessage{
		protocol.EventMessage(1, protocol.Event{Type: "turn.accepted", TurnID: "turn-1", RequestID: "req-1", Workspace: "/tmp/page", Mode: "page"}),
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
	hello := sendHello(t, conn, 0)
	if hello.LatestSeq == nil || *hello.LatestSeq != 2 {
		t.Fatalf("recovered latest_seq = %v, want 2", hello.LatestSeq)
	}
	first := readServer(t, conn)
	second := readServer(t, conn)
	if first.Type != "event" || first.Event == nil || first.Event.Type != "turn.accepted" {
		t.Fatalf("recovery replay event 1 = %+v", first)
	}
	if second.Type != "event" || second.Event == nil || second.Event.Type != "turn.failed" || !strings.Contains(second.Event.Error, "restarted") {
		t.Fatalf("recovery replay event 2 = %+v", second)
	}
	state := readState(t, conn)
	if state.AsOfSeq == nil || *state.AsOfSeq != 2 || state.Operation == nil || state.Operation.Kind != protocol.OperationIdle {
		t.Fatalf("recovery state = %+v", state)
	}
}

func TestHistoryRejectsUnsafeFiles(t *testing.T) {
	tests := []struct {
		name    string
		prepare func(t *testing.T, path string)
		want    string
	}{
		{
			name: "wide permissions",
			prepare: func(t *testing.T, path string) {
				if _, err := writeHistory(path, []protocol.ServerMessage{
					protocol.EventMessage(1, protocol.Event{Type: "turn.accepted", TurnID: "turn-1"}),
				}); err != nil {
					t.Fatal(err)
				}
				if err := os.Chmod(path, 0o644); err != nil {
					t.Fatal(err)
				}
			},
			want: "expected 0600",
		},
		{
			name: "not a regular file",
			prepare: func(t *testing.T, path string) {
				if err := os.Mkdir(path, 0o700); err != nil {
					t.Fatal(err)
				}
			},
			want: "is not a regular file",
		},
		{
			name: "oversized",
			prepare: func(t *testing.T, path string) {
				file, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY, 0o600)
				if err != nil {
					t.Fatal(err)
				}
				if err := file.Truncate(maxHistoryFileBytes + 1); err != nil {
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
			},
			want: "exceeds",
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			root := t.TempDir()
			test.prepare(t, config.HistoryPath(root))
			if _, _, _, err := openHistoryStore(root); err == nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("openHistoryStore error = %v, want %q", err, test.want)
			}
		})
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
	if _, _, _, err := openHistoryStore(root); err == nil || !strings.Contains(err.Error(), "symlink") {
		t.Fatalf("openHistoryStore error = %v, want symlink rejection", err)
	}
}
