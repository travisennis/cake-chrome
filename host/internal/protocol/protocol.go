// Package protocol defines the versioned messages shared by the Cake Chrome
// native host and the MV3 extension.
package protocol

import (
	"errors"
	"fmt"
)

const (
	Version          = 1
	NativeHost       = "com.travisennis.cake_chrome"
	ExtensionID      = "cake-chrome"
	MaxPageText      = 120_000
	MaxSelection     = 20_000
	MaxPrompt        = 120_000
	MaxURL           = 4_096
	MaxTitle         = 1_024
	MaxToolOutput    = 64_000
	MaxWorkspacePath = 4_096
	MaxWorkspaceName = 120
)

const (
	MaxExtensionMessage = 64 << 20
	MaxHostMessage      = 1 << 20
	MaxSocketLine       = 64 << 20
	ChunkRawBytes       = 512 << 10
)

type Page struct {
	URL       string `json:"url"`
	Title     string `json:"title"`
	Text      string `json:"text"`
	Selection string `json:"selection,omitempty"`
}

type Workspace struct {
	Path string `json:"path"`
	Name string `json:"name,omitempty"`
}

type ClientMessage struct {
	V         int     `json:"v"`
	Type      string  `json:"type"`
	LastSeq   *uint64 `json:"last_seq,omitempty"`
	RequestID string  `json:"request_id,omitempty"`
	Prompt    string  `json:"prompt,omitempty"`
	Page      *Page   `json:"page,omitempty"`
	Workspace string  `json:"workspace,omitempty"`
	TurnID    string  `json:"turn_id,omitempty"`
}

type ServerMessage struct {
	V               int          `json:"v"`
	Type            string       `json:"type"`
	ProtocolVersion int          `json:"protocol_version,omitempty"`
	DaemonVersion   string       `json:"daemon_version,omitempty"`
	LatestSeq       *uint64      `json:"latest_seq,omitempty"`
	Seq             uint64       `json:"seq,omitempty"`
	Event           *Event       `json:"event,omitempty"`
	RequestID       string       `json:"request_id,omitempty"`
	Code            string       `json:"code,omitempty"`
	Message         string       `json:"message,omitempty"`
	OldestSeq       *uint64      `json:"oldest_seq,omitempty"`
	Reason          string       `json:"reason,omitempty"`
	Workspaces      *[]Workspace `json:"workspaces,omitempty"`
}

type Event struct {
	Type                   string   `json:"type"`
	TurnID                 string   `json:"turn_id,omitempty"`
	RequestID              string   `json:"request_id,omitempty"`
	Workspace              string   `json:"workspace,omitempty"`
	Mode                   string   `json:"mode,omitempty"`
	SessionID              string   `json:"session_id,omitempty"`
	Model                  string   `json:"model,omitempty"`
	ModelConfig            string   `json:"model_config,omitempty"`
	ItemID                 *string  `json:"item_id,omitempty"`
	Text                   string   `json:"text,omitempty"`
	CallID                 string   `json:"call_id,omitempty"`
	Name                   string   `json:"name,omitempty"`
	Arguments              string   `json:"arguments,omitempty"`
	Output                 string   `json:"output,omitempty"`
	InputTokens            *uint64  `json:"input_tokens,omitempty"`
	OutputTokens           *uint64  `json:"output_tokens,omitempty"`
	TotalTokens            *uint64  `json:"total_tokens,omitempty"`
	ContextWindow          *uint64  `json:"context_window,omitempty"`
	RemainingContextTokens *uint64  `json:"remaining_context_tokens,omitempty"`
	Subtype                string   `json:"subtype,omitempty"`
	IsError                bool     `json:"is_error,omitempty"`
	Result                 string   `json:"result,omitempty"`
	Error                  string   `json:"error,omitempty"`
	ResumeCommand          string   `json:"resume_command,omitempty"`
	DurationMS             uint64   `json:"duration_ms,omitempty"`
	TurnCount              uint32   `json:"turn_count,omitempty"`
	ToolCallCount          uint32   `json:"tool_call_count,omitempty"`
	PermissionDenials      []string `json:"permission_denials,omitempty"`
}

type Chunk struct {
	V       int    `json:"v"`
	Type    string `json:"type"`
	ChunkID string `json:"chunk_id"`
	Index   int    `json:"index"`
	Count   int    `json:"count"`
	Data    string `json:"data"`
}

func Hello(daemonVersion string) ServerMessage {
	return ServerMessage{
		V:               Version,
		Type:            "hello",
		ProtocolVersion: Version,
		DaemonVersion:   daemonVersion,
	}
}

func EventMessage(seq uint64, event Event) ServerMessage {
	return ServerMessage{V: Version, Type: "event", Seq: seq, Event: &event}
}

func ErrorMessage(requestID, code, message string) ServerMessage {
	return ServerMessage{
		V:         Version,
		Type:      "error",
		RequestID: requestID,
		Code:      code,
		Message:   message,
	}
}

func ResetMessage(oldest, latest uint64, reason string) ServerMessage {
	return ServerMessage{
		V:         Version,
		Type:      "reset",
		OldestSeq: &oldest,
		LatestSeq: &latest,
		Reason:    reason,
	}
}

func Pong(requestID string) ServerMessage {
	return ServerMessage{V: Version, Type: "pong", RequestID: requestID}
}

func WorkspacesMessage(requestID string, workspaces []Workspace) ServerMessage {
	list := append([]Workspace{}, workspaces...)
	return ServerMessage{V: Version, Type: "workspaces", RequestID: requestID, Workspaces: &list}
}

func (m ClientMessage) Validate() error {
	if m.V != Version {
		return fmt.Errorf("unsupported protocol version %d", m.V)
	}
	switch m.Type {
	case "hello":
		return nil
	case "ping":
		return nil
	case "workspaces":
		return nil
	case "prompt":
		if m.RequestID == "" {
			return errors.New("prompt requires request_id")
		}
		if m.Prompt == "" {
			return errors.New("prompt is empty")
		}
		if len(m.Prompt) > MaxPrompt {
			return fmt.Errorf("prompt exceeds %d characters", MaxPrompt)
		}
		if len(m.Workspace) > MaxWorkspacePath {
			return fmt.Errorf("workspace exceeds %d characters", MaxWorkspacePath)
		}
		if m.Page != nil {
			return m.Page.Validate()
		}
		return nil
	case "stop":
		if m.RequestID == "" && m.TurnID == "" {
			return errors.New("stop requires request_id or turn_id")
		}
		return nil
	default:
		return fmt.Errorf("unknown client message type %q", m.Type)
	}
}

func (p Page) Validate() error {
	if len(p.URL) > MaxURL {
		return fmt.Errorf("page url exceeds %d characters", MaxURL)
	}
	if len(p.Title) > MaxTitle {
		return fmt.Errorf("page title exceeds %d characters", MaxTitle)
	}
	if len(p.Text) > MaxPageText {
		return fmt.Errorf("page text exceeds %d characters", MaxPageText)
	}
	if len(p.Selection) > MaxSelection {
		return fmt.Errorf("page selection exceeds %d characters", MaxSelection)
	}
	return nil
}

func (e Event) Validate() error {
	if e.Type == "" {
		return errors.New("event type is empty")
	}
	switch e.Type {
	case "turn.accepted":
		if e.TurnID == "" || e.RequestID == "" || e.Workspace == "" {
			return errors.New("turn.accepted requires turn_id, request_id, and workspace")
		}
		if e.Mode != "" && e.Mode != "page" && e.Mode != "project" {
			return fmt.Errorf("turn.accepted has invalid mode %q", e.Mode)
		}
	case "turn.started":
		if e.TurnID == "" || e.SessionID == "" {
			return errors.New("turn.started requires turn_id and session_id")
		}
	case "assistant.delta":
		if e.TurnID == "" || e.Text == "" {
			return errors.New("assistant.delta requires turn_id and text")
		}
	case "assistant.message":
		if e.TurnID == "" {
			return errors.New("assistant.message requires turn_id")
		}
	case "assistant.aborted":
		if e.TurnID == "" {
			return errors.New("assistant.aborted requires turn_id")
		}
	case "tool.call":
		if e.TurnID == "" || e.CallID == "" || e.Name == "" {
			return errors.New("tool.call requires turn_id, call_id, and name")
		}
	case "tool.output":
		if e.TurnID == "" || e.CallID == "" {
			return errors.New("tool.output requires turn_id and call_id")
		}
	case "usage":
		if e.TurnID == "" || e.TotalTokens == nil {
			return errors.New("usage requires turn_id and total_tokens")
		}
	case "turn.completed":
		if e.TurnID == "" || e.Subtype == "" {
			return errors.New("turn.completed requires turn_id and subtype")
		}
	case "turn.failed":
		if e.TurnID == "" || e.Error == "" {
			return errors.New("turn.failed requires turn_id and error")
		}
	default:
		return fmt.Errorf("unknown event type %q", e.Type)
	}
	return nil
}
