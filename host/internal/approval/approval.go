// Package approval bridges Cake's PreToolUse hook to the Cake Chrome daemon.
package approval

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/travisennis/cake-chrome/host/internal/protocol"
)

const (
	EnvSocket  = "CAKE_CHROME_APPROVAL_SOCKET"
	EnvToken   = "CAKE_CHROME_APPROVAL_TOKEN"
	EnvTurn    = "CAKE_CHROME_APPROVAL_TURN"
	EnvTimeout = "CAKE_CHROME_APPROVAL_TIMEOUT_MS"

	DefaultTimeout = 45 * time.Second
	hookGrace      = 5 * time.Second
	maxPayload     = 1 << 20
)

type payload struct {
	HookEventName string          `json:"hook_event_name"`
	ToolName      string          `json:"tool_name"`
	ToolUseID     string          `json:"tool_use_id"`
	ToolInput     json.RawMessage `json:"tool_input"`
	ToolInputJSON string          `json:"tool_input_json"`
}

type decision struct {
	Continue   bool   `json:"continue,omitempty"`
	Permission string `json:"permission,omitempty"`
	Reason     string `json:"reason,omitempty"`
}

// RunHook is the `cake-chrome-host approval-hook` command. It is listed in the
// global Cake hooks file. Outside a project-mode Cake Chrome turn it allows the
// call without connecting to the daemon.
func RunHook(ctx context.Context, stdin io.Reader, stdout, stderr io.Writer) int {
	raw, err := io.ReadAll(io.LimitReader(stdin, maxPayload))
	if err != nil {
		return writeDecision(stdout, decision{Permission: protocol.ApprovalDeny, Reason: "read hook payload: " + err.Error()})
	}
	var request payload
	if len(raw) != 0 {
		if err := json.Unmarshal(raw, &request); err != nil {
			return writeDecision(stdout, decision{Permission: protocol.ApprovalDeny, Reason: "invalid hook payload: " + err.Error()})
		}
	}
	if request.HookEventName != "" && request.HookEventName != "PreToolUse" {
		return writeDecision(stdout, decision{Continue: true})
	}
	socket := os.Getenv(EnvSocket)
	token := os.Getenv(EnvToken)
	if socket == "" || token == "" {
		return writeDecision(stdout, decision{Continue: true})
	}
	toolInput := toolInput(request)
	if len(toolInput) > protocol.MaxApprovalInput {
		toolInput = truncate(toolInput, protocol.MaxApprovalInput)
	}
	timeout := envTimeout()
	wait := timeout + hookGrace
	if wait < time.Second {
		wait = time.Second
	}
	response, err := ask(ctx, socket, wait, protocol.ClientMessage{
		V:         protocol.Version,
		Type:      "approval.request",
		Token:     token,
		TurnID:    os.Getenv(EnvTurn),
		CallID:    request.ToolUseID,
		ToolName:  request.ToolName,
		ToolInput: toolInput,
	})
	if err != nil {
		fmt.Fprintf(stderr, "cake-chrome approval hook: %v\n", err)
		return writeDecision(stdout, decision{
			Permission: protocol.ApprovalDeny,
			Reason:     "Cake Chrome approval unavailable: " + err.Error(),
		})
	}
	if response.Decision == protocol.ApprovalAllow {
		return writeDecision(stdout, decision{
			Continue:   true,
			Permission: protocol.ApprovalAllow,
			Reason:     "Approved in Cake Chrome",
		})
	}
	reason := response.Reason
	if reason == "" {
		reason = "Denied in Cake Chrome"
	}
	return writeDecision(stdout, decision{Permission: protocol.ApprovalDeny, Reason: reason})
}

func ask(ctx context.Context, socket string, wait time.Duration, request protocol.ClientMessage) (protocol.ServerMessage, error) {
	dialer := net.Dialer{Timeout: 2 * time.Second}
	conn, err := dialer.DialContext(ctx, "unix", socket)
	if err != nil {
		return protocol.ServerMessage{}, err
	}
	defer func() { _ = conn.Close() }()
	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	} else {
		_ = conn.SetDeadline(time.Now().Add(wait))
	}
	if err := json.NewEncoder(conn).Encode(request); err != nil {
		return protocol.ServerMessage{}, err
	}
	decoder := json.NewDecoder(conn)
	for {
		var message protocol.ServerMessage
		if err := decoder.Decode(&message); err != nil {
			return protocol.ServerMessage{}, err
		}
		switch message.Type {
		case "approval.response":
			if message.V != protocol.Version {
				return protocol.ServerMessage{}, fmt.Errorf("unsupported protocol version %d", message.V)
			}
			if message.Decision != protocol.ApprovalAllow && message.Decision != protocol.ApprovalDeny {
				return protocol.ServerMessage{}, fmt.Errorf("invalid approval decision %q", message.Decision)
			}
			return message, nil
		case "error":
			if message.Message != "" {
				return protocol.ServerMessage{}, errors.New(message.Message)
			}
			return protocol.ServerMessage{}, errors.New(message.Code)
		default:
			continue
		}
	}
}

func toolInput(request payload) string {
	value := strings.TrimSpace(request.ToolInputJSON)
	if value == "" && len(request.ToolInput) != 0 && string(request.ToolInput) != "null" {
		raw, err := json.Marshal(request.ToolInput)
		if err == nil {
			value = string(raw)
		}
	}
	if value == "" {
		value = "{}"
	}
	return value
}

func envTimeout() time.Duration {
	value := strings.TrimSpace(os.Getenv(EnvTimeout))
	if value == "" {
		return DefaultTimeout
	}
	milliseconds, err := strconv.ParseInt(value, 10, 64)
	if err != nil || milliseconds <= 0 {
		return DefaultTimeout
	}
	timeout := time.Duration(milliseconds) * time.Millisecond
	if timeout > 10*time.Minute {
		return 10 * time.Minute
	}
	return timeout
}

func truncate(value string, limit int) string {
	const suffix = "\n[truncated]"
	if len(value) <= limit {
		return value
	}
	if limit <= len(suffix) {
		return value[:limit]
	}
	return value[:limit-len(suffix)] + suffix
}

func writeDecision(w io.Writer, value decision) int {
	encoder := json.NewEncoder(w)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		return 1
	}
	return 0
}

// Environment replaces any inherited approval variables with the values for a
// project-mode turn.
func Environment(base []string, socket, token, turnID string, timeout time.Duration) []string {
	env := withoutApproval(base)
	if socket == "" || token == "" {
		return env
	}
	env = append(env,
		EnvSocket+"="+socket,
		EnvToken+"="+token,
		EnvTurn+"="+turnID,
		EnvTimeout+"="+strconv.FormatInt(timeout.Milliseconds(), 10),
	)
	return env
}

// WithoutTurn removes inherited approval variables so page-mode and unrelated
// Cake runs never reach the approval bridge.
func WithoutTurn(base []string) []string {
	return withoutApproval(base)
}

func withoutApproval(base []string) []string {
	env := make([]string, 0, len(base))
	for _, entry := range base {
		key := entry
		if index := strings.IndexByte(entry, '='); index >= 0 {
			key = entry[:index]
		}
		switch key {
		case EnvSocket, EnvToken, EnvTurn, EnvTimeout:
			continue
		default:
			env = append(env, entry)
		}
	}
	return env
}
