package cake

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/travisennis/cake-chrome/host/internal/protocol"
)

const (
	ServeLineLimit     = 64 << 20
	serveFrameBuffer   = 256
	ServeShutdownGrace = 2 * time.Second
	serveInterruptWait = 3 * time.Second
	serveReaderGrace   = time.Second
)

var (
	ErrServeUnsupported  = errors.New("cake serve is not supported")
	ErrServeIncompatible = errors.New("cake serve ready frame is incompatible")
)

type ServeOptions struct {
	Binary      string
	Workspace   string
	SessionID   string
	ProjectMode bool
	Environment []string
	MCPHandler  func(ServeMCPEvent)
}

type ServeMCPEventKind string

const (
	ServeMCPStatus   ServeMCPEventKind = "status"
	ServeMCPResult   ServeMCPEventKind = "result"
	ServeMCPRejected ServeMCPEventKind = "rejected"
)

type ServeMCPEvent struct {
	Kind   ServeMCPEventKind
	Server string
	State  string
	Reason string
	Hint   string
	Code   string
}

type ServeReady struct {
	Type      string
	Protocol  string
	Version   int
	SessionID string
	Resumed   bool
	Cwd       string
	Features  []string
}

func (r ServeReady) HasFeature(name string) bool {
	return slices.Contains(r.Features, name)
}

type ServeOutcome struct {
	Accepted      bool
	Started       bool
	Completed     bool
	Cancelled     bool
	CancelReason  string
	Rejected      bool
	RejectCode    string
	RejectMessage string
	Err           error
	Stderr        string
	ExitCode      int
}

type ServeOwner struct {
	opts ServeOptions

	cmd        *exec.Cmd
	stdin      *os.File
	stdout     *os.File
	stderrFile *os.File
	stderr     tailBuffer

	lines      chan []byte
	stopReader chan struct{}
	stopOnce   sync.Once
	readerDone chan struct{}
	stderrDone chan struct{}
	finished   chan struct{}
	done       chan struct{}
	doneOnce   sync.Once

	readMu  sync.Mutex
	readErr error
	waitMu  sync.Mutex
	waitErr error
	exit    int

	writeMu  sync.Mutex
	promptMu sync.Mutex
	promptNo uint64

	closeMu sync.Mutex
	closed  bool

	healthy atomic.Bool
	ready   ServeReady

	mcpHandler func(ServeMCPEvent)
}

func ServeArguments(projectMode bool, sessionID string) []string {
	if sessionID == "" {
		sessionID = "new"
	}
	args := []string{"serve", "--session", sessionID, "--stdio"}
	if !projectMode {
		args = append(args, "--no-tools", "--no-skills", "--no-project-config")
	}
	return args
}

func StartServe(opts ServeOptions) (*ServeOwner, error) {
	if opts.Binary == "" {
		opts.Binary = "cake"
	}
	if opts.SessionID == "" {
		opts.SessionID = "new"
	}
	cmd := exec.Command(opts.Binary, ServeArguments(opts.ProjectMode, opts.SessionID)...)
	cmd.Dir = opts.Workspace
	environment := opts.Environment
	if environment == nil {
		environment = os.Environ()
	}
	cmd.Env = withoutLegacyApproval(environment)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}

	stdinR, stdinW, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	stdoutR, stdoutW, err := os.Pipe()
	if err != nil {
		_ = stdinR.Close()
		_ = stdinW.Close()
		return nil, err
	}
	stderrR, stderrW, err := os.Pipe()
	if err != nil {
		_ = stdinR.Close()
		_ = stdinW.Close()
		_ = stdoutR.Close()
		_ = stdoutW.Close()
		return nil, err
	}
	cmd.Stdin = stdinR
	cmd.Stdout = stdoutW
	cmd.Stderr = stderrW
	if err := cmd.Start(); err != nil {
		for _, file := range []*os.File{stdinR, stdinW, stdoutR, stdoutW, stderrR, stderrW} {
			_ = file.Close()
		}
		return nil, err
	}
	_ = stdinR.Close()
	_ = stdoutW.Close()
	_ = stderrW.Close()

	owner := &ServeOwner{
		opts:       opts,
		cmd:        cmd,
		stdin:      stdinW,
		stdout:     stdoutR,
		stderrFile: stderrR,
		stderr:     tailBuffer{limit: stderrLimit},
		lines:      make(chan []byte, serveFrameBuffer),
		stopReader: make(chan struct{}),
		readerDone: make(chan struct{}),
		stderrDone: make(chan struct{}),
		finished:   make(chan struct{}),
		done:       make(chan struct{}),
		mcpHandler: opts.MCPHandler,
	}
	go owner.readLoop()
	go owner.readStderr()
	go owner.waitLoop()
	return owner, nil
}

func (o *ServeOwner) readLoop() {
	defer o.markDone()
	defer close(o.readerDone)
	defer close(o.lines)
	scanner := bufio.NewScanner(o.stdout)
	scanner.Buffer(make([]byte, 64<<10), ServeLineLimit)
	for scanner.Scan() {
		line := bytes.TrimSpace(scanner.Bytes())
		if len(line) == 0 {
			continue
		}
		copied := append([]byte(nil), line...)
		if o.handleMCPLine(copied) {
			continue
		}
		select {
		case o.lines <- copied:
		case <-o.stopReader:
			return
		}
	}
	if err := scanner.Err(); err != nil {
		if errors.Is(err, bufio.ErrTooLong) {
			o.setReadErr(fmt.Errorf("cake serve line exceeds %d MiB limit", ServeLineLimit>>20))
		} else {
			o.setReadErr(fmt.Errorf("read cake serve stream: %w", err))
		}
	}
}

func (o *ServeOwner) readStderr() {
	defer close(o.stderrDone)
	_, _ = io.Copy(&o.stderr, o.stderrFile)
}

func (o *ServeOwner) waitLoop() {
	defer o.markDone()
	err := o.cmd.Wait()
	code := 0
	if err != nil {
		code = -1
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			code = exitErr.ExitCode()
		}
	}
	o.waitMu.Lock()
	o.waitErr = err
	o.exit = code
	o.waitMu.Unlock()
	if o.cmd.Process != nil {
		_ = syscall.Kill(-o.cmd.Process.Pid, syscall.SIGKILL)
	}
	close(o.finished)
}

func (o *ServeOwner) setReadErr(err error) {
	o.readMu.Lock()
	if o.readErr == nil {
		o.readErr = err
	}
	o.readMu.Unlock()
}

// handleMCPLine consumes never-sequenced serve MCP control frames before they
// can reach a prompt consumer. The callback is optional for standalone owners.
func (o *ServeOwner) handleMCPLine(raw []byte) bool {
	var head struct {
		Type string `json:"type"`
	}
	if err := json.Unmarshal(raw, &head); err != nil {
		return false
	}
	switch head.Type {
	case "mcp_server_status", "mcp_reconnect_result":
		var frame serveFrame
		if err := json.Unmarshal(raw, &frame); err != nil {
			log.Printf("cake serve diagnostic: ignored malformed %s frame", head.Type)
			return true
		}
		event, ok := decodeServeMCPControl(head.Type, frame)
		if !ok {
			log.Printf("cake serve diagnostic: ignored invalid %s frame", head.Type)
			return true
		}
		if o.mcpHandler != nil {
			o.mcpHandler(event)
		}
		return true
	case "serve_error":
		var frame serveFrame
		if err := json.Unmarshal(raw, &frame); err != nil {
			return false
		}
		if frame.Fatal || !isMCPReconnectError(frame) {
			return false
		}
		if o.mcpHandler != nil {
			o.mcpHandler(ServeMCPEvent{
				Kind: ServeMCPRejected,
				Code: safeMCPReason(frame.Code),
			})
		}
		return true
	default:
		return false
	}
}

func decodeServeMCPControl(typeName string, frame serveFrame) (ServeMCPEvent, bool) {
	if !protocol.ValidMCPServerName(frame.Server) || !validMCPState(frame.State) {
		return ServeMCPEvent{}, false
	}
	event := ServeMCPEvent{
		Kind:   ServeMCPStatus,
		Server: frame.Server,
		State:  frame.State,
	}
	if typeName == "mcp_reconnect_result" {
		event.Kind = ServeMCPResult
	}
	if frame.State == "unavailable" {
		event.Reason = safeMCPReason(frame.Reason)
		event.Hint = boundedMCPHint(frame.Hint)
	}
	return event, true
}

func validMCPState(value string) bool {
	return value == "deferred" || value == "ready" || value == "unavailable"
}

func safeMCPReason(value string) string {
	if len(value) == 0 || len(value) > protocol.MaxMCPReason {
		return ""
	}
	for index := 0; index < len(value); index++ {
		char := value[index]
		if (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') ||
			(char >= '0' && char <= '9') || char == '_' || char == '-' {
			continue
		}
		return ""
	}
	return value
}

func boundedMCPHint(value string) string {
	runes := []rune(value)
	if len(runes) <= protocol.MaxMCPHint {
		return value
	}
	return string(runes[:protocol.MaxMCPHint])
}

func isMCPReconnectError(frame serveFrame) bool {
	if frame.RequestType == "mcp_reconnect" {
		return true
	}
	switch frame.Code {
	case "unknown_mcp_server", "mcp_server_not_failed", "mcp_reconnect_busy":
		return true
	}
	return false
}

func (o *ServeOwner) ReadErr() error {
	o.readMu.Lock()
	defer o.readMu.Unlock()
	return o.readErr
}

func (o *ServeOwner) exited() bool {
	select {
	case <-o.finished:
		return true
	default:
		return false
	}
}

func (o *ServeOwner) ExitCode() int {
	o.waitMu.Lock()
	defer o.waitMu.Unlock()
	return o.exit
}

func (o *ServeOwner) WaitErr() error {
	o.waitMu.Lock()
	defer o.waitMu.Unlock()
	return o.waitErr
}

func (o *ServeOwner) Stderr() string {
	return o.stderr.String()
}

// Done is closed when the owner process exits or its stdout stream ends.
func (o *ServeOwner) Done() <-chan struct{} {
	return o.done
}

func (o *ServeOwner) markDone() {
	o.doneOnce.Do(func() {
		close(o.done)
	})
}

func (o *ServeOwner) Usable() bool {
	o.closeMu.Lock()
	closed := o.closed
	o.closeMu.Unlock()
	select {
	case <-o.done:
		return false
	default:
	}
	return !closed && o.healthy.Load() && !o.exited() && o.ReadErr() == nil
}

func (o *ServeOwner) Ready() ServeReady {
	return o.ready
}

func (o *ServeOwner) SessionID() string {
	return o.ready.SessionID
}

func (o *ServeOwner) Features() []string {
	return append([]string(nil), o.ready.Features...)
}

func (o *ServeOwner) NextPromptID() string {
	o.promptMu.Lock()
	defer o.promptMu.Unlock()
	o.promptNo++
	return fmt.Sprintf("p%d", o.promptNo)
}

func (o *ServeOwner) writeJSON(value any) error {
	raw, err := json.Marshal(value)
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	o.writeMu.Lock()
	defer o.writeMu.Unlock()
	o.closeMu.Lock()
	closed := o.closed
	o.closeMu.Unlock()
	if closed {
		return errors.New("cake serve owner is closed")
	}
	for len(raw) > 0 {
		n, err := o.stdin.Write(raw)
		if err != nil {
			return err
		}
		if n <= 0 {
			return io.ErrShortWrite
		}
		raw = raw[n:]
	}
	return nil
}

func (o *ServeOwner) WritePrompt(promptID, content string) error {
	if promptID == "" || len(promptID) > 128 {
		return errors.New("invalid serve prompt id")
	}
	if err := o.writeJSON(map[string]any{
		"type":    "prompt",
		"id":      promptID,
		"content": content,
	}); err != nil {
		o.healthy.Store(false)
		return fmt.Errorf("send cake prompt: %w", err)
	}
	return nil
}

func (o *ServeOwner) Interrupt() error {
	if err := o.writeJSON(map[string]any{
		"type":       "interrupt",
		"keep_queue": false,
	}); err != nil {
		o.healthy.Store(false)
		return fmt.Errorf("interrupt cake serve: %w", err)
	}
	return nil
}

func (o *ServeOwner) WriteMCPReconnect(server string) error {
	if !protocol.ValidMCPServerName(server) {
		return errors.New("invalid MCP server name")
	}
	if err := o.writeJSON(map[string]any{
		"type":   "mcp_reconnect",
		"server": server,
	}); err != nil {
		o.healthy.Store(false)
		return fmt.Errorf("send cake mcp_reconnect: %w", err)
	}
	return nil
}

func (o *ServeOwner) WaitReady(ctx context.Context) (ServeReady, error) {
	for {
		select {
		case <-ctx.Done():
			return ServeReady{}, ctx.Err()
		case raw, ok := <-o.lines:
			if !ok {
				return ServeReady{}, o.startupEndedError()
			}
			var head struct {
				Type string `json:"type"`
			}
			if err := json.Unmarshal(raw, &head); err != nil {
				return ServeReady{}, fmt.Errorf("%w: malformed serve frame before ready", ErrServeIncompatible)
			}
			switch head.Type {
			case "ready":
				var frame serveFrame
				if err := json.Unmarshal(raw, &frame); err != nil {
					return ServeReady{}, fmt.Errorf("%w: malformed ready frame", ErrServeIncompatible)
				}
				ready, err := validateServeReady(frame, o.opts)
				if err != nil {
					return ServeReady{}, fmt.Errorf("%w: %v", ErrServeIncompatible, err)
				}
				o.ready = ready
				o.healthy.Store(true)
				return ready, nil
			case "serve_error":
				var frame serveFrame
				if err := json.Unmarshal(raw, &frame); err != nil {
					continue
				}
				if frame.Fatal {
					return ServeReady{}, fmt.Errorf("cake serve startup failed (%s): %s", boundedText(frame.Code, 64), boundedText(frame.Message, 512))
				}
				log.Printf("cake serve nonfatal startup error: %s", boundedText(frame.Code, 64))
			case "mcp_server_status", "mcp_reconnect_result":
				continue
			default:
				if isServeControlType(head.Type) {
					return ServeReady{}, fmt.Errorf("%w: unexpected %s before ready", ErrServeIncompatible, boundedText(head.Type, 64))
				}
			}
		}
	}
}

func (o *ServeOwner) startupEndedError() error {
	o.waitFor(o.finished, 500*time.Millisecond)
	select {
	case <-o.stderrDone:
	case <-time.After(100 * time.Millisecond):
	}
	stderr := strings.TrimSpace(o.stderr.String())
	if serveUnsupportedError(stderr) {
		return fmt.Errorf("%w: %s", ErrServeUnsupported, boundedText(stderr, 512))
	}
	if err := o.ReadErr(); err != nil {
		return err
	}
	if o.exited() {
		if stderr != "" {
			return fmt.Errorf("cake serve exited before ready (exit %d): %s", o.ExitCode(), boundedText(stderr, 512))
		}
		return fmt.Errorf("cake serve exited before ready (exit %d)", o.ExitCode())
	}
	return errors.New("cake serve closed stdout before ready")
}

func (o *ServeOwner) streamEndedError(stage string) error {
	o.waitFor(o.finished, 500*time.Millisecond)
	if err := o.ReadErr(); err != nil {
		return err
	}
	if o.exited() {
		return fmt.Errorf("cake serve exited before %s (exit %d)", stage, o.ExitCode())
	}
	return fmt.Errorf("cake serve closed stdout before %s", stage)
}

func (o *ServeOwner) waitFor(done <-chan struct{}, timeout time.Duration) bool {
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-done:
		return true
	case <-timer.C:
		return false
	}
}

func validateServeReady(frame serveFrame, opts ServeOptions) (ServeReady, error) {
	if frame.Type != "ready" {
		return ServeReady{}, fmt.Errorf("expected ready frame, got %q", boundedText(frame.Type, 64))
	}
	if frame.Protocol != "cake-serve" {
		return ServeReady{}, fmt.Errorf("unsupported serve protocol %q", boundedText(frame.Protocol, 64))
	}
	if frame.Version != 1 {
		return ServeReady{}, fmt.Errorf("unsupported serve protocol version %d", frame.Version)
	}
	if frame.SessionID == "" {
		return ServeReady{}, errors.New("ready frame missing session_id")
	}
	if frame.Features == nil {
		return ServeReady{}, errors.New("ready frame missing features")
	}
	if frame.Cwd == "" {
		return ServeReady{}, errors.New("ready frame missing cwd")
	}
	if !sameDirectory(frame.Cwd, opts.Workspace) {
		return ServeReady{}, errors.New("ready frame cwd does not match the workspace")
	}
	features := append([]string(nil), (*frame.Features)...)
	if !slices.Contains(features, "prompt_cancelled") {
		return ServeReady{}, errors.New("ready frame does not advertise required feature prompt_cancelled")
	}
	requested := opts.SessionID
	if requested == "" {
		requested = "new"
	}
	if requested == "new" {
		if frame.Resumed {
			return ServeReady{}, errors.New("ready frame resumed a session for a fresh conversation")
		}
	} else {
		if !frame.Resumed {
			return ServeReady{}, errors.New("ready frame did not resume the requested session")
		}
		if frame.SessionID != requested {
			return ServeReady{}, errors.New("ready frame session_id does not match the requested session")
		}
	}
	return ServeReady{
		Type:      frame.Type,
		Protocol:  frame.Protocol,
		Version:   frame.Version,
		SessionID: frame.SessionID,
		Resumed:   frame.Resumed,
		Cwd:       frame.Cwd,
		Features:  features,
	}, nil
}

func sameDirectory(left, right string) bool {
	normalize := func(path string) string {
		if absolute, err := filepath.Abs(path); err == nil {
			path = absolute
		}
		if resolved, err := filepath.EvalSymlinks(path); err == nil {
			return resolved
		}
		return filepath.Clean(path)
	}
	return normalize(left) == normalize(right)
}

func serveUnsupportedError(stderr string) bool {
	text := strings.ToLower(stderr)
	for _, marker := range []string{
		"unrecognized subcommand",
		"unknown subcommand",
		"no such subcommand",
		"invalid subcommand",
		"unexpected argument",
		"unknown argument",
	} {
		if strings.Contains(text, marker) {
			return true
		}
	}
	return false
}

func (o *ServeOwner) RunPrompt(ctx context.Context, turnID, content string, emit func(protocol.Event)) ServeOutcome {
	promptID := o.NextPromptID()
	if err := o.WritePrompt(promptID, content); err != nil {
		return ServeOutcome{Err: err, Stderr: o.Stderr(), ExitCode: o.ExitCode()}
	}
	return o.AwaitPrompt(ctx, promptID, turnID, emit)
}

func (o *ServeOwner) AwaitPrompt(ctx context.Context, promptID, turnID string, emit func(protocol.Event)) ServeOutcome {
	outcome := ServeOutcome{}
	projector := newProjector(turnID, o.opts.Workspace)
	settle := func() {
		for _, event := range projector.settleCompaction() {
			emit(event)
		}
	}
	fail := func(err error) ServeOutcome {
		settle()
		outcome.Err = err
		outcome.Stderr = o.Stderr()
		outcome.ExitCode = o.ExitCode()
		return outcome
	}

	accepted := false
	started := false
	completed := false
	cancelled := false
	taskID := ""
	var interruptSent atomic.Bool
	sendInterrupt := func() {
		if interruptSent.CompareAndSwap(false, true) {
			if err := o.Interrupt(); err != nil {
				o.healthy.Store(false)
			}
		}
	}
	ctxDone := ctx.Done()
	var cancelTimer *time.Timer
	var cancelC <-chan time.Time
	defer func() {
		if cancelTimer != nil {
			cancelTimer.Stop()
		}
	}()

	for {
		select {
		case <-ctxDone:
			ctxDone = nil
			sendInterrupt()
			cancelTimer = time.NewTimer(serveInterruptWait)
			cancelC = cancelTimer.C
		case <-cancelC:
			o.healthy.Store(false)
			if outcome.Err == nil {
				outcome.Err = ctx.Err()
				if outcome.Err == nil {
					outcome.Err = errors.New("cake serve did not settle after interrupt")
				}
			}
			return fail(outcome.Err)
		case raw, ok := <-o.lines:
			if !ok {
				o.healthy.Store(false)
				err := o.streamEndedError("task_complete")
				if completed || cancelled {
					outcome.Err = err
					outcome.Stderr = o.Stderr()
					outcome.ExitCode = o.ExitCode()
					return outcome
				}
				return fail(err)
			}
			var head struct {
				Type string `json:"type"`
			}
			if err := json.Unmarshal(raw, &head); err != nil {
				log.Printf("cake serve diagnostic: ignored a malformed frame")
				continue
			}
			if isServeControlType(head.Type) {
				var frame serveFrame
				if err := json.Unmarshal(raw, &frame); err != nil {
					log.Printf("cake serve diagnostic: ignored malformed %s frame", boundedText(head.Type, 64))
					continue
				}
				switch head.Type {
				case "ready":
					o.healthy.Store(false)
					if outcome.Err == nil {
						outcome.Err = errors.New("cake serve sent duplicate ready")
					}
					return fail(outcome.Err)
				case "prompt_accepted", "queued":
					if frame.ID == promptID {
						accepted = true
						outcome.Accepted = true
					}
				case "prompt_cancelled":
					if frame.ID == promptID {
						cancelled = true
						outcome.Cancelled = true
						outcome.CancelReason = frame.Reason
					}
				case "serve_error":
					if frame.Fatal {
						o.healthy.Store(false)
						detail := fmt.Sprintf("cake serve failed (%s): %s", boundedText(frame.Code, 64), boundedText(frame.Message, 512))
						if outcome.Err == nil {
							outcome.Err = errors.New(detail)
						}
						return fail(outcome.Err)
					}
					matches := frame.PromptID == promptID || (frame.PromptID == "" && !accepted && !started)
					if matches && !accepted && !started && !completed && !cancelled {
						settle()
						outcome.Rejected = true
						outcome.RejectCode = frame.Code
						outcome.RejectMessage = frame.Message
						return outcome
					}
					log.Printf("cake serve nonfatal error: %s", boundedText(frame.Code, 64))
				case "mcp_server_status", "mcp_reconnect_result":
					continue
				case "idle":
					if completed || cancelled {
						if completed {
							outcome.Completed = true
						}
						outcome.Accepted = accepted || outcome.Accepted
						return outcome
					}
					if accepted {
						o.healthy.Store(false)
						if outcome.Err == nil {
							outcome.Err = errors.New("cake serve returned idle without task_complete")
						}
						return fail(outcome.Err)
					}
					o.healthy.Store(false)
					if outcome.Err == nil {
						outcome.Err = errors.New("cake serve returned idle before accepting the prompt")
					}
					return fail(outcome.Err)
				}
				continue
			}

			diagnoseStreamRecord(schemaDefLive, raw)
			var record cakeRecord
			if err := json.Unmarshal(raw, &record); err != nil {
				log.Printf("cake serve diagnostic: ignored undecodable stream record")
				continue
			}
			if record.Type == "task_start" {
				if record.PromptID == "" || record.PromptID != promptID {
					o.healthy.Store(false)
					if outcome.Err == nil {
						outcome.Err = errors.New("cake serve task_start prompt_id does not match the outstanding prompt")
					}
					return fail(outcome.Err)
				}
				if taskID != "" && record.TaskID != "" && record.TaskID != taskID {
					o.healthy.Store(false)
					if outcome.Err == nil {
						outcome.Err = errors.New("cake serve task_start task id changed")
					}
					return fail(outcome.Err)
				}
				accepted = true
				started = true
				taskID = record.TaskID
				outcome.Accepted = true
				outcome.Started = true
			}
			if record.Type == "task_complete" {
				if taskID != "" && record.TaskID != "" && record.TaskID != taskID {
					o.healthy.Store(false)
					if outcome.Err == nil {
						outcome.Err = errors.New("cake serve task_complete task id does not match task_start")
					}
					return fail(outcome.Err)
				}
				completed = true
				outcome.Completed = true
			}
			for _, event := range projector.events(record) {
				emit(event)
			}
		}
	}
}

func (o *ServeOwner) Close(graceful bool) error {
	o.closeMu.Lock()
	if o.closed {
		o.closeMu.Unlock()
		return nil
	}
	o.closed = true
	o.closeMu.Unlock()
	o.healthy.Store(false)
	o.stopOnce.Do(func() { close(o.stopReader) })

	if !o.exited() {
		if graceful {
			_ = o.writeShutdown()
		}
		_ = o.stdin.Close()
		if !o.waitFor(o.finished, ServeShutdownGrace) {
			o.signal(syscall.SIGTERM)
			if !o.waitFor(o.finished, ServeShutdownGrace) {
				o.signal(syscall.SIGKILL)
				o.waitFor(o.finished, serveReaderGrace)
			}
		}
	} else {
		_ = o.stdin.Close()
	}
	select {
	case <-o.readerDone:
	case <-time.After(serveReaderGrace):
		_ = o.stdout.Close()
		<-o.readerDone
	}
	_ = o.stdout.Close()
	select {
	case <-o.stderrDone:
	case <-time.After(100 * time.Millisecond):
		_ = o.stderrFile.Close()
		<-o.stderrDone
	}
	_ = o.stderrFile.Close()
	return nil
}

func (o *ServeOwner) writeShutdown() error {
	o.writeMu.Lock()
	defer o.writeMu.Unlock()
	raw := []byte("{\"type\":\"shutdown\"}\n")
	for len(raw) > 0 {
		n, err := o.stdin.Write(raw)
		if err != nil {
			return err
		}
		if n <= 0 {
			return io.ErrShortWrite
		}
		raw = raw[n:]
	}
	return nil
}

func (o *ServeOwner) signal(signal syscall.Signal) {
	if o.cmd == nil || o.cmd.Process == nil {
		return
	}
	_ = syscall.Kill(-o.cmd.Process.Pid, signal)
}

type serveFrame struct {
	Type        string    `json:"type"`
	Protocol    string    `json:"protocol"`
	Version     int       `json:"version"`
	SessionID   string    `json:"session_id"`
	Resumed     bool      `json:"resumed"`
	Cwd         string    `json:"cwd"`
	Features    *[]string `json:"features"`
	ID          string    `json:"id"`
	PromptID    string    `json:"prompt_id"`
	Code        string    `json:"code"`
	Message     string    `json:"message"`
	Fatal       bool      `json:"fatal"`
	Reason      string    `json:"reason"`
	Outcome     string    `json:"outcome"`
	LastTaskID  string    `json:"last_task_id"`
	Server      string    `json:"server"`
	State       string    `json:"state"`
	Hint        string    `json:"hint"`
	RequestType string    `json:"request_type"`
}

var serveControlTypes = map[string]bool{
	"ready":                true,
	"prompt_accepted":      true,
	"queued":               true,
	"idle":                 true,
	"prompt_cancelled":     true,
	"serve_error":          true,
	"mcp_server_status":    true,
	"mcp_reconnect_result": true,
}

func isServeControlType(typeName string) bool {
	return serveControlTypes[typeName]
}

func boundedText(value string, limit int) string {
	if len(value) <= limit {
		return value
	}
	if limit <= 0 {
		return ""
	}
	return value[:limit]
}
