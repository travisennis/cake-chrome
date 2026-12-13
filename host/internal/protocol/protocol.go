// Package protocol defines the versioned messages shared by the Cake Chrome
// native host and the MV3 extension.
package protocol

import (
	"errors"
	"fmt"
)

const (
	Version            = 1
	NativeHost         = "com.travisennis.cake_chrome"
	ExtensionID        = "cake-chrome"
	MaxPageText        = 120_000
	MaxPageTextPerPage = 60_000
	MaxPageTextTotal   = 150_000
	MaxSelection       = 20_000
	MaxSelectionTotal  = 40_000
	MaxPages           = 10
	MaxPrompt          = 120_000
	MaxURL             = 4_096
	MaxTitle           = 1_024
	MaxToolOutput      = 64_000
	MaxWorkspacePath   = 4_096
	MaxWorkspaceName   = 120
	MaxApprovalID      = 128
	MaxApprovalTool    = 128
	MaxApprovalCall    = 128
	MaxApprovalInput   = 32_000
	MaxApprovalReason  = 4_000
	MaxSessionID       = 128
	MaxSessionTime     = 64
	MaxSessionPrompt   = 500
	MaxSessions        = 100
	MaxSessionText     = 64_000
	MaxDiagnosticID    = 64
	MaxDiagnosticText  = 2_000
	ApprovalAllow      = "allow"
	ApprovalDeny       = "deny"
	ApprovalTimeout    = "timeout"
	CapabilityPages    = "pages"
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

type Session struct {
	SessionID   string `json:"session_id"`
	Timestamp   string `json:"timestamp"`
	FirstPrompt string `json:"first_prompt"`
}

type DiagnosticCheck struct {
	ID      string `json:"id"`
	Status  string `json:"status"`
	Summary string `json:"summary"`
	Detail  string `json:"detail,omitempty"`
	Action  string `json:"action,omitempty"`
}

type DiagnosticsReport struct {
	Mode      string            `json:"mode"`
	Workspace string            `json:"workspace"`
	Checks    []DiagnosticCheck `json:"checks"`
}

type ClientMessage struct {
	V          int     `json:"v"`
	Type       string  `json:"type"`
	LastSeq    *uint64 `json:"last_seq,omitempty"`
	RequestID  string  `json:"request_id,omitempty"`
	Prompt     string  `json:"prompt,omitempty"`
	Page       *Page   `json:"page,omitempty"`
	Pages      []Page  `json:"pages,omitempty"`
	Workspace  string  `json:"workspace,omitempty"`
	SessionID  string  `json:"session_id,omitempty"`
	TurnID     string  `json:"turn_id,omitempty"`
	Token      string  `json:"token,omitempty"`
	ApprovalID string  `json:"approval_id,omitempty"`
	Decision   string  `json:"decision,omitempty"`
	CallID     string  `json:"call_id,omitempty"`
	ToolName   string  `json:"tool_name,omitempty"`
	ToolInput  string  `json:"tool_input,omitempty"`
}

type ServerMessage struct {
	V               int                `json:"v"`
	Type            string             `json:"type"`
	ProtocolVersion int                `json:"protocol_version,omitempty"`
	Capabilities    []string           `json:"capabilities,omitempty"`
	DaemonVersion   string             `json:"daemon_version,omitempty"`
	LatestSeq       *uint64            `json:"latest_seq,omitempty"`
	Seq             uint64             `json:"seq,omitempty"`
	Event           *Event             `json:"event,omitempty"`
	Events          *[]Event           `json:"events,omitempty"`
	RequestID       string             `json:"request_id,omitempty"`
	Code            string             `json:"code,omitempty"`
	Message         string             `json:"message,omitempty"`
	OldestSeq       *uint64            `json:"oldest_seq,omitempty"`
	Reason          string             `json:"reason,omitempty"`
	Workspaces      *[]Workspace       `json:"workspaces,omitempty"`
	Sessions        *[]Session         `json:"sessions,omitempty"`
	Diagnostics     *DiagnosticsReport `json:"diagnostics,omitempty"`
	Workspace       string             `json:"workspace,omitempty"`
	Mode            string             `json:"mode,omitempty"`
	ApprovalID      string             `json:"approval_id,omitempty"`
	Decision        string             `json:"decision,omitempty"`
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
	Role                   string   `json:"role,omitempty"`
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
	ApprovalID             string   `json:"approval_id,omitempty"`
	ToolName               string   `json:"tool_name,omitempty"`
	ToolInput              string   `json:"tool_input,omitempty"`
	ExpiresAt              string   `json:"expires_at,omitempty"`
	TimeoutMS              uint64   `json:"timeout_ms,omitempty"`
	Decision               string   `json:"decision,omitempty"`
	Reason                 string   `json:"reason,omitempty"`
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
		Capabilities:    []string{CapabilityPages},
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

func SessionsMessage(requestID, workspace, mode string, sessions []Session) ServerMessage {
	list := append([]Session{}, sessions...)
	return ServerMessage{
		V:         Version,
		Type:      "sessions",
		RequestID: requestID,
		Workspace: workspace,
		Mode:      mode,
		Sessions:  &list,
	}
}

func DiagnosticsMessage(requestID string, report DiagnosticsReport) ServerMessage {
	if report.Checks == nil {
		report.Checks = []DiagnosticCheck{}
	} else {
		report.Checks = append([]DiagnosticCheck{}, report.Checks...)
	}
	return ServerMessage{V: Version, Type: "diagnostics", RequestID: requestID, Diagnostics: &report}
}

func ApprovalResponseMessage(approvalID, decision, reason string) ServerMessage {
	return ServerMessage{
		V:          Version,
		Type:       "approval.response",
		ApprovalID: approvalID,
		Decision:   decision,
		Reason:     reason,
	}
}

func ApprovalPendingMessage(events []Event) ServerMessage {
	list := append([]Event{}, events...)
	return ServerMessage{V: Version, Type: "approval.pending", Events: &list}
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
	case "sessions":
		if m.RequestID == "" {
			return errors.New("sessions requires request_id")
		}
		if len(m.Workspace) > MaxWorkspacePath {
			return fmt.Errorf("workspace exceeds %d characters", MaxWorkspacePath)
		}
		return nil
	case "diagnostics":
		if m.RequestID == "" {
			return errors.New("diagnostics requires request_id")
		}
		if len(m.Workspace) > MaxWorkspacePath {
			return fmt.Errorf("workspace exceeds %d characters", MaxWorkspacePath)
		}
		return nil
	case "replay":
		if m.RequestID == "" {
			return errors.New("replay requires request_id")
		}
		if m.SessionID == "" {
			return errors.New("replay requires session_id")
		}
		if len(m.SessionID) > MaxSessionID {
			return fmt.Errorf("session_id exceeds %d characters", MaxSessionID)
		}
		if len(m.Workspace) > MaxWorkspacePath {
			return fmt.Errorf("workspace exceeds %d characters", MaxWorkspacePath)
		}
		return nil
	case "approval":
		if m.ApprovalID == "" {
			return errors.New("approval requires approval_id")
		}
		if len(m.ApprovalID) > MaxApprovalID {
			return fmt.Errorf("approval_id exceeds %d characters", MaxApprovalID)
		}
		if m.Decision != ApprovalAllow && m.Decision != ApprovalDeny {
			return fmt.Errorf("approval decision must be %q or %q", ApprovalAllow, ApprovalDeny)
		}
		return nil
	case "approval.request":
		if m.Token == "" {
			return errors.New("approval.request requires token")
		}
		if m.ToolName == "" {
			return errors.New("approval.request requires tool_name")
		}
		if len(m.ToolName) > MaxApprovalTool {
			return fmt.Errorf("approval tool name exceeds %d characters", MaxApprovalTool)
		}
		if len(m.CallID) > MaxApprovalCall {
			return fmt.Errorf("approval call_id exceeds %d characters", MaxApprovalCall)
		}
		if len(m.ToolInput) > MaxApprovalInput {
			return fmt.Errorf("approval tool_input exceeds %d characters", MaxApprovalInput)
		}
		return nil
	case "prompt":
		if m.RequestID == "" {
			return errors.New("prompt requires request_id")
		}
		if m.Prompt == "" {
			return errors.New("prompt is empty")
		}
		if len(m.Prompt) > MaxPrompt {
			return fmt.Errorf("prompt exceeds %d bytes", MaxPrompt)
		}
		if len(m.Workspace) > MaxWorkspacePath {
			return fmt.Errorf("workspace exceeds %d bytes", MaxWorkspacePath)
		}
		if len(m.SessionID) > MaxSessionID {
			return fmt.Errorf("session_id exceeds %d characters", MaxSessionID)
		}
		if m.Page != nil && m.Pages != nil {
			return errors.New("prompt accepts page or pages, not both")
		}
		if m.Pages != nil {
			return validatePages(m.Pages)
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
	return p.validate(MaxPageText)
}

func (p Page) validate(maxText int) error {
	if len(p.URL) > MaxURL {
		return fmt.Errorf("page url exceeds %d bytes", MaxURL)
	}
	if len(p.Title) > MaxTitle {
		return fmt.Errorf("page title exceeds %d bytes", MaxTitle)
	}
	if len(p.Text) > maxText {
		return fmt.Errorf("page text exceeds %d bytes", maxText)
	}
	if len(p.Selection) > MaxSelection {
		return fmt.Errorf("page selection exceeds %d bytes", MaxSelection)
	}
	return nil
}

func validatePages(pages []Page) error {
	if len(pages) == 0 {
		return errors.New("pages is empty")
	}
	if len(pages) > MaxPages {
		return fmt.Errorf("pages exceeds %d entries", MaxPages)
	}
	textBytes := 0
	selectionBytes := 0
	for index, page := range pages {
		if page.Text == "" && page.Selection == "" {
			return fmt.Errorf("page %d is empty", index+1)
		}
		if err := page.validate(MaxPageTextPerPage); err != nil {
			return fmt.Errorf("page %d: %w", index+1, err)
		}
		textBytes += len(page.Text)
		selectionBytes += len(page.Selection)
	}
	if textBytes > MaxPageTextTotal {
		return fmt.Errorf("pages text exceeds %d bytes", MaxPageTextTotal)
	}
	if selectionBytes > MaxSelectionTotal {
		return fmt.Errorf("pages selection exceeds %d bytes", MaxSelectionTotal)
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
	case "approval.request":
		if e.TurnID == "" || e.ApprovalID == "" || e.ToolName == "" || e.ExpiresAt == "" {
			return errors.New("approval.request requires turn_id, approval_id, tool_name, and expires_at")
		}
		if len(e.ApprovalID) > MaxApprovalID {
			return fmt.Errorf("approval_id exceeds %d characters", MaxApprovalID)
		}
		if len(e.ToolName) > MaxApprovalTool {
			return fmt.Errorf("approval tool_name exceeds %d characters", MaxApprovalTool)
		}
		if len(e.CallID) > MaxApprovalCall {
			return fmt.Errorf("approval call_id exceeds %d characters", MaxApprovalCall)
		}
		if len(e.ToolInput) > MaxApprovalInput {
			return fmt.Errorf("approval tool_input exceeds %d characters", MaxApprovalInput)
		}
	case "approval.resolved":
		if e.TurnID == "" || e.ApprovalID == "" {
			return errors.New("approval.resolved requires turn_id and approval_id")
		}
		if e.Decision != ApprovalAllow && e.Decision != ApprovalDeny && e.Decision != ApprovalTimeout {
			return fmt.Errorf("approval.resolved has invalid decision %q", e.Decision)
		}
		if len(e.Reason) > MaxApprovalReason {
			return fmt.Errorf("approval reason exceeds %d characters", MaxApprovalReason)
		}
	case "turn.failed":
		if e.TurnID == "" || e.Error == "" {
			return errors.New("turn.failed requires turn_id and error")
		}
	case "session.replay.started":
		if e.SessionID == "" || e.Workspace == "" || e.Mode == "" {
			return errors.New("session.replay.started requires session_id, workspace, and mode")
		}
		if e.Mode != "page" && e.Mode != "project" {
			return fmt.Errorf("session.replay.started has invalid mode %q", e.Mode)
		}
	case "session.message":
		if e.SessionID == "" || (e.Role != "user" && e.Role != "assistant") {
			return errors.New("session.message requires session_id and role user or assistant")
		}
		if len(e.Text) > MaxSessionText {
			return fmt.Errorf("session message text exceeds %d characters", MaxSessionText)
		}
	case "session.tool_call":
		if e.SessionID == "" || e.CallID == "" || e.Name == "" {
			return errors.New("session.tool_call requires session_id, call_id, and name")
		}
		if len(e.Arguments) > MaxSessionText {
			return fmt.Errorf("session tool arguments exceeds %d characters", MaxSessionText)
		}
	case "session.tool_output":
		if e.SessionID == "" || e.CallID == "" {
			return errors.New("session.tool_output requires session_id and call_id")
		}
		if len(e.Output) > MaxToolOutput {
			return fmt.Errorf("session tool output exceeds %d characters", MaxToolOutput)
		}
	case "session.replay.completed":
		if e.SessionID == "" {
			return errors.New("session.replay.completed requires session_id")
		}
	case "session.replay.failed":
		if e.SessionID == "" || e.Error == "" {
			return errors.New("session.replay.failed requires session_id and error")
		}
	default:
		return fmt.Errorf("unknown event type %q", e.Type)
	}
	return nil
}
