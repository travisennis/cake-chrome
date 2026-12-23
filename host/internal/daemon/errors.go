//go:build unix

package daemon

import (
	"log"
	"strings"

	"github.com/travisennis/cake-chrome/host/internal/config"
	"github.com/travisennis/cake-chrome/host/internal/protocol"
)

const (
	clientErrorInvalidJSON            = "The host could not parse the request."
	clientErrorInvalidMessage         = "The host rejected the request as invalid."
	clientErrorHelloRequired          = "send hello before any other message"
	clientErrorAlreadyAttached        = "this connection already sent hello"
	clientErrorBusy                   = "a turn or session replay is already running"
	clientErrorWorkspaceNotAllowed    = "This workspace is not in the host allowlist. Run cake-chrome-host workspace list in a terminal for details."
	clientErrorWorkspacesUnavailable  = "The host could not read its workspace allowlist. Run cake-chrome-host doctor in a terminal for details."
	clientErrorEnvironmentUnavailable = "The private environment file is unsafe or malformed. Run cake-chrome-host doctor in a terminal for details."
	clientErrorSessionsUnavailable    = "Cake could not list saved sessions for this workspace. Run cake-chrome-host doctor in a terminal for details."
	clientErrorSessionNotFound        = "The requested session is not in this workspace."
	clientErrorNoActiveTurn           = "there is no active turn"
	clientErrorTurnMismatch           = "turn_id does not name the active turn"
	clientErrorRequestMismatch        = "request_id does not name the active turn"
	clientErrorMCPStatusStale         = "The project session owner changed. Refresh the current MCP status before reconnecting."
	clientErrorMCPUnsupported         = "This Cake session owner does not support live MCP reconnect. Repair the server externally, then start a new session."
	clientErrorMCPBusy                = "An MCP reconnect is already running for this session owner."
	clientErrorMCPNotFailed           = "That MCP server is not currently unavailable."
	clientErrorMCPUnknown             = "This Cake session owner does not know that MCP server."
	clientErrorMCPFailed              = "The host could not send the MCP reconnect request. Repair the server externally and start a new session."
	clientErrorMCPRejected            = "This Cake session owner rejected the MCP reconnect request."
	clientErrorGeneric                = "The host rejected the request."
)

const (
	eventErrorStopped             = "stopped by user"
	eventErrorCancelled           = "Cake cancelled this prompt before it started."
	eventErrorRejected            = "Cake rejected this prompt before starting it. Run cake-chrome-host doctor in a terminal for details."
	eventErrorCredentialMissing   = "A provider credential is missing. Run cake-chrome-host doctor for the exact env set command."
	eventErrorStart               = "Cake could not start. Run cake-chrome-host doctor in a terminal for details."
	eventErrorFailed              = "Cake failed while running this turn. Run cake-chrome-host doctor in a terminal for details."
	eventErrorCompleted           = "Cake reported an error while running this turn. Run cake-chrome-host doctor in a terminal for details."
	eventErrorReplay              = "Cake could not replay the saved session. Run cake-chrome-host doctor in a terminal for details."
	eventErrorHostRestartedTurn   = "the host restarted before the turn completed"
	eventErrorHostRestartedReplay = "the host restarted before the session finished loading"
)

func (d *Daemon) reject(client *client, requestID, code, detail string) {
	if detail != "" {
		log.Printf("request %s rejected: %s", code, environmentHint(detail))
	}
	client.enqueue(protocol.ErrorMessage(requestID, code, clientErrorMessage(code)))
}

func clientErrorMessage(code string) string {
	switch code {
	case "invalid_json":
		return clientErrorInvalidJSON
	case "invalid_message":
		return clientErrorInvalidMessage
	case "hello_required":
		return clientErrorHelloRequired
	case "already_attached":
		return clientErrorAlreadyAttached
	case "busy":
		return clientErrorBusy
	case "workspace_not_allowed":
		return clientErrorWorkspaceNotAllowed
	case "workspaces_unavailable":
		return clientErrorWorkspacesUnavailable
	case "environment_unavailable":
		return clientErrorEnvironmentUnavailable
	case "sessions_unavailable":
		return clientErrorSessionsUnavailable
	case "session_not_found":
		return clientErrorSessionNotFound
	case "no_active_turn":
		return clientErrorNoActiveTurn
	case "turn_mismatch":
		return clientErrorTurnMismatch
	case "request_mismatch":
		return clientErrorRequestMismatch
	case "mcp_status_stale":
		return clientErrorMCPStatusStale
	case "mcp_reconnect_unsupported":
		return clientErrorMCPUnsupported
	case "mcp_reconnect_busy":
		return clientErrorMCPBusy
	case "mcp_server_not_failed":
		return clientErrorMCPNotFailed
	case "unknown_mcp_server":
		return clientErrorMCPUnknown
	case "mcp_reconnect_failed":
		return clientErrorMCPFailed
	case "mcp_reconnect_rejected":
		return clientErrorMCPRejected
	default:
		return clientErrorGeneric
	}
}

func sanitizeEvent(event protocol.Event) protocol.Event {
	if missingTaskFailureMessage(event) {
		event.Error = eventErrorCompleted
		return event
	}
	if event.Error == "" || allowedEventError(event.Type, event.Error) {
		return event
	}
	raw := event.Error
	log.Printf("event %s: %s", event.Type, environmentHint(raw))
	event.Error = safeEventError(event.Type, raw)
	return event
}

func normalizeHistoryEvent(event protocol.Event) protocol.Event {
	if missingTaskFailureMessage(event) {
		event.Error = eventErrorCompleted
		return event
	}
	if event.Error == "" || allowedEventError(event.Type, event.Error) {
		return event
	}
	log.Printf("history: unrecognized %s error detail: %s", event.Type, environmentHint(event.Error))
	event.Error = genericEventError(event.Type)
	return event
}

func missingTaskFailureMessage(event protocol.Event) bool {
	return event.Type == "turn.completed" && event.IsError && event.Error == "" && event.Subtype != "interrupted"
}

func allowedEventError(eventType, message string) bool {
	switch eventType {
	case "turn.failed":
		switch message {
		case eventErrorStart, eventErrorFailed, eventErrorCredentialMissing, eventErrorHostRestartedTurn, eventErrorRejected:
			return true
		}
	case "turn.completed":
		switch message {
		case eventErrorStopped, eventErrorCompleted, eventErrorCredentialMissing, eventErrorCancelled:
			return true
		}
	case "session.replay.failed":
		switch message {
		case eventErrorReplay, eventErrorCredentialMissing, eventErrorHostRestartedReplay:
			return true
		}
	}
	return false
}

func safeEventError(eventType, raw string) string {
	if missingCredential(raw) {
		return eventErrorCredentialMissing
	}
	return genericEventError(eventType)
}

func genericEventError(eventType string) string {
	switch eventType {
	case "session.replay.failed":
		return eventErrorReplay
	case "turn.completed":
		return eventErrorCompleted
	default:
		return eventErrorFailed
	}
}

func missingCredential(text string) bool {
	const prefix = "Environment variable '"
	start := strings.Index(text, prefix)
	if start < 0 {
		return false
	}
	rest := text[start+len(prefix):]
	end := strings.IndexByte(rest, '\'')
	if end <= 0 || !strings.HasPrefix(rest[end:], "' is not set") {
		return false
	}
	return config.ValidEnvironmentName(rest[:end])
}

func environmentHint(text string) string {
	const prefix = "Environment variable '"
	start := strings.Index(text, prefix)
	if start < 0 {
		return text
	}
	rest := text[start+len(prefix):]
	end := strings.IndexByte(rest, '\'')
	if end <= 0 {
		return text
	}
	name := rest[:end]
	if !config.ValidEnvironmentName(name) || strings.Contains(text, "cake-chrome-host env set") {
		return text
	}
	return text + "\n\nStore it in the host's private environment file from a terminal:\n  printf '%s' \"$" + name + "\" | cake-chrome-host env set " + name + "\nThen retry; the daemon reads the file before every turn."
}
