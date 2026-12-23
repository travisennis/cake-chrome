// Package protocol defines the versioned messages shared by the Cake Chrome
// native host and the MV3 extension.
package protocol

import (
	"errors"
	"fmt"
)

const (
	Version                     = 1
	NativeHost                  = "com.travisennis.cake_chrome"
	ExtensionID                 = "cake-chrome"
	MaxPageText                 = 120_000
	MaxPageTextPerPage          = 60_000
	MaxPageTextTotal            = 150_000
	MaxSelection                = 20_000
	MaxSelectionTotal           = 40_000
	MaxPages                    = 10
	MaxPrompt                   = 120_000
	MaxURL                      = 4_096
	MaxTitle                    = 1_024
	MaxToolOutput               = 64_000
	MaxWorkspacePath            = 4_096
	MaxWorkspaceName            = 120
	MaxSessionID                = 128
	MaxConversationID           = 128
	MaxSessionTime              = 64
	MaxSessionPrompt            = 500
	MaxSessions                 = 100
	MaxSessionText              = 64_000
	MaxDiagnosticID             = 64
	MaxDiagnosticText           = 2_000
	MaxMCPServer                = 32
	MaxMCPOwner                 = 64
	MaxMCPReason                = 64
	MaxMCPHint                  = 200
	CapabilityPages             = "pages"
	CapabilityProjectTools      = "project-tools"
	CapabilityProjectLinks      = "project-links"
	OperationIdle               = "idle"
	OperationTurn               = "turn"
	OperationReplay             = "replay"
	BusyReasonOtherConversation = "Cake is running in another window."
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

type MCPReconnectResult struct {
	RequestID string `json:"request_id"`
	Owner     string `json:"owner"`
	Server    string `json:"server"`
	State     string `json:"state"`
	Reason    string `json:"reason,omitempty"`
	Hint      string `json:"hint,omitempty"`
	Revision  uint64 `json:"revision"`
}

type MCPServerStatus struct {
	Server string `json:"server"`
	State  string `json:"state"`
	Reason string `json:"reason,omitempty"`
	Hint   string `json:"hint,omitempty"`
}

type MCPStatus struct {
	Owner     string            `json:"owner"`
	Reconnect bool              `json:"reconnect"`
	Revision  uint64            `json:"revision"`
	Pending   string            `json:"pending,omitempty"`
	Servers   []MCPServerStatus `json:"servers"`
}

type OperationSnapshot struct {
	Kind           string `json:"kind"`
	ConversationID string `json:"conversation_id,omitempty"`
	TurnID         string `json:"turn_id,omitempty"`
	RequestID      string `json:"request_id,omitempty"`
	Workspace      string `json:"workspace,omitempty"`
	Mode           string `json:"mode,omitempty"`
	SessionID      string `json:"session_id,omitempty"`
	ResumeCommand  string `json:"resume_command,omitempty"`
	Busy           bool   `json:"busy,omitempty"`
	BusyReason     string `json:"busy_reason,omitempty"`
}

type ClientMessage struct {
	V              int     `json:"v"`
	Type           string  `json:"type"`
	ConversationID string  `json:"conversation_id,omitempty"`
	LastSeq        *uint64 `json:"last_seq,omitempty"`
	RequestID      string  `json:"request_id,omitempty"`
	Prompt         string  `json:"prompt,omitempty"`
	Page           *Page   `json:"page,omitempty"`
	Pages          []Page  `json:"pages,omitempty"`
	Workspace      string  `json:"workspace,omitempty"`
	SessionID      string  `json:"session_id,omitempty"`
	TurnID         string  `json:"turn_id,omitempty"`
	Owner          string  `json:"owner,omitempty"`
	Server         string  `json:"server,omitempty"`
}

type ServerMessage struct {
	V                  int                 `json:"v"`
	Type               string              `json:"type"`
	ConversationID     string              `json:"conversation_id,omitempty"`
	ProtocolVersion    int                 `json:"protocol_version,omitempty"`
	Capabilities       []string            `json:"capabilities,omitempty"`
	DaemonVersion      string              `json:"daemon_version,omitempty"`
	LatestSeq          *uint64             `json:"latest_seq,omitempty"`
	AsOfSeq            *uint64             `json:"as_of_seq,omitempty"`
	Operation          *OperationSnapshot  `json:"operation,omitempty"`
	Seq                uint64              `json:"seq,omitempty"`
	Event              *Event              `json:"event,omitempty"`
	RequestID          string              `json:"request_id,omitempty"`
	Code               string              `json:"code,omitempty"`
	Message            string              `json:"message,omitempty"`
	OldestSeq          *uint64             `json:"oldest_seq,omitempty"`
	Reason             string              `json:"reason,omitempty"`
	Workspaces         *[]Workspace        `json:"workspaces,omitempty"`
	Sessions           *[]Session          `json:"sessions,omitempty"`
	Diagnostics        *DiagnosticsReport  `json:"diagnostics,omitempty"`
	Workspace          string              `json:"workspace,omitempty"`
	Mode               string              `json:"mode,omitempty"`
	MCP                *MCPStatus          `json:"mcp,omitempty"`
	MCPReconnectResult *MCPReconnectResult `json:"mcp_reconnect_result,omitempty"`
}

type Event struct {
	Type                   string   `json:"type"`
	ConversationID         string   `json:"conversation_id,omitempty"`
	TurnID                 string   `json:"turn_id,omitempty"`
	RequestID              string   `json:"request_id,omitempty"`
	Prompt                 string   `json:"prompt,omitempty"`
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
	DurationMS             uint64   `json:"duration_ms,omitempty"`
	TurnCount              uint32   `json:"turn_count,omitempty"`
	ToolCallCount          uint32   `json:"tool_call_count,omitempty"`
	PermissionDenials      []string `json:"permission_denials,omitempty"`
	Status                 string   `json:"status,omitempty"`
	BeforeTokens           *uint64  `json:"before_tokens,omitempty"`
	AfterTokens            *uint64  `json:"after_tokens,omitempty"`
	ElapsedMS              *uint64  `json:"elapsed_ms,omitempty"`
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
		Capabilities:    []string{CapabilityPages, CapabilityProjectTools, CapabilityProjectLinks},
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

func StateMessage(asOfSeq uint64, operation OperationSnapshot) ServerMessage {
	return ServerMessage{
		V:         Version,
		Type:      "state",
		AsOfSeq:   &asOfSeq,
		Operation: &operation,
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

func MCPStatusMessage(conversationID string, status MCPStatus) ServerMessage {
	if status.Servers == nil {
		status.Servers = []MCPServerStatus{}
	} else {
		status.Servers = append([]MCPServerStatus{}, status.Servers...)
	}
	return ServerMessage{
		V:              Version,
		Type:           "mcp_status",
		ConversationID: conversationID,
		MCP:            &status,
	}
}

func MCPReconnectResultMessage(conversationID string, result MCPReconnectResult) ServerMessage {
	return ServerMessage{
		V:                  Version,
		Type:               "mcp_reconnect_result",
		ConversationID:     conversationID,
		MCPReconnectResult: &result,
	}
}

func ValidMCPServerName(value string) bool {
	if len(value) < 1 || len(value) > MaxMCPServer {
		return false
	}
	for index := 0; index < len(value); index++ {
		char := value[index]
		if (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') ||
			(char >= '0' && char <= '9') || char == '_' || char == '-' {
			continue
		}
		return false
	}
	return true
}

func (m ClientMessage) Validate() error {
	if m.V != Version {
		return fmt.Errorf("unsupported protocol version %d", m.V)
	}
	if len(m.ConversationID) > MaxConversationID {
		return fmt.Errorf("conversation_id exceeds %d characters", MaxConversationID)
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
	case "new_session":
		if m.RequestID == "" {
			return errors.New("new_session requires request_id")
		}
		return nil
	case "mcp_reconnect":
		if m.RequestID == "" {
			return errors.New("mcp_reconnect requires request_id")
		}
		if m.Owner == "" {
			return errors.New("mcp_reconnect requires owner")
		}
		if len(m.Owner) > MaxMCPOwner {
			return fmt.Errorf("owner exceeds %d characters", MaxMCPOwner)
		}
		if !ValidMCPServerName(m.Server) {
			return errors.New("mcp_reconnect requires a valid server name")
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

// ValidatePromptMode applies the page attachment rules that depend on the
// host-resolved turn mode. Page mode has no tools, so every attached page must
// carry text or a selection. Project mode also accepts URL-and-title links,
// because Cake can fetch their content with its tools.
func (m ClientMessage) ValidatePromptMode(projectMode bool) error {
	if m.Type != "prompt" {
		return nil
	}
	if projectMode {
		if len(m.Pages) == 0 && m.Page != nil {
			if m.Page.URL == "" && m.Page.Text == "" && m.Page.Selection == "" {
				return errors.New("page is empty")
			}
		}
		return nil
	}
	for index, page := range m.Pages {
		if page.Text == "" && page.Selection == "" {
			return fmt.Errorf("page %d is empty", index+1)
		}
	}
	return nil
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
		// Project-mode links may carry only a URL and title. Page mode still
		// requires content, which ValidatePromptMode checks after the host
		// resolves the prompt's workspace.
		if page.URL == "" && page.Text == "" && page.Selection == "" {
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
	if len(e.ConversationID) > MaxConversationID {
		return fmt.Errorf("conversation_id exceeds %d characters", MaxConversationID)
	}
	switch e.Type {
	case "turn.accepted":
		if e.TurnID == "" || e.RequestID == "" || e.Workspace == "" {
			return errors.New("turn.accepted requires turn_id, request_id, and workspace")
		}
		if e.Mode != "" && e.Mode != "page" && e.Mode != "project" {
			return fmt.Errorf("turn.accepted has invalid mode %q", e.Mode)
		}
		if len(e.Prompt) > MaxPrompt {
			return fmt.Errorf("turn.accepted prompt exceeds %d bytes", MaxPrompt)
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
	case "compaction.started":
		if e.TurnID == "" {
			return errors.New("compaction.started requires turn_id")
		}
	case "compaction.completed":
		if e.TurnID == "" || e.Status == "" {
			return errors.New("compaction.completed requires turn_id and status")
		}
	case "turn.completed":
		if e.TurnID == "" || e.Subtype == "" {
			return errors.New("turn.completed requires turn_id and subtype")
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
