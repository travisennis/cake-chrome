package cake

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"unicode/utf8"

	"github.com/travisennis/cake-chrome/host/internal/approval"
	"github.com/travisennis/cake-chrome/host/internal/protocol"
)

const maxSessionListBytes = 16 << 20

type sessionListDocument struct {
	Status string `json:"status"`
	Checks []struct {
		Status  string `json:"status"`
		Message string `json:"message"`
	} `json:"checks"`
	Data struct {
		Sessions []struct {
			SessionID   string `json:"session_id"`
			Timestamp   string `json:"timestamp"`
			FirstPrompt string `json:"first_prompt"`
		} `json:"sessions"`
	} `json:"data"`
}

type limitedBuffer struct {
	bytes.Buffer
	limit    int
	overflow bool
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	if b.overflow {
		return len(p), nil
	}
	remaining := b.limit - b.Len()
	if remaining <= 0 {
		b.overflow = true
		return len(p), nil
	}
	if len(p) > remaining {
		_, _ = b.Buffer.Write(p[:remaining])
		b.overflow = true
		return len(p), nil
	}
	return b.Buffer.Write(p)
}

// ListSessions reads Cake's session list for opts.Workspace. The list is
// filtered to the workspace by Cake itself; this function bounds and normalizes
// the entries before they cross the native boundary.
func ListSessions(ctx context.Context, opts Options) ([]protocol.Session, error) {
	cmd := exec.CommandContext(ctx, opts.Binary, "sessions", "list", "--json")
	cmd.Dir = opts.Workspace
	cmd.Env = approval.WithoutTurn(environment(opts.Environment))
	stdout := &limitedBuffer{limit: maxSessionListBytes}
	stderr := &tailBuffer{limit: stderrLimit}
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	if err := cmd.Run(); err != nil {
		detail := stderr.String()
		if detail == "" {
			detail = err.Error()
		} else {
			detail = err.Error() + ": " + detail
		}
		return nil, fmt.Errorf("cake sessions list: %s", detail)
	}
	if stdout.overflow {
		return nil, fmt.Errorf("cake sessions list output exceeds %d bytes", maxSessionListBytes)
	}

	var document sessionListDocument
	if err := json.Unmarshal(stdout.Bytes(), &document); err != nil {
		return nil, fmt.Errorf("parse cake sessions list: %w", err)
	}
	if document.Status == "error" {
		return nil, fmt.Errorf("cake sessions list: %s", sessionCheckMessage(document, "sessions list failed"))
	}

	sessions := make([]protocol.Session, 0, len(document.Data.Sessions))
	for _, item := range document.Data.Sessions {
		sessionID := strings.TrimSpace(item.SessionID)
		if sessionID == "" || len(sessionID) > protocol.MaxSessionID {
			continue
		}
		timestamp := strings.TrimSpace(item.Timestamp)
		if len(timestamp) > protocol.MaxSessionTime {
			timestamp = timestamp[:protocol.MaxSessionTime]
		}
		firstPrompt := strings.Join(strings.Fields(item.FirstPrompt), " ")
		firstPrompt = truncateRunes(firstPrompt, protocol.MaxSessionPrompt)
		sessions = append(sessions, protocol.Session{
			SessionID:   sessionID,
			Timestamp:   timestamp,
			FirstPrompt: firstPrompt,
		})
		if len(sessions) == protocol.MaxSessions {
			break
		}
	}
	return sessions, nil
}

func sessionCheckMessage(document sessionListDocument, fallback string) string {
	for _, check := range document.Checks {
		if check.Status == "error" && check.Message != "" {
			return check.Message
		}
	}
	for _, check := range document.Checks {
		if check.Message != "" {
			return check.Message
		}
	}
	return fallback
}

// Replay runs Cake's read-only transcript replay and translates stored
// conversation records into session events. It never appends to the session or
// calls a model.
func Replay(ctx context.Context, opts Options, sessionID string, emit func(protocol.Event)) Result {
	cmd := exec.CommandContext(ctx, opts.Binary, "--output-format", "stream-json", "replay", sessionID)
	cmd.Dir = opts.Workspace
	cmd.Env = approval.WithoutTurn(environment(opts.Environment))
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return Result{Err: err}
	}
	stderr := &tailBuffer{limit: stderrLimit}
	cmd.Stderr = stderr
	if err := cmd.Start(); err != nil {
		return Result{Err: fmt.Errorf("start cake replay: %w", err), Stderr: stderr.String()}
	}
	replayError, scanErr := scanReplay(stdout, sessionID, emit)
	waitErr := cmd.Wait()
	result := Result{Stderr: stderr.String()}
	switch {
	case scanErr != nil:
		result.Err = scanErr
	case replayError != "":
		result.Err = errors.New(replayError)
	case waitErr != nil:
		result.Err = waitErr
	default:
		result.Completed = true
	}
	return result
}

func scanReplay(reader io.Reader, sessionID string, emit func(protocol.Event)) (string, error) {
	scanner := bufio.NewScanner(reader)
	scanner.Buffer(make([]byte, 64<<10), scannerLimit)
	var replayError string
	for scanner.Scan() {
		line := bytes.TrimSpace(scanner.Bytes())
		if len(line) == 0 {
			continue
		}
		var record cakeRecord
		if err := json.Unmarshal(line, &record); err != nil {
			return replayError, fmt.Errorf("parse cake replay stream: %w", err)
		}
		if record.Type == "replay_error" {
			if record.Error != "" {
				replayError = record.Error
			} else {
				replayError = "cake replay failed"
			}
			continue
		}
		if event, ok := replayEvent(sessionID, record); ok {
			emit(event)
		}
	}
	if err := scanner.Err(); err != nil {
		return replayError, fmt.Errorf("read cake replay stream: %w", err)
	}
	return replayError, nil
}

func replayEvent(sessionID string, record cakeRecord) (protocol.Event, bool) {
	switch record.Type {
	case "message":
		if (record.Role != "user" && record.Role != "assistant") || record.Content == "" {
			return protocol.Event{}, false
		}
		return protocol.Event{
			Type:      "session.message",
			SessionID: sessionID,
			Role:      record.Role,
			Text:      truncate(string(record.Content), protocol.MaxSessionText),
		}, true
	case "function_call":
		callID := record.CallID
		if callID == "" && record.ID != nil {
			callID = *record.ID
		}
		if callID == "" || record.Name == "" {
			return protocol.Event{}, false
		}
		return protocol.Event{
			Type:      "session.tool_call",
			SessionID: sessionID,
			CallID:    callID,
			Name:      record.Name,
			Arguments: truncate(record.Arguments, protocol.MaxSessionText),
		}, true
	case "function_call_output":
		if record.CallID == "" {
			return protocol.Event{}, false
		}
		return protocol.Event{
			Type:      "session.tool_output",
			SessionID: sessionID,
			CallID:    record.CallID,
			Output:    truncate(record.Output, protocol.MaxToolOutput),
		}, true
	default:
		return protocol.Event{}, false
	}
}

func environment(value []string) []string {
	if value == nil {
		return os.Environ()
	}
	return value
}

func truncateRunes(value string, limit int) string {
	if limit <= 0 {
		return ""
	}
	if utf8.RuneCountInString(value) <= limit {
		return value
	}
	runes := []rune(value)
	return string(runes[:limit-1]) + "…"
}
