//go:build unix

package daemon

import (
	"context"
	"errors"
	"fmt"
	"log"
	"slices"
	"sort"
	"time"

	"github.com/travisennis/cake-chrome/host/internal/cake"
	"github.com/travisennis/cake-chrome/host/internal/config"
	"github.com/travisennis/cake-chrome/host/internal/protocol"
)

type conversationOwner struct {
	conversationID string
	owner          *cake.ServeOwner
	workspace      string
	mode           string
	environment    []string
	sessionID      string
	idleTimer      *time.Timer
	idleGen        uint64

	mcpOwnerID          string
	mcpReconnect        bool
	mcpServers          map[string]protocol.MCPServerStatus
	mcpPending          string
	mcpPendingRequestID string
	mcpPendingClient    *client
	mcpRegistered       bool
	mcpRetired          bool
}

func (d *Daemon) prepareServeOwner(conversationID, workspace, mode, sessionID string, environment []string) *conversationOwner {
	desired := sessionID
	if desired == "" {
		desired = "new"
	}

	d.activeMu.Lock()
	disabled := d.serveDisabled
	var existing *conversationOwner
	if !disabled {
		existing = d.owners[conversationID]
	}
	if existing != nil && (existing.workspace != workspace || existing.mode != mode) {
		desired = "new"
	}
	if existing != nil &&
		existing.owner.Usable() &&
		existing.workspace == workspace &&
		existing.mode == mode &&
		slices.Equal(existing.environment, environment) &&
		desired != "new" &&
		existing.sessionID == desired {
		d.suspendOwnerIdleTimerLocked(existing)
		d.activeMu.Unlock()
		return existing
	}
	if existing != nil {
		d.retireOwnerLocked(existing)
	}
	d.activeMu.Unlock()

	if disabled {
		return nil
	}
	if existing != nil {
		if err := existing.owner.Close(true); err != nil {
			log.Printf("retire serve owner before restart: %v", err)
		}
	}

	co := &conversationOwner{
		conversationID: conversationID,
		workspace:      workspace,
		mode:           mode,
		environment:    append([]string(nil), environment...),
		mcpOwnerID:     newID("mcp"),
		mcpServers:     make(map[string]protocol.MCPServerStatus),
	}
	owner, err := cake.StartServe(cake.ServeOptions{
		Binary:      d.opts.CakeBin,
		Workspace:   workspace,
		SessionID:   desired,
		ProjectMode: mode == "project",
		Environment: environment,
		MCPHandler: func(event cake.ServeMCPEvent) {
			d.handleServeMCP(co, event)
		},
	})
	if err != nil {
		d.markOwnerRetired(co)
		log.Printf("cake serve could not start; using one-shot: %v", err)
		return nil
	}
	startCtx, cancel := context.WithTimeout(d.ctx, serveStartTimeout)
	ready, err := owner.WaitReady(startCtx)
	cancel()
	if err != nil {
		d.markOwnerRetired(co)
		_ = owner.Close(false)
		if errors.Is(err, cake.ErrServeUnsupported) || errors.Is(err, cake.ErrServeIncompatible) {
			log.Printf("cake serve disabled for this host; using one-shot: %v", err)
			d.activeMu.Lock()
			d.serveDisabled = true
			d.activeMu.Unlock()
		} else {
			log.Printf("cake serve was not ready; using one-shot: %v", err)
		}
		return nil
	}
	co.owner = owner
	co.sessionID = ready.SessionID
	co.mcpReconnect = ready.HasFeature("mcp_reconnect")
	d.activeMu.Lock()
	d.owners[conversationID] = co
	co.mcpRegistered = true
	if co.mode == "project" {
		d.publishMCPStatusLocked(co)
	}
	d.activeMu.Unlock()
	d.startOwnerWatch(co, owner)
	log.Printf("cake serve owner ready (session %s, resumed=%v)", ready.SessionID, ready.Resumed)
	return co
}

func (d *Daemon) runServeTurn(active *activeTurn, co *conversationOwner, message protocol.ClientMessage, workspace string) {
	owner := co.owner
	promptID := owner.NextPromptID()
	pages := message.Pages
	if len(pages) == 0 && message.Page != nil {
		pages = []protocol.Page{*message.Page}
	}
	prompt := cake.Prompt(pages, message.Prompt, active.mode == "project")

	active.mu.Lock()
	active.owner = owner
	err := owner.WritePrompt(promptID, prompt)
	active.promptSent = err == nil
	stop := active.stopRequested
	active.mu.Unlock()
	if err != nil {
		detail := fmt.Sprintf("send cake serve prompt: %v", err)
		log.Printf("turn %s: %s", active.id, environmentHint(detail))
		d.dropConversationOwner(co)
		_ = owner.Close(false)
		d.finishServeTurn(active, nil, []protocol.Event{{
			Type:   "turn.failed",
			TurnID: active.id,
			Error:  eventErrorFailed,
		}})
		return
	}
	if stop {
		active.requestOwnerInterrupt(owner)
	}

	var terminal []protocol.Event
	outcome := owner.AwaitPrompt(d.ctx, promptID, active.id, func(event protocol.Event) {
		event = sanitizeEvent(event)
		event.ConversationID = active.conversationID
		switch event.Type {
		case "turn.completed", "turn.failed":
			terminal = append(terminal, event)
			return
		case "turn.started":
			d.activeMu.Lock()
			if d.active == active {
				active.sessionID = event.SessionID
			}
			d.hub.broadcast(event)
			d.activeMu.Unlock()
			return
		default:
			d.hub.broadcast(event)
		}
	})

	dropOwner := func() {
		d.dropConversationOwner(co)
		_ = owner.Close(false)
	}

	if len(terminal) > 0 {
		if outcome.Err != nil || !owner.Usable() {
			dropOwner()
			d.finishServeTurn(active, nil, terminal)
			return
		}
		d.finishServeTurn(active, co, terminal)
		return
	}

	if outcome.Cancelled {
		if outcome.Err != nil || !owner.Usable() {
			dropOwner()
			d.finishServeTurn(active, nil, []protocol.Event{{
				Type:    "turn.completed",
				TurnID:  active.id,
				Subtype: "cancelled",
				IsError: true,
				Error:   eventErrorCancelled,
			}})
			return
		}
		d.finishServeTurn(active, co, []protocol.Event{{
			Type:    "turn.completed",
			TurnID:  active.id,
			Subtype: "cancelled",
			IsError: true,
			Error:   eventErrorCancelled,
		}})
		return
	}

	if outcome.Rejected {
		detail := fmt.Sprintf("cake serve rejected prompt (%s): %s", outcome.RejectCode, outcome.RejectMessage)
		log.Printf("turn %s: %s", active.id, environmentHint(detail))
		if !owner.Usable() {
			dropOwner()
			d.finishServeTurn(active, nil, []protocol.Event{{
				Type:   "turn.failed",
				TurnID: active.id,
				Error:  eventErrorRejected,
			}})
			return
		}
		d.finishServeTurn(active, co, []protocol.Event{{
			Type:   "turn.failed",
			TurnID: active.id,
			Error:  eventErrorRejected,
		}})
		return
	}

	var detail string
	switch {
	case outcome.Err != nil:
		detail = resultFailureText(outcome.Err, outcome.Stderr)
	case outcome.Stderr != "":
		detail = outcome.Stderr
	default:
		detail = "cake serve returned without a terminal outcome"
	}
	log.Printf("turn %s: %s", active.id, environmentHint(detail))
	safe := eventErrorFailed
	if missingCredential(detail) {
		safe = eventErrorCredentialMissing
	}
	dropOwner()
	d.finishServeTurn(active, nil, []protocol.Event{{
		Type:   "turn.failed",
		TurnID: active.id,
		Error:  safe,
	}})
}

func (d *Daemon) finishServeTurn(active *activeTurn, co *conversationOwner, events []protocol.Event) {
	d.activeMu.Lock()
	wasActive := d.active == active
	if wasActive {
		d.active = nil
	}
	for _, event := range events {
		if event.ConversationID == "" {
			event.ConversationID = active.conversationID
		}
		d.hub.broadcast(sanitizeEvent(event))
	}
	if wasActive && active.accepted {
		d.hub.notifyOtherConversations(active.conversationID, false)
	}
	if wasActive && co != nil {
		d.rearmOwnerIdleTimerLocked(co)
	}
	d.activeMu.Unlock()
}

func (d *Daemon) dropConversationOwner(co *conversationOwner) {
	d.activeMu.Lock()
	d.retireOwnerLocked(co)
	d.activeMu.Unlock()
}

func (d *Daemon) markOwnerRetired(co *conversationOwner) {
	d.activeMu.Lock()
	co.mcpRetired = true
	d.activeMu.Unlock()
}

func (d *Daemon) retireOwnerLocked(co *conversationOwner) {
	if co == nil {
		return
	}
	wasRegistered := co.mcpRegistered
	if d.owners[co.conversationID] == co {
		delete(d.owners, co.conversationID)
	}
	co.mcpRegistered = false
	co.mcpRetired = true
	co.mcpPending = ""
	co.mcpPendingRequestID = ""
	co.mcpPendingClient = nil
	d.suspendOwnerIdleTimerLocked(co)
	if wasRegistered && co.mode == "project" {
		d.publishMCPClearLocked(co.conversationID)
	}
}

func (d *Daemon) startOwnerWatch(co *conversationOwner, owner *cake.ServeOwner) {
	d.ownerWG.Add(1)
	go func() {
		defer d.ownerWG.Done()
		<-owner.Done()
		d.handleServeOwnerExit(co, owner)
	}()
}

func (d *Daemon) handleServeOwnerExit(co *conversationOwner, owner *cake.ServeOwner) {
	d.activeMu.Lock()
	if co == nil || owner == nil || d.owners[co.conversationID] != co || co.owner != owner {
		d.activeMu.Unlock()
		return
	}
	d.retireOwnerLocked(co)
	d.activeMu.Unlock()
	log.Printf("retiring cake serve owner after exit or transport loss")
	if err := owner.Close(false); err != nil {
		log.Printf("close exited serve owner: %v", err)
	}
}

func (d *Daemon) ensureMCPMapsLocked() {
	if d.mcpRevisions == nil {
		d.mcpRevisions = make(map[string]uint64)
	}
	if d.mcpKnown == nil {
		d.mcpKnown = make(map[string]bool)
	}
}

func (d *Daemon) mcpRevisionLocked(conversationID string) uint64 {
	if d.mcpRevisions == nil {
		return 0
	}
	return d.mcpRevisions[conversationID]
}

func (d *Daemon) mcpSnapshotLocked(co *conversationOwner, revision uint64) protocol.MCPStatus {
	servers := make([]protocol.MCPServerStatus, 0)
	for server, status := range co.mcpServers {
		if status.State != "unavailable" {
			continue
		}
		servers = append(servers, protocol.MCPServerStatus{
			Server: server,
			State:  "unavailable",
			Reason: status.Reason,
			Hint:   status.Hint,
		})
	}
	sort.Slice(servers, func(left, right int) bool {
		return servers[left].Server < servers[right].Server
	})
	return protocol.MCPStatus{
		Owner:     co.mcpOwnerID,
		Reconnect: co.mcpReconnect,
		Revision:  revision,
		Pending:   co.mcpPending,
		Servers:   servers,
	}
}

func (d *Daemon) publishMCPStatusLocked(co *conversationOwner) {
	if co == nil || !co.mcpRegistered || co.mode != "project" {
		return
	}
	d.ensureMCPMapsLocked()
	revision := d.mcpRevisions[co.conversationID] + 1
	d.mcpRevisions[co.conversationID] = revision
	d.mcpKnown[co.conversationID] = true
	snapshot := d.mcpSnapshotLocked(co, revision)
	d.hub.sendToConversation(co.conversationID, protocol.MCPStatusMessage(co.conversationID, snapshot))
}

func (d *Daemon) publishMCPClearLocked(conversationID string) {
	d.ensureMCPMapsLocked()
	revision := d.mcpRevisions[conversationID] + 1
	d.mcpRevisions[conversationID] = revision
	d.mcpKnown[conversationID] = true
	snapshot := protocol.MCPStatus{
		Owner:     "",
		Reconnect: false,
		Revision:  revision,
		Servers:   []protocol.MCPServerStatus{},
	}
	d.hub.sendToConversation(conversationID, protocol.MCPStatusMessage(conversationID, snapshot))
}

func (d *Daemon) attachMCPLocked(conversationID string) *protocol.MCPStatus {
	if co := d.owners[conversationID]; co != nil && co.mode == "project" && co.mcpRegistered {
		snapshot := d.mcpSnapshotLocked(co, d.mcpRevisionLocked(conversationID))
		return &snapshot
	}
	if d.mcpKnown[conversationID] {
		snapshot := protocol.MCPStatus{
			Revision: d.mcpRevisionLocked(conversationID),
			Servers:  []protocol.MCPServerStatus{},
		}
		return &snapshot
	}
	return nil
}

func (d *Daemon) setMCPServerStatusLocked(co *conversationOwner, event cake.ServeMCPEvent) bool {
	if !protocol.ValidMCPServerName(event.Server) ||
		(event.State != "deferred" && event.State != "ready" && event.State != "unavailable") {
		return false
	}
	if co.mcpServers == nil {
		co.mcpServers = make(map[string]protocol.MCPServerStatus)
	}
	next := protocol.MCPServerStatus{Server: event.Server, State: event.State}
	if event.State == "unavailable" {
		next.Reason = event.Reason
		next.Hint = event.Hint
	}
	if previous, known := co.mcpServers[event.Server]; known && previous == next {
		return false
	}
	co.mcpServers[event.Server] = next
	return true
}

func (d *Daemon) handleServeMCP(co *conversationOwner, event cake.ServeMCPEvent) {
	var rejectClient *client
	var rejectRequest, rejectCode string
	d.activeMu.Lock()
	if co == nil || co.mcpRetired || co.mode != "project" {
		d.activeMu.Unlock()
		return
	}
	if !co.mcpRegistered {
		if event.Kind == cake.ServeMCPStatus {
			d.setMCPServerStatusLocked(co, event)
		}
		d.activeMu.Unlock()
		return
	}
	if d.owners[co.conversationID] != co {
		d.activeMu.Unlock()
		return
	}
	switch event.Kind {
	case cake.ServeMCPStatus:
		if d.setMCPServerStatusLocked(co, event) {
			d.publishMCPStatusLocked(co)
		}
	case cake.ServeMCPResult:
		if co.mcpPending == "" || co.mcpPending != event.Server {
			d.activeMu.Unlock()
			return
		}
		requestID := co.mcpPendingRequestID
		co.mcpPending = ""
		co.mcpPendingRequestID = ""
		co.mcpPendingClient = nil
		d.setMCPServerStatusLocked(co, event)
		d.publishMCPStatusLocked(co)
		d.rearmOwnerIdleTimerLocked(co)
		status := co.mcpServers[event.Server]
		result := protocol.MCPReconnectResult{
			RequestID: requestID,
			Owner:     co.mcpOwnerID,
			Server:    event.Server,
			State:     status.State,
			Reason:    status.Reason,
			Hint:      status.Hint,
			Revision:  d.mcpRevisionLocked(co.conversationID),
		}
		d.hub.sendToConversation(co.conversationID, protocol.MCPReconnectResultMessage(co.conversationID, result))
	case cake.ServeMCPRejected:
		if co.mcpPending == "" {
			d.activeMu.Unlock()
			return
		}
		rejectClient = co.mcpPendingClient
		rejectRequest = co.mcpPendingRequestID
		co.mcpPending = ""
		co.mcpPendingRequestID = ""
		co.mcpPendingClient = nil
		d.publishMCPStatusLocked(co)
		d.rearmOwnerIdleTimerLocked(co)
		rejectCode = mcpReconnectRejectCode(event.Code)
	}
	d.activeMu.Unlock()
	if rejectClient != nil {
		d.reject(rejectClient, rejectRequest, rejectCode, "")
	}
}

func mcpReconnectRejectCode(code string) string {
	switch code {
	case "unknown_mcp_server", "mcp_server_not_failed", "mcp_reconnect_busy":
		return code
	default:
		return "mcp_reconnect_rejected"
	}
}

func (d *Daemon) newSession(client *client, message protocol.ClientMessage) {
	if message.ConversationID != "" && message.ConversationID != client.conversationID {
		d.reject(client, message.RequestID, "invalid_message", "conversation_id does not match hello")
		return
	}
	d.activeMu.Lock()
	if (d.active != nil && d.active.conversationID == client.conversationID) ||
		(d.replaying && d.replayConversationID == client.conversationID) {
		d.activeMu.Unlock()
		d.reject(client, message.RequestID, "busy", "")
		return
	}
	co := d.owners[client.conversationID]
	if co != nil {
		d.retireOwnerLocked(co)
	}
	d.activeMu.Unlock()
	if co != nil {
		if err := co.owner.Close(true); err != nil {
			log.Printf("retire serve owner for new session: %v", err)
		}
	}
}

func (d *Daemon) mcpReconnect(client *client, message protocol.ClientMessage) {
	if message.ConversationID != "" && message.ConversationID != client.conversationID {
		d.reject(client, message.RequestID, "invalid_message", "conversation_id does not match hello")
		return
	}
	d.activeMu.Lock()
	co := d.owners[client.conversationID]
	rejectCode := ""
	rejectDetail := ""
	var revokedOwner *conversationOwner
	switch {
	case co == nil || co.mode != "project" || co.mcpOwnerID != message.Owner:
		rejectCode = "mcp_status_stale"
	case !co.mcpReconnect:
		rejectCode = "mcp_reconnect_unsupported"
	case !co.owner.Usable():
		rejectCode = "mcp_status_stale"
	case co.mcpPending != "":
		rejectCode = "mcp_reconnect_busy"
	default:
		status, known := co.mcpServers[message.Server]
		if !known {
			rejectCode = "unknown_mcp_server"
		} else if status.State != "unavailable" {
			rejectCode = "mcp_server_not_failed"
		}
	}
	if rejectCode == "" {
		workspace, err := config.LookupWorkspace(d.opts.Root, co.workspace)
		switch {
		case err != nil:
			rejectCode = workspaceErrorCode(err)
			rejectDetail = err.Error()
			revokedOwner = co
		case workspace.Path != co.workspace:
			rejectCode = "workspace_not_allowed"
			rejectDetail = fmt.Sprintf("owner workspace path changed from %s", co.workspace)
			revokedOwner = co
		}
	}
	if rejectCode != "" {
		if revokedOwner != nil {
			d.retireOwnerLocked(revokedOwner)
		}
		d.activeMu.Unlock()
		d.reject(client, message.RequestID, rejectCode, rejectDetail)
		if revokedOwner != nil {
			if err := revokedOwner.owner.Close(false); err != nil {
				log.Printf("retire unauthorized serve owner: %v", err)
			}
		}
		return
	}
	co.mcpPending = message.Server
	co.mcpPendingRequestID = message.RequestID
	co.mcpPendingClient = client
	d.suspendOwnerIdleTimerLocked(co)
	d.publishMCPStatusLocked(co)
	owner := co.owner
	d.activeMu.Unlock()

	if err := owner.WriteMCPReconnect(message.Server); err != nil {
		log.Printf("MCP reconnect request could not be sent to cake serve")
		d.activeMu.Lock()
		var closeOwner *cake.ServeOwner
		if d.owners[client.conversationID] == co && co.mcpPendingRequestID == message.RequestID {
			d.retireOwnerLocked(co)
			closeOwner = co.owner
		}
		d.activeMu.Unlock()
		if closeOwner != nil {
			_ = closeOwner.Close(false)
		}
		d.reject(client, message.RequestID, "mcp_reconnect_failed", "")
	}
}

func (d *Daemon) suspendOwnerIdleTimerLocked(co *conversationOwner) {
	co.idleGen++
	if co.idleTimer != nil {
		co.idleTimer.Stop()
		co.idleTimer = nil
	}
}

func (d *Daemon) armOwnerIdleTimerLocked(co *conversationOwner) {
	timeout := d.opts.OwnerIdleTimeout
	if timeout <= 0 {
		timeout = defaultOwnerIdle
	}
	d.suspendOwnerIdleTimerLocked(co)
	gen := co.idleGen
	co.idleTimer = time.AfterFunc(timeout, func() {
		d.expireIdleOwner(co, gen)
	})
}

func (d *Daemon) rearmOwnerIdleTimerLocked(co *conversationOwner) {
	if co == nil || d.owners[co.conversationID] != co || co.mcpPending != "" {
		return
	}
	if d.active != nil && d.active.conversationID == co.conversationID {
		return
	}
	d.armOwnerIdleTimerLocked(co)
}

func (d *Daemon) expireIdleOwner(co *conversationOwner, gen uint64) {
	d.activeMu.Lock()
	if d.owners[co.conversationID] != co || co.idleGen != gen {
		d.activeMu.Unlock()
		return
	}
	if d.active != nil && d.active.conversationID == co.conversationID {
		d.activeMu.Unlock()
		return
	}
	d.retireOwnerLocked(co)
	d.activeMu.Unlock()
	log.Printf("retiring idle cake serve owner")
	if err := co.owner.Close(true); err != nil {
		log.Printf("retire idle serve owner: %v", err)
	}
}

func (d *Daemon) closeOwners() {
	d.activeMu.Lock()
	owners := make([]*conversationOwner, 0, len(d.owners))
	for _, co := range d.owners {
		d.retireOwnerLocked(co)
		owners = append(owners, co)
	}
	d.owners = make(map[string]*conversationOwner)
	d.activeMu.Unlock()
	for _, co := range owners {
		if err := co.owner.Close(true); err != nil {
			log.Printf("retire serve owner at shutdown: %v", err)
		}
	}
}
