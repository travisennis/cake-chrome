//go:build unix

package daemon

import (
	"context"
	"errors"
	"fmt"
	"log"
	"slices"
	"time"

	"github.com/travisennis/cake-chrome/host/internal/cake"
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
		existing.idleGen++
		if existing.idleTimer != nil {
			existing.idleTimer.Stop()
			existing.idleTimer = nil
		}
		d.activeMu.Unlock()
		return existing
	}
	if existing != nil {
		delete(d.owners, conversationID)
		existing.idleGen++
		if existing.idleTimer != nil {
			existing.idleTimer.Stop()
			existing.idleTimer = nil
		}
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

	owner, err := cake.StartServe(cake.ServeOptions{
		Binary:      d.opts.CakeBin,
		Workspace:   workspace,
		SessionID:   desired,
		ProjectMode: mode == "project",
		Environment: environment,
	})
	if err != nil {
		log.Printf("cake serve could not start; using one-shot: %v", err)
		return nil
	}
	startCtx, cancel := context.WithTimeout(d.ctx, serveStartTimeout)
	ready, err := owner.WaitReady(startCtx)
	cancel()
	if err != nil {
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
	co := &conversationOwner{
		conversationID: conversationID,
		owner:          owner,
		workspace:      workspace,
		mode:           mode,
		environment:    append([]string(nil), environment...),
		sessionID:      ready.SessionID,
	}
	d.activeMu.Lock()
	d.owners[conversationID] = co
	d.activeMu.Unlock()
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
	if wasActive && co != nil && d.owners[co.conversationID] == co {
		d.armOwnerIdleTimerLocked(co)
	}
	d.activeMu.Unlock()
}

func (d *Daemon) dropConversationOwner(co *conversationOwner) {
	d.activeMu.Lock()
	defer d.activeMu.Unlock()
	if d.owners[co.conversationID] == co {
		delete(d.owners, co.conversationID)
	}
	co.idleGen++
	if co.idleTimer != nil {
		co.idleTimer.Stop()
		co.idleTimer = nil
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
		delete(d.owners, client.conversationID)
		co.idleGen++
		if co.idleTimer != nil {
			co.idleTimer.Stop()
			co.idleTimer = nil
		}
	}
	d.activeMu.Unlock()
	if co != nil {
		if err := co.owner.Close(true); err != nil {
			log.Printf("retire serve owner for new session: %v", err)
		}
	}
}

func (d *Daemon) armOwnerIdleTimerLocked(co *conversationOwner) {
	timeout := d.opts.OwnerIdleTimeout
	if timeout <= 0 {
		timeout = defaultOwnerIdle
	}
	co.idleGen++
	gen := co.idleGen
	if co.idleTimer != nil {
		co.idleTimer.Stop()
	}
	co.idleTimer = time.AfterFunc(timeout, func() {
		d.expireIdleOwner(co, gen)
	})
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
	delete(d.owners, co.conversationID)
	co.idleTimer = nil
	co.idleGen++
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
		co.idleGen++
		if co.idleTimer != nil {
			co.idleTimer.Stop()
			co.idleTimer = nil
		}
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
