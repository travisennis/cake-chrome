//go:build unix

// Package daemon owns Cake children and serves a sequenced event stream over a
// private Unix socket.
package daemon

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"os"
	"os/signal"
	"strconv"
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
	clientBuffer       = 4096
	maxHistory         = 2_000
	maxHistoryBytes    = 8 << 20
	sessionListTimeout = 15 * time.Second
	defaultOwnerIdle   = 10 * time.Minute
	serveStartTimeout  = 60 * time.Second
)

type Options struct {
	Root             string
	Socket           string
	CakeBin          string
	Version          string
	PageWorkdir      string
	OwnerIdleTimeout time.Duration
}

type Daemon struct {
	opts                 Options
	hub                  *hub
	ctx                  context.Context
	activeMu             sync.Mutex
	active               *activeTurn
	replaying            bool
	replayConversationID string
	replayRequestID      string
	replaySessionID      string
	replayWorkspace      string
	replayMode           string
	replayResumeCommand  string
	owners               map[string]*conversationOwner
	serveDisabled        bool
	mcpRevisions         map[string]uint64
	mcpKnown             map[string]bool
	wg                   sync.WaitGroup
	ownerWG              sync.WaitGroup
}

type activeTurn struct {
	id             string
	requestID      string
	conversationID string
	mode           string
	workspace      string
	environment    []string
	accepted       bool
	sessionID      string
	mu             sync.Mutex
	turn           *cake.Turn
	owner          *cake.ServeOwner
	promptSent     bool
	stopRequested  bool
	interruptOnce  sync.Once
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
	owner := a.owner
	promptSent := a.promptSent
	a.mu.Unlock()
	if turn != nil {
		turn.Stop()
	}
	if owner != nil && promptSent {
		a.requestOwnerInterrupt(owner)
	}
}

func (a *activeTurn) requestOwnerInterrupt(owner *cake.ServeOwner) {
	a.interruptOnce.Do(func() {
		if err := owner.Interrupt(); err != nil {
			log.Printf("turn %s: interrupt cake serve: %v", a.id, err)
		}
	})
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
	d := &Daemon{
		opts:         opts,
		ctx:          ctx,
		hub:          newHub(opts.Version, store, persistedHistory, latestSeq),
		owners:       make(map[string]*conversationOwner),
		mcpRevisions: make(map[string]uint64),
		mcpKnown:     make(map[string]bool),
	}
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
	d.closeOwners()
	d.ownerWG.Wait()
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
			d.reject(client, "", "invalid_json", err.Error())
			continue
		}
		if err := message.Validate(); err != nil {
			d.reject(client, message.RequestID, "invalid_message", err.Error())
			continue
		}
		if !hello {
			if message.Type != "hello" {
				d.reject(client, message.RequestID, "hello_required", "")
				return
			}
			var lastSeq uint64
			if message.LastSeq != nil {
				lastSeq = *message.LastSeq
			}
			client.conversationID = message.ConversationID
			if !d.attach(client, lastSeq) {
				return
			}
			hello = true
			continue
		}
		switch message.Type {
		case "hello":
			d.reject(client, "", "already_attached", "")
		case "ping":
			client.enqueue(protocol.Pong(message.RequestID))
		case "workspaces":
			d.workspaces(client, message)
		case "sessions":
			d.sessions(client, message)
		case "diagnostics":
			d.diagnostics(client, message)
		case "new_session":
			d.newSession(client, message)
		case "mcp_reconnect":
			d.mcpReconnect(client, message)
		case "replay":
			d.replay(client, message)
		case "prompt":
			d.prompt(client, message)
		case "stop":
			d.stop(client, message)
		}
	}
	if err := scanner.Err(); err != nil && !errors.Is(err, net.ErrClosed) {
		log.Printf("client read: %v", err)
	}
}

func (d *Daemon) prompt(client *client, message protocol.ClientMessage) {
	if message.ConversationID != "" && message.ConversationID != client.conversationID {
		d.reject(client, message.RequestID, "invalid_message", "conversation_id does not match hello")
		return
	}
	workspace, mode, err := d.resolveWorkspace(message.Workspace)
	if err != nil {
		d.reject(client, message.RequestID, workspaceErrorCode(err), err.Error())
		return
	}
	if err := message.ValidatePromptMode(mode == "project"); err != nil {
		d.reject(client, message.RequestID, "invalid_message", err.Error())
		return
	}

	d.activeMu.Lock()
	if d.active != nil || d.replaying {
		d.activeMu.Unlock()
		d.reject(client, message.RequestID, "busy", "")
		return
	}
	active := &activeTurn{
		id:             newID("turn"),
		requestID:      message.RequestID,
		conversationID: client.conversationID,
		mode:           mode,
		workspace:      workspace,
	}
	d.active = active
	d.activeMu.Unlock()

	fail := func(code, detail string) {
		d.finish(active)
		d.reject(client, message.RequestID, code, detail)
	}
	environment, err := config.Environment(d.opts.Root)
	if err != nil {
		fail("environment_unavailable", err.Error())
		return
	}
	if message.SessionID != "" {
		sessions, err := d.workspaceSessions(workspace, environment)
		if err != nil {
			fail("sessions_unavailable", err.Error())
			return
		}
		if !sessionListed(sessions, message.SessionID) {
			fail("session_not_found", "")
			return
		}
	}
	active.environment = environment

	owner := d.prepareServeOwner(client.conversationID, workspace, mode, message.SessionID, environment)

	d.activeMu.Lock()
	active.accepted = true
	d.hub.broadcast(protocol.Event{
		Type:           "turn.accepted",
		ConversationID: active.conversationID,
		TurnID:         active.id,
		RequestID:      active.requestID,
		Prompt:         message.Prompt,
		Workspace:      workspace,
		Mode:           mode,
	})
	d.hub.notifyOtherConversations(active.conversationID, true)
	d.activeMu.Unlock()
	d.wg.Add(1)
	if owner != nil {
		go func() {
			defer d.wg.Done()
			d.runServeTurn(active, owner, message, workspace)
		}()
		return
	}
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
		Environment:     active.environment,
	}, pages, message.Prompt)
	if err != nil {
		detail := fmt.Sprintf("start cake: %v", err)
		log.Printf("turn %s: %s", active.id, environmentHint(detail))
		safe := eventErrorStart
		if missingCredential(detail) {
			safe = eventErrorCredentialMissing
		}
		d.finishWithEvents(active, []protocol.Event{{
			Type:   "turn.failed",
			TurnID: active.id,
			Error:  safe,
		}})
		return
	}
	active.setTurn(turn)
	var terminal []protocol.Event
	result := turn.Wait(func(event protocol.Event) {
		event = sanitizeEvent(event)
		event.ConversationID = active.conversationID
		if event.Type == "turn.completed" || event.Type == "turn.failed" {
			terminal = append(terminal, event)
			return
		}
		if event.Type == "turn.started" {
			d.activeMu.Lock()
			if d.active == active {
				active.sessionID = event.SessionID
			}
			d.hub.broadcast(event)
			d.activeMu.Unlock()
			return
		}
		d.hub.broadcast(event)
	})
	if len(terminal) == 0 {
		switch {
		case result.Completed:
		case result.Interrupted:
			terminal = append(terminal, protocol.Event{
				Type:       "turn.completed",
				TurnID:     active.id,
				Subtype:    "interrupted",
				IsError:    true,
				Error:      eventErrorStopped,
				DurationMS: 0,
			})
		case result.Err != nil:
			detail := resultFailureText(result.Err, result.Stderr)
			log.Printf("turn %s: %s", active.id, environmentHint(detail))
			safe := eventErrorFailed
			if missingCredential(detail) {
				safe = eventErrorCredentialMissing
			}
			terminal = append(terminal, protocol.Event{
				Type:   "turn.failed",
				TurnID: active.id,
				Error:  safe,
			})
		default:
			detail := result.Stderr
			if detail == "" {
				detail = "cake exited without a task_complete record"
			}
			log.Printf("turn %s: %s", active.id, environmentHint(detail))
			safe := eventErrorFailed
			if missingCredential(detail) {
				safe = eventErrorCredentialMissing
			}
			terminal = append(terminal, protocol.Event{
				Type:   "turn.failed",
				TurnID: active.id,
				Error:  safe,
			})
		}
	}
	d.finishWithEvents(active, terminal)
}

func resultFailureText(err error, stderr string) string {
	if stderr == "" {
		return err.Error()
	}
	return err.Error() + ": " + stderr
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
		d.reject(client, message.RequestID, "workspaces_unavailable", err.Error())
		return
	}
	client.enqueue(protocol.WorkspacesMessage(message.RequestID, workspaces))
}

func (d *Daemon) sessions(client *client, message protocol.ClientMessage) {
	workspace, mode, err := d.resolveWorkspace(message.Workspace)
	if err != nil {
		d.reject(client, message.RequestID, workspaceErrorCode(err), err.Error())
		return
	}
	environment, err := config.Environment(d.opts.Root)
	if err != nil {
		d.reject(client, message.RequestID, "environment_unavailable", err.Error())
		return
	}
	sessions, err := d.workspaceSessions(workspace, environment)
	if err != nil {
		d.reject(client, message.RequestID, "sessions_unavailable", err.Error())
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
		d.reject(client, message.RequestID, "busy", "diagnostics wait until Cake is idle")
		return
	}
	workspace, mode, err := d.resolveWorkspace(message.Workspace)
	if err != nil {
		d.reject(client, message.RequestID, workspaceErrorCode(err), err.Error())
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
	if message.ConversationID != "" && message.ConversationID != client.conversationID {
		d.reject(client, message.RequestID, "invalid_message", "conversation_id does not match hello")
		return
	}
	if d.isBusy() {
		d.reject(client, message.RequestID, "busy", "")
		return
	}
	workspace, mode, err := d.resolveWorkspace(message.Workspace)
	if err != nil {
		d.reject(client, message.RequestID, workspaceErrorCode(err), err.Error())
		return
	}
	environment, err := config.Environment(d.opts.Root)
	if err != nil {
		d.reject(client, message.RequestID, "environment_unavailable", err.Error())
		return
	}
	sessions, err := d.workspaceSessions(workspace, environment)
	if err != nil {
		d.reject(client, message.RequestID, "sessions_unavailable", err.Error())
		return
	}
	if !sessionListed(sessions, message.SessionID) {
		d.reject(client, message.RequestID, "session_not_found", "")
		return
	}
	if !d.beginReplay(message.RequestID, message.SessionID, workspace, mode, cake.ResumeCommand(workspace, message.SessionID), client.conversationID) {
		d.reject(client, message.RequestID, "busy", "")
		return
	}
	d.wg.Add(1)
	go func() {
		defer d.wg.Done()
		d.runReplay(client.conversationID, message.SessionID, workspace, environment)
	}()
}

func (d *Daemon) runReplay(conversationID, sessionID, workspace string, environment []string) {
	result := cake.Replay(d.ctx, cake.Options{
		Binary:      d.opts.CakeBin,
		Workspace:   workspace,
		Environment: environment,
	}, sessionID, func(event protocol.Event) {
		event = sanitizeEvent(event)
		event.ConversationID = conversationID
		d.hub.broadcast(event)
	})
	if d.ctx.Err() != nil {
		d.finishReplay(nil)
		return
	}
	if result.Err != nil {
		detail := resultFailureText(result.Err, result.Stderr)
		log.Printf("replay %s: %s", sessionID, environmentHint(detail))
		safe := eventErrorReplay
		if missingCredential(detail) {
			safe = eventErrorCredentialMissing
		}
		d.finishReplay(&protocol.Event{
			Type:      "session.replay.failed",
			SessionID: sessionID,
			Error:     safe,
		})
		return
	}
	d.finishReplay(&protocol.Event{
		Type:          "session.replay.completed",
		SessionID:     sessionID,
		ResumeCommand: cake.ResumeCommand(workspace, sessionID),
	})
}

func (d *Daemon) isBusy() bool {
	d.activeMu.Lock()
	defer d.activeMu.Unlock()
	return d.active != nil || d.replaying
}

func (d *Daemon) beginReplay(requestID, sessionID, workspace, mode, resumeCommand, conversationID string) bool {
	d.activeMu.Lock()
	defer d.activeMu.Unlock()
	if d.active != nil || d.replaying {
		return false
	}
	d.replaying = true
	d.replayConversationID = conversationID
	d.replayRequestID = requestID
	d.replaySessionID = sessionID
	d.replayWorkspace = workspace
	d.replayMode = mode
	d.replayResumeCommand = resumeCommand
	d.hub.broadcast(protocol.Event{
		Type:           "session.replay.started",
		ConversationID: conversationID,
		SessionID:      sessionID,
		Workspace:      workspace,
		Mode:           mode,
		ResumeCommand:  resumeCommand,
	})
	d.hub.notifyOtherConversations(conversationID, true)
	return true
}

func (d *Daemon) finishReplay(terminal *protocol.Event) {
	d.activeMu.Lock()
	wasReplaying := d.replaying
	conversationID := d.replayConversationID
	d.replaying = false
	d.replayConversationID = ""
	d.replayRequestID = ""
	d.replaySessionID = ""
	d.replayWorkspace = ""
	d.replayMode = ""
	d.replayResumeCommand = ""
	if terminal != nil {
		if terminal.ConversationID == "" {
			terminal.ConversationID = conversationID
		}
		d.hub.broadcast(sanitizeEvent(*terminal))
	}
	if wasReplaying {
		d.hub.notifyOtherConversations(conversationID, false)
	}
	d.activeMu.Unlock()
}

func (d *Daemon) attach(client *client, lastSeq uint64) bool {
	d.activeMu.Lock()
	defer d.activeMu.Unlock()
	return d.hub.attachWithMCP(
		client,
		lastSeq,
		d.operationSnapshotLocked(client.conversationID),
		d.attachMCPLocked(client.conversationID),
	)
}

// operationSnapshotLocked reports the active operation to a reconnecting
// client. The caller holds activeMu; hub.attach takes hub.mu inside, preserving
// the activeMu -> hub.mu order used by finishWithEvents so a terminal event
// lands either in replay or after the state message, never between them.
func (d *Daemon) operationSnapshotLocked(conversationID string) protocol.OperationSnapshot {
	if d.active != nil && d.active.accepted {
		if d.active.conversationID == conversationID {
			return protocol.OperationSnapshot{
				Kind:           protocol.OperationTurn,
				ConversationID: d.active.conversationID,
				TurnID:         d.active.id,
				RequestID:      d.active.requestID,
				Workspace:      d.active.workspace,
				Mode:           d.active.mode,
				SessionID:      d.active.sessionID,
			}
		}
		return otherConversationBusySnapshot()
	}
	if d.replaying {
		if d.replayConversationID == conversationID {
			return protocol.OperationSnapshot{
				Kind:           protocol.OperationReplay,
				ConversationID: d.replayConversationID,
				RequestID:      d.replayRequestID,
				SessionID:      d.replaySessionID,
				Workspace:      d.replayWorkspace,
				Mode:           d.replayMode,
				ResumeCommand:  d.replayResumeCommand,
			}
		}
		return otherConversationBusySnapshot()
	}
	if owner := d.owners[conversationID]; owner != nil {
		return protocol.OperationSnapshot{
			Kind:           protocol.OperationIdle,
			ConversationID: owner.conversationID,
			Workspace:      owner.workspace,
			Mode:           owner.mode,
			SessionID:      owner.sessionID,
		}
	}
	return protocol.OperationSnapshot{Kind: protocol.OperationIdle}
}

func otherConversationBusySnapshot() protocol.OperationSnapshot {
	return protocol.OperationSnapshot{
		Kind:       protocol.OperationIdle,
		Busy:       true,
		BusyReason: protocol.BusyReasonOtherConversation,
	}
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
	d.activeMu.Unlock()
}

func (d *Daemon) stop(client *client, message protocol.ClientMessage) {
	if message.ConversationID != "" && message.ConversationID != client.conversationID {
		d.reject(client, message.RequestID, "invalid_message", "conversation_id does not match hello")
		return
	}
	d.activeMu.Lock()
	active := d.active
	d.activeMu.Unlock()
	if active == nil {
		d.reject(client, message.RequestID, "no_active_turn", "")
		return
	}
	if active.conversationID != client.conversationID {
		d.reject(client, message.RequestID, "turn_mismatch", "conversation mismatch")
		return
	}
	if message.TurnID != "" && message.TurnID != active.id {
		d.reject(client, message.RequestID, "turn_mismatch", "")
		return
	}
	if message.RequestID != "" && message.RequestID != active.requestID {
		d.reject(client, message.RequestID, "request_mismatch", "")
		return
	}
	active.stop()
}

type client struct {
	conn           net.Conn
	out            chan protocol.ServerMessage
	mu             sync.Mutex
	closed         bool
	conversationID string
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

func (h *hub) attach(client *client, lastSeq uint64, operation protocol.OperationSnapshot) bool {
	return h.attachWithMCP(client, lastSeq, operation, nil)
}

func (h *hub) attachWithMCP(client *client, lastSeq uint64, operation protocol.OperationSnapshot, mcp *protocol.MCPStatus) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	latest := h.nextSeq
	hello := protocol.Hello(h.version)
	hello.LatestSeq = &latest
	if !client.enqueue(hello) {
		return false
	}
	oldest := h.oldest()
	scoped := client.conversationID != ""
	if lastSeq > latest {
		if !client.enqueue(protocol.ResetMessage(oldest, latest, "sequence_ahead")) {
			return false
		}
		lastSeq = 0
	} else if latest > 0 && len(h.history) == 0 {
		if !scoped || lastSeq > 0 {
			if !client.enqueue(protocol.ResetMessage(latest+1, latest, "history_expired")) {
				return false
			}
			lastSeq = latest
		}
	} else if oldest > 0 && lastSeq+1 < oldest {
		if !scoped || lastSeq > 0 {
			if !client.enqueue(protocol.ResetMessage(oldest, latest, "history_expired")) {
				return false
			}
			lastSeq = oldest - 1
		}
	}
	for _, message := range h.history {
		if message.Seq <= lastSeq {
			continue
		}
		if message.Event == nil || message.Event.ConversationID != client.conversationID {
			continue
		}
		if !client.enqueue(message) {
			return false
		}
	}
	state := protocol.StateMessage(latest, operation)
	state.MCP = mcp
	if !client.enqueue(state) {
		return false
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
	event = sanitizeEvent(event)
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
		if client.conversationID != event.ConversationID {
			continue
		}
		if !client.enqueue(message) {
			client.close()
			delete(h.clients, client)
		}
	}
}

// notifyOtherConversations tells connections outside the owning conversation
// that the single shared operation started or finished. The snapshot is idle
// for those clients so they never show Stop or an active turn they do not own.
func (h *hub) sendToConversation(conversationID string, message protocol.ServerMessage) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for client := range h.clients {
		if client.conversationID != conversationID {
			continue
		}
		if !client.enqueue(message) {
			client.close()
			delete(h.clients, client)
		}
	}
}

func (h *hub) notifyOtherConversations(conversationID string, busy bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	operation := protocol.OperationSnapshot{Kind: protocol.OperationIdle}
	if busy {
		operation.Busy = true
		operation.BusyReason = protocol.BusyReasonOtherConversation
	}
	message := protocol.StateMessage(h.nextSeq, operation)
	for client := range h.clients {
		if client.conversationID == conversationID {
			continue
		}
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
