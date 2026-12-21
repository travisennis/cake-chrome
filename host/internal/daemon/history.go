//go:build unix

package daemon

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"

	"github.com/travisennis/cake-chrome/host/internal/config"
	"github.com/travisennis/cake-chrome/host/internal/protocol"
)

const (
	historyCompactEventCount = maxHistory * 2
	historyCompactByteCount  = maxHistoryBytes * 2
	maxHistoryFileBytes      = maxHistoryBytes * 4
)

// historyStore appends sequenced events to an owner-only JSONL file. The hub
// rewrites the file when it has accumulated more events than the retained
// window, so the on-disk history stays bounded without rewriting for every
// event.
type historyStore struct {
	path   string
	file   *os.File
	events int
	bytes  int64
}

func openHistoryStore(root string) (*historyStore, []protocol.ServerMessage, uint64, error) {
	path := config.HistoryPath(root)
	loaded, latest, err := readHistory(path)
	if err != nil {
		return nil, nil, 0, err
	}
	retained := trimHistory(loaded)
	written, err := writeHistory(path, retained)
	if err != nil {
		return nil, nil, 0, err
	}
	file, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return nil, nil, 0, err
	}
	if err := file.Chmod(0o600); err != nil {
		_ = file.Close()
		return nil, nil, 0, err
	}
	return &historyStore{
		path:   path,
		file:   file,
		events: len(retained),
		bytes:  written,
	}, retained, latest, nil
}

func readHistory(path string) ([]protocol.ServerMessage, uint64, error) {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, 0, nil
	}
	if err != nil {
		return nil, 0, err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return nil, 0, fmt.Errorf("event history %s is a symlink", path)
	}
	if !info.Mode().IsRegular() {
		return nil, 0, fmt.Errorf("event history %s is not a regular file", path)
	}
	if info.Size() > maxHistoryFileBytes {
		return nil, 0, fmt.Errorf("event history %s exceeds %d bytes", path, maxHistoryFileBytes)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, 0, err
	}

	complete := len(raw)
	if complete > 0 && raw[complete-1] != '\n' {
		if index := bytes.LastIndexByte(raw, '\n'); index >= 0 {
			complete = index + 1
		} else {
			complete = 0
		}
		log.Printf("history: ignored a trailing partial record in %s", path)
	}

	var history []protocol.ServerMessage
	var latest uint64
	for index, line := range bytes.Split(raw[:complete], []byte{'\n'}) {
		line = bytes.TrimSpace(line)
		if len(line) == 0 {
			continue
		}
		var message protocol.ServerMessage
		if err := json.Unmarshal(line, &message); err != nil {
			log.Printf("history: ignored corrupt suffix at line %d: %v", index+1, err)
			break
		}
		if message.V != protocol.Version || message.Type != "event" || message.Event == nil || message.Seq == 0 {
			log.Printf("history: ignored corrupt suffix at line %d", index+1)
			break
		}
		if latest > 0 && message.Seq != latest+1 {
			log.Printf("history: ignored non-contiguous sequence %d after %d", message.Seq, latest)
			break
		}
		event := normalizeHistoryEvent(*message.Event)
		message.Event = &event
		history = append(history, message)
		latest = message.Seq
	}
	return history, latest, nil
}

func trimHistory(history []protocol.ServerMessage) []protocol.ServerMessage {
	sizes := make([]int, len(history))
	total := 0
	for index, message := range history {
		sizes[index] = messageSize(message)
		total += sizes[index]
	}
	start := 0
	for len(history)-start > maxHistory || total > maxHistoryBytes {
		total -= sizes[start]
		start++
	}
	return append([]protocol.ServerMessage(nil), history[start:]...)
}

func writeHistory(path string, history []protocol.ServerMessage) (int64, error) {
	tmp, err := os.CreateTemp(filepath.Dir(path), ".history-*.tmp")
	if err != nil {
		return 0, err
	}
	tmpPath := tmp.Name()
	defer func() { _ = os.Remove(tmpPath) }()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return 0, err
	}
	writer := bufio.NewWriter(tmp)
	var written int64
	for _, message := range history {
		raw, err := json.Marshal(message)
		if err != nil {
			_ = tmp.Close()
			return 0, err
		}
		raw = append(raw, '\n')
		count, err := writer.Write(raw)
		written += int64(count)
		if err != nil {
			_ = tmp.Close()
			return 0, err
		}
	}
	if err := writer.Flush(); err != nil {
		_ = tmp.Close()
		return 0, err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return 0, err
	}
	if err := tmp.Close(); err != nil {
		return 0, err
	}
	if err := os.Rename(tmpPath, path); err != nil {
		return 0, err
	}
	return written, nil
}

func (s *historyStore) append(message protocol.ServerMessage) error {
	if s == nil || s.file == nil {
		return errors.New("event history is closed")
	}
	raw, err := json.Marshal(message)
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	count, err := s.file.Write(raw)
	if err != nil {
		return fmt.Errorf("write %s: %w", s.path, err)
	}
	if count != len(raw) {
		return fmt.Errorf("write %s: %w", s.path, io.ErrShortWrite)
	}
	s.events++
	s.bytes += int64(count)
	return nil
}

func (s *historyStore) compactIfNeeded(history []protocol.ServerMessage) error {
	if s == nil || (s.events <= historyCompactEventCount && s.bytes <= historyCompactByteCount) {
		return nil
	}
	return s.rewrite(history)
}

func (s *historyStore) rewrite(history []protocol.ServerMessage) error {
	written, err := writeHistory(s.path, history)
	if err != nil {
		return err
	}
	file, err := os.OpenFile(s.path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		_ = s.close()
		return err
	}
	if err := file.Chmod(0o600); err != nil {
		_ = file.Close()
		_ = s.close()
		return err
	}
	if s.file != nil {
		_ = s.file.Close()
	}
	s.file = file
	s.events = len(history)
	s.bytes = written
	return nil
}

func (s *historyStore) close() error {
	if s == nil || s.file == nil {
		return nil
	}
	syncErr := s.file.Sync()
	closeErr := s.file.Close()
	s.file = nil
	return errors.Join(syncErr, closeErr)
}

// interruptedOperation returns the operation at the tail of the persisted
// history that has no terminal event. The operation may have started before the
// retained range. A new daemon appends a terminal event for it so a replayed
// panel does not remain busy after the old process is gone.
func interruptedOperation(history []protocol.ServerMessage) *protocol.Event {
	if len(history) == 0 {
		return nil
	}
	last := history[len(history)-1].Event
	if last == nil || terminalEvent(last.Type) {
		return nil
	}
	for index := len(history) - 1; index >= 0; index-- {
		event := history[index].Event
		if event == nil {
			continue
		}
		switch event.Type {
		case "turn.accepted":
			if isSessionEvent(last.Type) {
				return interruptedTail(last)
			}
			if event.TurnID != "" {
				return &protocol.Event{
					Type:           "turn.failed",
					ConversationID: event.ConversationID,
					TurnID:         event.TurnID,
					Error:          eventErrorHostRestartedTurn,
				}
			}
		case "session.replay.started":
			if !isSessionEvent(last.Type) {
				return interruptedTail(last)
			}
			if event.SessionID != "" {
				return &protocol.Event{
					Type:           "session.replay.failed",
					ConversationID: event.ConversationID,
					SessionID:      event.SessionID,
					Error:          eventErrorHostRestartedReplay,
				}
			}
		case "turn.completed", "turn.failed", "session.replay.completed", "session.replay.failed":
			return interruptedTail(last)
		}
	}
	return interruptedTail(last)
}

func interruptedTail(last *protocol.Event) *protocol.Event {
	if isSessionEvent(last.Type) && last.SessionID != "" {
		return &protocol.Event{
			Type:           "session.replay.failed",
			ConversationID: last.ConversationID,
			SessionID:      last.SessionID,
			Error:          eventErrorHostRestartedReplay,
		}
	}
	if last.TurnID != "" {
		return &protocol.Event{
			Type:           "turn.failed",
			ConversationID: last.ConversationID,
			TurnID:         last.TurnID,
			Error:          eventErrorHostRestartedTurn,
		}
	}
	return nil
}

func terminalEvent(eventType string) bool {
	switch eventType {
	case "turn.completed", "turn.failed", "session.replay.completed", "session.replay.failed":
		return true
	default:
		return false
	}
}

func isSessionEvent(eventType string) bool {
	switch eventType {
	case "session.replay.started", "session.message", "session.tool_call", "session.tool_output", "session.replay.completed", "session.replay.failed":
		return true
	default:
		return false
	}
}
