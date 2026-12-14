//go:build unix

// Package daemon owns Cake children and serves a sequenced event stream over a
// private Unix socket.
package daemon

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"os"
	"os/signal"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/travisennis/cake-chrome/host/internal/cake"
	"github.com/travisennis/cake-chrome/host/internal/config"
	"github.com/travisennis/cake-chrome/host/internal/diagnostics"
	"github.com/travisennis/cake-chrome/host/internal/protocol"
)

const (
	clientBuffer        = 4096
	maxHistory          = 2_000
	maxHistoryBytes     = 8 << 20
	defaultApprovalWait = 45 * time.Second
	maxPendingApprovals = 32
	sessionListTimeout  = 15 * time.Second
)

type Options struct {
	Root            string
	Socket          string
	CakeBin         string
	Version         string
	PageWorkdir     string
	ApprovalTimeout time.Duration
}

type Daemon struct {
	opts      Options
	hub       *hub
	ctx       context.Context
	activeMu  sync.Mutex
	active    *activeTurn
	replaying bool
	wg        sync.WaitGroup
}

type activeTurn struct {
	id            string
	requestID     string
	mode          string
	workspace     string
	approvalToken string
	environment   []string
	mu            sync.Mutex
	turn          *cake.Turn
	stopRequested bool
	approvalMu    sync.Mutex
	approvals     map[string]*pendingApproval
}

type pendingApproval struct {
	id    string
	hook  *client
	event protocol.Event
	timer *time.Timer
}

func (a *activeTurn) setTurn(turn *cake.Turn) {
	a.mu.Lock()
	a.turn = turn
	stop := a.stopRequested
	a.mu.Unlock()
	if stop {
		turn.Stop()
	}
}

func (a *activeTurn) stop() {
	a.mu.Lock()
	a.stopRequested = true
	turn := a.turn
	a.mu.Unlock()
	if turn != nil {
		turn.Stop()
	}
}

func Run(ctx context.Context, opts Options) error {
	if err := config.EnsureRoot(opts.Root); err != nil {
		return err
	}
	socket := opts.Socket
	if socket == "" {
		socket = config.SocketPath(opts.Root)
	}
	opts.Socket = socket
	if opts.Version == "" {
		opts.Version = "dev"
	}
	if opts.ApprovalTimeout <= 0 {
		opts.ApprovalTimeout = defaultApprovalWait
	}
	if opts.CakeBin == "" {
		binary, err := config.ResolveCake()
		if err != nil {
			return err
		}
		opts.CakeBin = binary
	}
	workspace, err := config.EnsurePageWorkspace(opts.Root)
	if err != nil {
		return err
	}
	opts.PageWorkdir = workspace
	lock, err := acquireLock(config.LockPath(opts.Root))
	if err != nil {
		return err
	}
	defer func() { _ = lock.Close() }()
	store, persistedHistory, latestSeq, err := openHistoryStore(opts.Root)
	if err != nil {
		return err
	}
	defer func() { _ = store.close() }()
	if conn, err := net.DialTimeout("unix", socket, 250*time.Millisecond); err == nil {
		_ = conn.Close()
		return errors.New("cake-chrome host is already running")
	}
	state, err := config.NewDaemonState(opts.Version)
	if err != nil {
		return fmt.Errorf("identify host binary: %w", err)
	}
	if err := config.WriteDaemonState(opts.Root, state); err != nil {
		return fmt.Errorf("write daemon state: %w", err)
	}
	defer func() { _ = config.RemoveDaemonState(opts.Root) }()
	_ = os.Remove(socket)
	listener, err := net.Listen("unix", socket)
	if err != nil {
		return err
	}
	if err := os.Chmod(socket, 0o600); err != nil {
		_ = listener.Close()
		_ = os.Remove(socket)
		return err
	}
	if err := writePID(config.PIDPath(opts.Root)); err != nil {
		_ = listener.Close()
		_ = os.Remove(socket)
		return err
	}
	defer func() {
		_ = os.Remove(socket)
		_ = os.Remove(config.PIDPath(opts.Root))
	}()

	ctx, stopSignals := signal.NotifyContext(ctx, os.Interrupt, syscall.SIGTERM)
	defer stopSignals()
	d := &Daemon{opts: opts, ctx: ctx, hub: newHub(opts.Version, store, persistedHistory, latestSeq)}
	d.hub.recoverInterruptedTurn()
	log.Printf("host listening on %s as pid %d", socket, os.Getpid())
	d.wg.Add(1)
	go func() {
		defer d.wg.Done()
		d.accept(listener)
	}()
	<-ctx.Done()
	_ = listener.Close()
	d.shutdown()
	return nil
}

func (d *Daemon) accept(listener net.Listener) {
	for {
		conn, err := listener.Accept()
		if err != nil {
			if errors.Is(err, net.ErrClosed) || d.ctx.Err() != nil {
				return
			}
			log.Printf("accept: %v", err)
			continue
		}
		d.wg.Add(1)
		go func() {
			defer d.wg.Done()
			d.handle(conn)
		}()
	}
}

func (d *Daemon) shutdown() {
	d.activeMu.Lock()
	active := d.active
	d.activeMu.Unlock()
	if active != nil {
		d.resolveAllApprovals(active, protocol.ApprovalDeny, "host shutting down")
		active.stop()
	}
	d.hub.close()
	done := make(chan struct{})
	go func() {
		d.wg.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		log.Printf("shutdown timed out waiting for clients")
	}
}

func (d *Daemon) handle(conn net.Conn) {
	client := &client{
		conn: conn,
		out:  make(chan protocol.ServerMessage, clientBuffer),
	}
	writerDone := make(chan struct{})
	go func() {
		client.write()
		close(writerDone)
	}()
	defer func() {
		d.dropApprovalsForClient(client)
		d.hub.remove(client)
		client.close()
		_ = conn.Close()
		<-writerDone
	}()

	scanner := bufio.NewScanner(conn)
	scanner.Buffer(make([]byte, 64<<10), protocol.MaxSocketLine)
	hello := false
	for scanner.Scan() {
		line := scanner.Bytes()
		if len(line) == 0 {
			continue
		}
		var message protocol.ClientMessage
		if err := json.Unmarshal(line, &message); err != nil {
			client.enqueue(protocol.ErrorMessage("", "invalid_json", err.Error()))
			continue
		}
		if err := message.Validate(); err != nil {
			client.enqueue(protocol.ErrorMessage(message.RequestID, "invalid_message", err.Error()))
			continue
		}
		if !hello {
			if message.Type == "approval.request" {
				d.approvalRequest(client, message)
				hello = true
				continue
			}
			if message.Type != "hello" {
				client.enqueue(protocol.ErrorMessage(message.RequestID, "hello_required", "send hello before any other message"))
				return
			}
			var lastSeq uint64
			if message.LastSeq != nil {
				lastSeq = *message.LastSeq
			}
			if !d.hub.attach(client, lastSeq) {
				return
			}
			hello = true
			d.sendPendingApprovals(client)
			continue
		}
		switch message.Type {
		case "hello":
			client.enqueue(protocol.ErrorMessage("", "already_attached", "this connection already sent hello"))
		case "ping":
			client.enqueue(protocol.Pong(message.RequestID))
		case "workspaces":
			d.workspaces(client, message)
		case "sessions":
			d.sessions(client, message)
		case "diagnostics":
			d.diagnostics(client, message)
		case "replay":
			d.replay(client, message)
		case "prompt":
			d.prompt(client, message)
		case "stop":
			d.stop(client, message)
		case "approval":
			d.approvalDecision(client, message)
		case "approval.request":
			client.enqueue(protocol.ErrorMessage(message.RequestID, "invalid_message", "approval.request is only accepted before hello"))
		}
	}
	if err := scanner.Err(); err != nil && !errors.Is(err, net.ErrClosed) {
		log.Printf("client read: %v", err)
	}
}

func (d *Daemon) prompt(client *client, message protocol.ClientMessage) {
	workspace, mode, err := d.resolveWorkspace(message.Workspace)
	if err != nil {
		client.enqueue(protocol.ErrorMessage(message.RequestID, workspaceErrorCode(err), err.Error()))
		return
	}

	d.activeMu.Lock()
	if d.active != nil || d.replaying {
		d.activeMu.Unlock()
		client.enqueue(protocol.ErrorMessage(message.RequestID, "busy", "a turn or session replay is already running"))
		return
	}
	active := &activeTurn{
		id:        newID("turn"),
		requestID: message.RequestID,
		mode:      mode,
		workspace: workspace,
		approvals: make(map[string]*pendingApproval),
	}
	d.active = active
	d.activeMu.Unlock()

	fail := func(code, text string) {
		d.finish(active)
		client.enqueue(protocol.ErrorMessage(message.RequestID, code, text))
	}
	if mode == "project" {
		if err := projectApprovalHookError(); err != nil {
			fail("approval_unavailable", err.Error())
			return
		}
	}
	environment, err := config.Environment(d.opts.Root)
	if err != nil {
		fail("environment_unavailable", fmt.Sprintf("private environment file: %v; fix or remove %s", err, config.EnvironmentPath(d.opts.Root)))
		return
	}
	if message.SessionID != "" {
		sessions, err := d.workspaceSessions(workspace, environment)
		if err != nil {
			fail("sessions_unavailable", err.Error())
			return
		}
		if !sessionListed(sessions, message.SessionID) {
			fail("session_not_found", "session is not in this workspace")
			return
		}
	}
	active.environment = environment
	if mode == "project" {
		active.approvalToken = newToken()
	}

	d.hub.broadcast(protocol.Event{
		Type:      "turn.accepted",
		TurnID:    active.id,
		RequestID: active.requestID,
		Workspace: workspace,
		Mode:      mode,
	})
	d.wg.Add(1)
	go func() {
		defer d.wg.Done()
		d.runTurn(active, message, workspace)
	}()
}

func (d *Daemon) runTurn(active *activeTurn, message protocol.ClientMessage, workspace string) {
	pages := message.Pages
	if len(pages) == 0 && message.Page != nil {
		pages = []protocol.Page{*message.Page}
	}
	turn, err := cake.Start(d.ctx, cake.Options{
		Binary:          d.opts.CakeBin,
		Workspace:       workspace,
		TurnID:          active.id,
		ResumeSessionID: message.SessionID,
		ProjectMode:     active.mode == "project",
		ApprovalSocket:  d.opts.Socket,
		ApprovalToken:   active.approvalToken,
		ApprovalTimeout: d.opts.ApprovalTimeout,
		Environment:     active.environment,
	}, pages, message.Prompt)
	if err != nil {
		d.finishWithEvents(active, []protocol.Event{{
			Type:   "turn.failed",
			TurnID: active.id,
			Error:  fmt.Sprintf("start cake: %v", err),
		}})
		return
	}
	active.setTurn(turn)
	var terminal []protocol.Event
	result := turn.Wait(func(event protocol.Event) {
		if event.Type == "turn.completed" || event.Type == "turn.failed" {
			terminal = append(terminal, event)
			return
		}
		d.hub.broadcast(event)
	})
	d.resolveAllApprovals(active, protocol.ApprovalDeny, "turn ended")
	if len(terminal) == 0 {
		switch {
		case result.Completed:
		case result.Interrupted:
			terminal = append(terminal, protocol.Event{
				Type:       "turn.completed",
				TurnID:     active.id,
				Subtype:    "interrupted",
				IsError:    true,
				Error:      "stopped by user",
				DurationMS: 0,
			})
		case result.Err != nil:
			text := result.Stderr
			if text == "" {
				text = result.Err.Error()
			} else {
				text = result.Err.Error() + ": " + text
			}
			text = environmentHint(text)
			terminal = append(terminal, protocol.Event{
				Type:   "turn.failed",
				TurnID: active.id,
				Error:  truncate(text, 4_000),
			})
		default:
			terminal = append(terminal, protocol.Event{
				Type:   "turn.failed",
				TurnID: active.id,
				Error:  "cake exited without a task_complete record",
			})
		}
	}
	d.finishWithEvents(active, terminal)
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

func projectApprovalHookError() error {
	status, err := config.ReadApprovalHookStatus()
	switch {
	case err != nil:
		return fmt.Errorf("project mode needs a readable approval hook: %v; run `cake-chrome-host approval install`, then retry", err)
	case !status.Installed:
		return fmt.Errorf("project mode requires the approval hook, but it is not installed in %s; run `cake-chrome-host approval install`", status.Path)
	case !status.MatchesCurrent:
		return fmt.Errorf("the approval hook in %s targets a different host binary; run `cake-chrome-host approval install`, then retry", status.Path)
	default:
		return nil
	}
}

func (d *Daemon) resolveWorkspace(requested string) (string, string, error) {
	if requested == "" {
		return d.opts.PageWorkdir, "page", nil
	}
	workspace, err := config.LookupWorkspace(d.opts.Root, requested)
	if err != nil {
		return "", "", err
	}
	return workspace.Path, "project", nil
}

func (d *Daemon) workspaces(client *client, message protocol.ClientMessage) {
	workspaces, err := config.LoadWorkspaces(d.opts.Root)
	if err != nil {
		client.enqueue(protocol.ErrorMessage(message.RequestID, "workspaces_unavailable", err.Error()))
		return
	}
	client.enqueue(protocol.WorkspacesMessage(message.RequestID, workspaces))
}

func (d *Daemon) sessions(client *client, message protocol.ClientMessage) {
	workspace, mode, err := d.resolveWorkspace(message.Workspace)
	if err != nil {
		client.enqueue(protocol.ErrorMessage(message.RequestID, workspaceErrorCode(err), err.Error()))
		return
	}
	environment, err := config.Environment(d.opts.Root)
	if err != nil {
		client.enqueue(protocol.ErrorMessage(message.RequestID, "environment_unavailable", fmt.Sprintf("private environment file: %v; fix or remove %s", err, config.EnvironmentPath(d.opts.Root))))
		return
	}
	sessions, err := d.workspaceSessions(workspace, environment)
	if err != nil {
		client.enqueue(protocol.ErrorMessage(message.RequestID, "sessions_unavailable", err.Error()))
		return
	}
	client.enqueue(protocol.SessionsMessage(message.RequestID, workspace, mode, sessions))
}

func (d *Daemon) workspaceSessions(workspace string, environment []string) ([]protocol.Session, error) {
	ctx, cancel := context.WithTimeout(d.ctx, sessionListTimeout)
	defer cancel()
	return cake.ListSessions(ctx, cake.Options{
		Binary:      d.opts.CakeBin,
		Workspace:   workspace,
		Environment: environment,
	})
}

func (d *Daemon) diagnostics(client *client, message protocol.ClientMessage) {
	if d.isBusy() {
		client.enqueue(protocol.ErrorMessage(message.RequestID, "busy", "diagnostics wait until Cake is idle"))
		return
	}
	workspace, mode, err := d.resolveWorkspace(message.Workspace)
	if err != nil {
		client.enqueue(protocol.ErrorMessage(message.RequestID, workspaceErrorCode(err), err.Error()))
		return
	}
	environment, err := config.Environment(d.opts.Root)
	if err != nil {
		environment = os.Environ()
	}
	report := diagnostics.Run(d.ctx, diagnostics.Options{
		Root:          d.opts.Root,
		CakeBin:       d.opts.CakeBin,
		Workspace:     workspace,
		Mode:          mode,
		DaemonVersion: d.opts.Version,
		Environment:   environment,
	})
	client.enqueue(protocol.DiagnosticsMessage(message.RequestID, report))
}

func (d *Daemon) replay(client *client, message protocol.ClientMessage) {
	if d.isBusy() {
		client.enqueue(protocol.ErrorMessage(message.RequestID, "busy", "a turn or session replay is already running"))
		return
	}
	workspace, mode, err := d.resolveWorkspace(message.Workspace)
	if err != nil {
		client.enqueue(protocol.ErrorMessage(message.RequestID, workspaceErrorCode(err), err.Error()))
		return
	}
	environment, err := config.Environment(d.opts.Root)
	if err != nil {
		client.enqueue(protocol.ErrorMessage(message.RequestID, "environment_unavailable", fmt.Sprintf("private environment file: %v; fix or remove %s", err, config.EnvironmentPath(d.opts.Root))))
		return
	}
	sessions, err := d.workspaceSessions(workspace, environment)
	if err != nil {
		client.enqueue(protocol.ErrorMessage(message.RequestID, "sessions_unavailable", err.Error()))
		return
	}
	if !sessionListed(sessions, message.SessionID) {
		client.enqueue(protocol.ErrorMessage(message.RequestID, "session_not_found", "session is not in this workspace"))
		return
	}
	if !d.beginReplay() {
		client.enqueue(protocol.ErrorMessage(message.RequestID, "busy", "a turn or session replay is already running"))
		return
	}
	resumeCommand := cake.ResumeCommand(workspace, message.SessionID)
	d.hub.broadcast(protocol.Event{
		Type:          "session.replay.started",
		SessionID:     message.SessionID,
		Workspace:     workspace,
		Mode:          mode,
		ResumeCommand: resumeCommand,
	})
	d.wg.Add(1)
	go func() {
		defer d.wg.Done()
		d.runReplay(message.SessionID, workspace, environment)
	}()
}

func (d *Daemon) runReplay(sessionID, workspace string, environment []string) {
	result := cake.Replay(d.ctx, cake.Options{
		Binary:      d.opts.CakeBin,
		Workspace:   workspace,
		Environment: environment,
	}, sessionID, func(event protocol.Event) {
		d.hub.broadcast(event)
	})
	if d.ctx.Err() != nil {
		d.finishReplay()
		return
	}
	if result.Err != nil {
		text := result.Stderr
		if text == "" {
			text = result.Err.Error()
		} else {
			text = result.Err.Error() + ": " + text
		}
		d.hub.broadcast(protocol.Event{
			Type:      "session.replay.failed",
			SessionID: sessionID,
			Error:     truncate(text, 4_000),
		})
		d.finishReplay()
		return
	}
	d.hub.broadcast(protocol.Event{
		Type:          "session.replay.completed",
		SessionID:     sessionID,
		ResumeCommand: cake.ResumeCommand(workspace, sessionID),
	})
	d.finishReplay()
}

func (d *Daemon) isBusy() bool {
	d.activeMu.Lock()
	defer d.activeMu.Unlock()
	return d.active != nil || d.replaying
}

func (d *Daemon) beginReplay() bool {
	d.activeMu.Lock()
	defer d.activeMu.Unlock()
	if d.active != nil || d.replaying {
		return false
	}
	d.replaying = true
	return true
}

func (d *Daemon) finishReplay() {
	d.activeMu.Lock()
	d.replaying = false
	d.activeMu.Unlock()
}

func sessionListed(sessions []protocol.Session, sessionID string) bool {
	for _, session := range sessions {
		if session.SessionID == sessionID {
			return true
		}
	}
	return false
}

func workspaceErrorCode(err error) string {
	if errors.Is(err, config.ErrWorkspaceAllowlist) {
		return "workspaces_unavailable"
	}
	return "workspace_not_allowed"
}

func (d *Daemon) finish(active *activeTurn) {
	d.finishWithEvents(active, nil)
}

func (d *Daemon) finishWithEvents(active *activeTurn, events []protocol.Event) {
	d.activeMu.Lock()
	if d.active == active {
		d.active = nil
	}
	for _, event := range events {
		d.hub.broadcast(event)
	}
	d.activeMu.Unlock()
}

func (d *Daemon) stop(client *client, message protocol.ClientMessage) {
	d.activeMu.Lock()
	active := d.active
	d.activeMu.Unlock()
	if active == nil {
		client.enqueue(protocol.ErrorMessage(message.RequestID, "no_active_turn", "there is no active turn"))
		return
	}
	if message.TurnID != "" && message.TurnID != active.id {
		client.enqueue(protocol.ErrorMessage(message.RequestID, "turn_mismatch", "turn_id does not name the active turn"))
		return
	}
	if message.RequestID != "" && message.RequestID != active.requestID {
		client.enqueue(protocol.ErrorMessage(message.RequestID, "request_mismatch", "request_id does not name the active turn"))
		return
	}
	d.resolveAllApprovals(active, protocol.ApprovalDeny, "stopped by user")
	active.stop()
}

func (d *Daemon) approvalRequest(client *client, message protocol.ClientMessage) {
	active := d.currentActive()
	if active == nil || active.mode != "project" {
		client.enqueue(protocol.ErrorMessage(message.RequestID, "approval_unavailable", "no project-mode turn is waiting for approval"))
		return
	}
	if message.TurnID != "" && message.TurnID != active.id {
		client.enqueue(protocol.ErrorMessage(message.RequestID, "approval_mismatch", "approval request does not name the active turn"))
		return
	}
	if subtle.ConstantTimeCompare([]byte(message.Token), []byte(active.approvalToken)) != 1 {
		client.enqueue(protocol.ErrorMessage(message.RequestID, "approval_unauthorized", "approval token does not match the active turn"))
		return
	}
	toolName := strings.TrimSpace(message.ToolName)
	if toolName == "" {
		client.enqueue(protocol.ErrorMessage(message.RequestID, "invalid_message", "approval requires a tool name"))
		return
	}
	input := message.ToolInput
	if len(input) > protocol.MaxApprovalInput {
		input = truncate(input, protocol.MaxApprovalInput)
	}
	timeout := d.opts.ApprovalTimeout
	expires := time.Now().Add(timeout)

	active.approvalMu.Lock()
	if len(active.approvals) >= maxPendingApprovals {
		active.approvalMu.Unlock()
		client.enqueue(protocol.ErrorMessage(message.RequestID, "approval_limit", "too many approvals are pending"))
		return
	}
	id := newID("approval")
	event := protocol.Event{
		Type:       "approval.request",
		TurnID:     active.id,
		Workspace:  active.workspace,
		ApprovalID: id,
		CallID:     message.CallID,
		ToolName:   toolName,
		ToolInput:  input,
		ExpiresAt:  expires.UTC().Format(time.RFC3339Nano),
		TimeoutMS:  uint64(timeout.Milliseconds()),
	}
	pending := &pendingApproval{id: id, hook: client, event: event}
	active.approvals[id] = pending
	pending.timer = time.AfterFunc(timeout, func() {
		d.resolveApproval(active, id, protocol.ApprovalTimeout, fmt.Sprintf("approval timed out after %d seconds", int(timeout.Seconds())))
	})
	active.approvalMu.Unlock()

	d.hub.broadcast(event)
}

func (d *Daemon) approvalDecision(client *client, message protocol.ClientMessage) {
	active := d.currentActive()
	if active == nil {
		client.enqueue(protocol.ErrorMessage(message.ApprovalID, "no_active_turn", "there is no active turn"))
		return
	}
	if active.mode != "project" {
		client.enqueue(protocol.ErrorMessage(message.ApprovalID, "approval_unavailable", "page mode does not use approvals"))
		return
	}
	if message.TurnID != "" && message.TurnID != active.id {
		client.enqueue(protocol.ErrorMessage(message.ApprovalID, "approval_mismatch", "approval does not name the active turn"))
		return
	}
	reason := "Approved in Cake Chrome"
	if message.Decision == protocol.ApprovalDeny {
		reason = "Denied in Cake Chrome"
	}
	if !d.resolveApproval(active, message.ApprovalID, message.Decision, reason) {
		client.enqueue(protocol.ErrorMessage(message.ApprovalID, "approval_expired", "approval is no longer pending"))
	}
}

func (d *Daemon) resolveApproval(active *activeTurn, id, decision, reason string) bool {
	active.approvalMu.Lock()
	pending, ok := active.approvals[id]
	if !ok {
		active.approvalMu.Unlock()
		return false
	}
	delete(active.approvals, id)
	if pending.timer != nil {
		pending.timer.Stop()
	}
	active.approvalMu.Unlock()

	responseDecision := decision
	if decision == protocol.ApprovalTimeout {
		responseDecision = protocol.ApprovalDeny
	}
	pending.hook.enqueue(protocol.ApprovalResponseMessage(id, responseDecision, reason))
	d.hub.broadcast(protocol.Event{
		Type:       "approval.resolved",
		TurnID:     active.id,
		ApprovalID: id,
		Decision:   decision,
		Reason:     reason,
	})
	return true
}

func (d *Daemon) resolveAllApprovals(active *activeTurn, decision, reason string) {
	for _, id := range active.pendingIDs() {
		d.resolveApproval(active, id, decision, reason)
	}
}

func (d *Daemon) dropApprovalsForClient(client *client) {
	active := d.currentActive()
	if active == nil {
		return
	}
	active.approvalMu.Lock()
	var ids []string
	for id, pending := range active.approvals {
		if pending.hook == client {
			ids = append(ids, id)
		}
	}
	active.approvalMu.Unlock()
	for _, id := range ids {
		d.resolveApproval(active, id, protocol.ApprovalDeny, "approval hook disconnected")
	}
}

func (d *Daemon) sendPendingApprovals(client *client) {
	active := d.currentActive()
	if active == nil || active.mode != "project" {
		return
	}
	active.approvalMu.Lock()
	defer active.approvalMu.Unlock()
	events := active.pendingEventsLocked()
	if len(events) != 0 {
		client.enqueue(protocol.ApprovalPendingMessage(events))
	}
}

func (d *Daemon) currentActive() *activeTurn {
	d.activeMu.Lock()
	defer d.activeMu.Unlock()
	return d.active
}

func (a *activeTurn) pendingIDs() []string {
	a.approvalMu.Lock()
	defer a.approvalMu.Unlock()
	ids := make([]string, 0, len(a.approvals))
	for id := range a.approvals {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return ids
}

func (a *activeTurn) pendingEventsLocked() []protocol.Event {
	ids := make([]string, 0, len(a.approvals))
	for id := range a.approvals {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	events := make([]protocol.Event, 0, len(ids))
	for _, id := range ids {
		events = append(events, a.approvals[id].event)
	}
	return events
}

type client struct {
	conn   net.Conn
	out    chan protocol.ServerMessage
	mu     sync.Mutex
	closed bool
}

func (c *client) enqueue(message protocol.ServerMessage) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return false
	}
	select {
	case c.out <- message:
		return true
	default:
		return false
	}
}

func (c *client) close() {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	c.closed = true
	close(c.out)
	c.mu.Unlock()
	_ = c.conn.Close()
}

func (c *client) write() {
	encoder := json.NewEncoder(c.conn)
	for message := range c.out {
		if err := encoder.Encode(message); err != nil {
			_ = c.conn.Close()
			return
		}
	}
}

type hub struct {
	mu           sync.Mutex
	version      string
	clients      map[*client]struct{}
	history      []protocol.ServerMessage
	historyBytes int
	nextSeq      uint64
	store        *historyStore
}

func newHub(version string, store *historyStore, history []protocol.ServerMessage, latestSeq uint64) *hub {
	h := &hub{
		version: version,
		clients: make(map[*client]struct{}),
		history: append([]protocol.ServerMessage(nil), history...),
		nextSeq: latestSeq,
		store:   store,
	}
	for _, message := range h.history {
		h.historyBytes += messageSize(message)
	}
	return h
}

func (h *hub) recoverInterruptedTurn() {
	event := interruptedOperation(h.history)
	if event == nil {
		return
	}
	log.Printf("history: closing unfinished %s after a host restart", event.Type)
	h.broadcast(*event)
}

func (h *hub) attach(client *client, lastSeq uint64) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	latest := h.nextSeq
	hello := protocol.Hello(h.version)
	hello.LatestSeq = &latest
	if !client.enqueue(hello) {
		return false
	}
	oldest := h.oldest()
	if lastSeq > latest {
		if !client.enqueue(protocol.ResetMessage(oldest, latest, "sequence_ahead")) {
			return false
		}
		lastSeq = 0
	} else if latest > 0 && len(h.history) == 0 {
		if !client.enqueue(protocol.ResetMessage(latest+1, latest, "history_expired")) {
			return false
		}
		lastSeq = latest
	} else if oldest > 0 && lastSeq+1 < oldest {
		if !client.enqueue(protocol.ResetMessage(oldest, latest, "history_expired")) {
			return false
		}
		lastSeq = oldest - 1
	}
	for _, message := range h.history {
		if message.Seq > lastSeq && !client.enqueue(message) {
			return false
		}
	}
	h.clients[client] = struct{}{}
	return true
}

func (h *hub) remove(client *client) {
	h.mu.Lock()
	delete(h.clients, client)
	h.mu.Unlock()
}

func (h *hub) broadcast(event protocol.Event) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.nextSeq++
	message := protocol.EventMessage(h.nextSeq, event)
	h.history = append(h.history, message)
	h.historyBytes += messageSize(message)
	for len(h.history) > maxHistory || h.historyBytes > maxHistoryBytes {
		h.historyBytes -= messageSize(h.history[0])
		h.history = h.history[1:]
	}
	if h.store != nil {
		if err := h.store.append(message); err != nil {
			log.Printf("history: persist event %d: %v", message.Seq, err)
		}
		if err := h.store.compactIfNeeded(h.history); err != nil {
			log.Printf("history: compact: %v", err)
		}
	}
	for client := range h.clients {
		if !client.enqueue(message) {
			client.close()
			delete(h.clients, client)
		}
	}
}

func (h *hub) close() {
	h.mu.Lock()
	defer h.mu.Unlock()
	for client := range h.clients {
		client.close()
		delete(h.clients, client)
	}
}

func (h *hub) oldest() uint64 {
	if len(h.history) == 0 {
		return 0
	}
	return h.history[0].Seq
}

func messageSize(message protocol.ServerMessage) int {
	raw, err := json.Marshal(message)
	if err != nil {
		return 0
	}
	return len(raw)
}

func acquireLock(path string) (*os.File, error) {
	file, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		_ = file.Close()
		return nil, errors.New("cake-chrome host is already running")
	}
	return file, nil
}

func writePID(path string) error {
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, []byte(strconv.Itoa(os.Getpid())), 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func newID(prefix string) string {
	var raw [8]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return fmt.Sprintf("%s-%d", prefix, time.Now().UnixNano())
	}
	return prefix + "-" + hex.EncodeToString(raw[:])
}

func newToken() string {
	var raw [32]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return newID("token") + "-" + strconv.FormatInt(time.Now().UnixNano(), 36)
	}
	return hex.EncodeToString(raw[:])
}

func truncate(value string, limit int) string {
	const suffix = "\n[truncated]"
	if len(value) <= limit {
		return value
	}
	if limit <= len(suffix) {
		return value[:limit]
	}
	cut := limit - len(suffix)
	for cut > 0 && !utf8.RuneStart(value[cut]) {
		cut--
	}
	return value[:cut] + suffix
}
