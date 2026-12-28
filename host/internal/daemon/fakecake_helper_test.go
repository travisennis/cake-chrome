//go:build unix

package daemon

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"regexp"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const (
	fakeCakeHelperEnv   = "CAKE_CHROME_FAKE_CAKE_HELPER"
	fakeCakeLegacyEnv   = "CAKE_CHROME_FAKE_CAKE_LEGACY"
	fakeCakeSelfEnv     = "CAKE_CHROME_FAKE_CAKE_SELF"
	fakeCakeHelperLimit = 64 << 20
)

var fakeCakeUUID = regexp.MustCompile(`[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}`)

func TestMain(m *testing.M) {
	if os.Getenv(fakeCakeHelperEnv) == "1" {
		os.Exit(runFakeCakeHelper())
	}
	os.Exit(m.Run())
}

func runFakeCakeHelper() int {
	legacy := os.Getenv(fakeCakeLegacyEnv)
	if legacy == "" {
		fmt.Fprintln(os.Stderr, "fake cake helper is missing its legacy script")
		return 2
	}
	args := os.Args[1:]
	if !slices.Contains(args, "serve") {
		return runLegacyDirect(legacy, args)
	}
	return runServeHelper(legacy, args)
}

func cleanHelperEnvironment() []string {
	env := os.Environ()
	filtered := make([]string, 0, len(env))
	for _, entry := range env {
		name := entry
		if index := strings.IndexByte(entry, '='); index >= 0 {
			name = entry[:index]
		}
		if strings.HasPrefix(name, "CAKE_CHROME_FAKE_CAKE_") {
			continue
		}
		filtered = append(filtered, entry)
	}
	return filtered
}

func runLegacyDirect(legacy string, args []string) int {
	cmd := exec.Command(legacy, args...)
	cmd.Env = cleanHelperEnvironment()
	cmd.Stdin = os.Stdin
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	err := cmd.Run()
	if err == nil {
		return 0
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		if code := exitErr.ExitCode(); code >= 0 {
			return code
		}
		return 1
	}
	fmt.Fprintf(os.Stderr, "fake cake helper: %v\n", err)
	return 127
}

type helperFrame struct {
	Type      string `json:"type"`
	ID        string `json:"id"`
	Content   string `json:"content"`
	KeepQueue bool   `json:"keep_queue"`
	Server    string `json:"server"`
}

type helperResult struct {
	exitCode    int
	sawComplete bool
	subtype     string
	isError     bool
	taskID      string
	spawnErr    error
	interrupted bool
}

type helperTask struct {
	done        chan helperResult
	mu          sync.Mutex
	cmd         *exec.Cmd
	interrupted atomic.Bool
}

func (task *helperTask) interrupt() {
	task.interrupted.Store(true)
	task.mu.Lock()
	cmd := task.cmd
	task.mu.Unlock()
	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Signal(os.Interrupt)
	}
}

type helperWriter struct {
	mu sync.Mutex
}

func (w *helperWriter) raw(line []byte) {
	w.mu.Lock()
	defer w.mu.Unlock()
	_, _ = os.Stdout.Write(line)
	if len(line) == 0 || line[len(line)-1] != '\n' {
		_, _ = os.Stdout.Write([]byte{'\n'})
	}
}

func (w *helperWriter) value(value any) {
	raw, err := json.Marshal(value)
	if err != nil {
		return
	}
	w.raw(raw)
}

func (w *helperWriter) object(record map[string]json.RawMessage) {
	raw, err := json.Marshal(record)
	if err != nil {
		return
	}
	w.raw(raw)
}

func firstUUIDInFile(path string) string {
	raw, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return fakeCakeUUID.FindString(string(raw))
}

func logServeEvent(format string, args ...any) {
	path := os.Getenv("CAKE_CHROME_TEST_SERVE_LOG")
	if path == "" {
		return
	}
	file, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return
	}
	_, _ = fmt.Fprintf(file, format+"\n", args...)
	_ = file.Close()
}

func watchServeControl(path string, action func()) {
	if path == "" {
		return
	}
	go func() {
		for {
			if _, err := os.Stat(path); err == nil {
				action()
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
	}()
}

func runServeHelper(legacy string, args []string) int {
	sessionArg := "new"
	for index, arg := range args {
		if arg == "--session" && index+1 < len(args) {
			sessionArg = args[index+1]
		}
	}
	pageMode := slices.Contains(args, "--no-tools")
	resumed := sessionArg != "" && sessionArg != "new"
	readyID := sessionArg
	if !resumed {
		if override := os.Getenv("CAKE_CHROME_TEST_SERVE_SESSION_ID"); override != "" {
			readyID = override
		} else if found := firstUUIDInFile(legacy); found != "" {
			readyID = found
		} else {
			readyID = "11111111-1111-4111-8111-111111111111"
		}
	}
	cwd, err := os.Getwd()
	if err != nil {
		fmt.Fprintf(os.Stderr, "fake cake helper: %v\n", err)
		return 1
	}
	logServeEvent("start %s %s", sessionArg, readyID)
	defer logServeEvent("exit")
	writer := &helperWriter{}
	watchServeControl(os.Getenv("CAKE_CHROME_TEST_SERVE_DIE"), func() {
		logServeEvent("exit")
		os.Exit(3)
	})
	watchServeControl(os.Getenv("CAKE_CHROME_TEST_SERVE_STDOUT_LOSS"), func() {
		_ = os.Stdout.Close()
	})
	features := []string{"prompt_queue", "keep_queue", "prompt_cancelled", "image_attachments"}
	if os.Getenv("CAKE_CHROME_TEST_MCP_NO_RECONNECT") != "1" {
		features = append(features, "mcp_reconnect")
	}
	writer.value(map[string]any{
		"type":       "ready",
		"protocol":   "cake-serve",
		"version":    1,
		"session_id": readyID,
		"resumed":    resumed,
		"cwd":        cwd,
		"features":   features,
	})
	mcpMode := os.Getenv("CAKE_CHROME_TEST_MCP")
	emitInitialMCP(writer, mcpMode)
	xapiAttempts := 0

	frames := make(chan helperFrame, 16)
	go func() {
		defer close(frames)
		scanner := bufio.NewScanner(os.Stdin)
		scanner.Buffer(make([]byte, 64<<10), fakeCakeHelperLimit)
		for scanner.Scan() {
			line := bytes.TrimSpace(scanner.Bytes())
			if len(line) == 0 {
				continue
			}
			var frame helperFrame
			if err := json.Unmarshal(line, &frame); err != nil {
				continue
			}
			frames <- frame
		}
	}()

	var task *helperTask
	promptCount := 0
	for {
		if task == nil {
			frame, ok := <-frames
			if !ok {
				return 0
			}
			switch frame.Type {
			case "prompt":
				logServeEvent("prompt %s", frame.ID)
				writer.value(map[string]any{"type": "prompt_accepted", "id": frame.ID})
				task = startHelperTask(legacy, frame.ID, frame.Content, writer, pageMode, resumed, promptCount, readyID)
				promptCount++
			case "mcp_reconnect":
				logServeEvent("mcp_reconnect %s", frame.Server)
				handleMCPReconnect(writer, mcpMode, frame.Server, &xapiAttempts)
			case "shutdown":
				logServeEvent("shutdown")
				return 0
			}
			continue
		}
		select {
		case frame, ok := <-frames:
			if !ok {
				task.interrupt()
				select {
				case <-task.done:
				case <-time.After(time.Second):
				}
				return 0
			}
			switch frame.Type {
			case "interrupt":
				logServeEvent("interrupt")
				task.interrupt()
			case "mcp_reconnect":
				logServeEvent("mcp_reconnect %s", frame.Server)
				handleMCPReconnect(writer, mcpMode, frame.Server, &xapiAttempts)
			case "shutdown":
				task.interrupt()
				select {
				case result := <-task.done:
					_ = result
					if !result.sawComplete {
						// Let the host observe the interrupted task if the
						// script produced nothing terminal, then shut down.
						return 0
					}
					emitHelperIdle(writer, result)
				case <-time.After(time.Second):
				}
				return 0
			}
		case result := <-task.done:
			task = nil
			if result.spawnErr != nil {
				fmt.Fprintf(os.Stderr, "fake cake helper: %v\n", result.spawnErr)
				return 1
			}
			if !result.sawComplete {
				if result.exitCode != 0 {
					return result.exitCode
				}
				return 0
			}
			emitHelperIdle(writer, result)
		}
	}
}

func emitInitialMCP(writer *helperWriter, mode string) {
	switch mode {
	case "status":
		writer.value(map[string]any{"type": "mcp_server_status", "server": "ok", "state": "ready"})
		writer.value(map[string]any{"type": "mcp_server_status", "server": "lazy", "state": "deferred"})
		status := map[string]any{
			"type":   "mcp_server_status",
			"server": "xapi",
			"state":  "unavailable",
			"reason": "initialize_timeout",
			"hint":   "Run xurl auth login",
		}
		writer.value(status)
		writer.value(status)
	case "retry":
		writer.value(map[string]any{
			"type":   "mcp_server_status",
			"server": "xapi",
			"state":  "unavailable",
			"reason": "initialize_timeout",
			"hint":   "Run xurl auth login",
		})
		writer.value(map[string]any{
			"type":   "mcp_server_status",
			"server": "reject",
			"state":  "unavailable",
			"reason": "spawn_failed",
			"hint":   "Repair it externally.",
		})
	case "sanitize":
		writer.value(map[string]any{
			"type":   "mcp_server_status",
			"server": "bad server",
			"state":  "unavailable",
			"reason": "initialize_timeout",
		})
		writer.value(map[string]any{
			"type":   "mcp_server_status",
			"server": "alpha",
			"state":  "unavailable",
			"reason": "raw stderr TOPSECRET",
			"hint":   strings.Repeat("é", 201),
		})
	case "gated":
		writer.value(map[string]any{
			"type":   "mcp_server_status",
			"server": "xapi",
			"state":  "unavailable",
			"reason": "initialize_timeout",
			"hint":   "Run xurl auth login",
		})
	}
}

func handleMCPReconnect(writer *helperWriter, mode, server string, xapiAttempts *int) {
	if server == "reject" {
		writer.value(map[string]any{
			"type":         "serve_error",
			"code":         "unknown_mcp_server",
			"message":      "raw stderr TOPSECRET",
			"fatal":        false,
			"request_type": "mcp_reconnect",
		})
		return
	}
	if mode == "gated" && server == "xapi" {
		go func() {
			waitForMCPRelease()
			writer.value(map[string]any{"type": "mcp_server_status", "server": "xapi", "state": "ready"})
			writer.value(map[string]any{"type": "mcp_reconnect_result", "server": "xapi", "state": "ready"})
		}()
		return
	}
	if mode == "retry" && server == "xapi" {
		*xapiAttempts = *xapiAttempts + 1
		if *xapiAttempts == 1 {
			writer.value(map[string]any{
				"type":   "mcp_reconnect_result",
				"server": "xapi",
				"state":  "unavailable",
				"reason": "initialize_timeout",
				"hint":   "Run xurl auth login",
			})
			return
		}
		writer.value(map[string]any{"type": "mcp_server_status", "server": "xapi", "state": "ready"})
		writer.value(map[string]any{"type": "mcp_reconnect_result", "server": "xapi", "state": "ready"})
		return
	}
	if server == "xapi" {
		writer.value(map[string]any{"type": "mcp_server_status", "server": "xapi", "state": "ready"})
		writer.value(map[string]any{"type": "mcp_reconnect_result", "server": "xapi", "state": "ready"})
		return
	}
	writer.value(map[string]any{
		"type":   "mcp_reconnect_result",
		"server": server,
		"state":  "unavailable",
		"reason": "spawn_failed",
	})
}

func waitForMCPRelease() {
	path := os.Getenv("CAKE_CHROME_TEST_MCP_RELEASE")
	if path == "" {
		return
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(path); err == nil {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func emitHelperIdle(writer *helperWriter, result helperResult) {
	outcome := "success"
	if result.subtype == "interrupted" {
		outcome = "interrupted"
	} else if result.isError || (result.subtype != "" && result.subtype != "success") {
		outcome = "error"
	}
	message := map[string]any{"type": "idle", "outcome": outcome}
	if result.taskID != "" {
		message["last_task_id"] = result.taskID
	}
	writer.value(message)
}

func startHelperTask(legacy, promptID, content string, writer *helperWriter, pageMode, resumed bool, promptCount int, sessionID string) *helperTask {
	task := &helperTask{done: make(chan helperResult, 1)}
	args := []string{"--output-format", "stream-json", "--fail-on-error"}
	if pageMode {
		args = append(args, "--no-tools", "--no-skills", "--no-project-config")
	}
	if resumed || promptCount > 0 {
		args = append(args, "--resume", sessionID)
	}
	args = append(args, "-")
	cmd := exec.Command(legacy, args...)
	cmd.Env = cleanHelperEnvironment()
	cmd.Stdin = strings.NewReader(content)
	cmd.Stderr = os.Stderr
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		task.done <- helperResult{spawnErr: err}
		return task
	}
	if err := cmd.Start(); err != nil {
		task.done <- helperResult{spawnErr: err}
		return task
	}
	task.mu.Lock()
	task.cmd = cmd
	task.mu.Unlock()
	go func() {
		result := helperResult{}
		scanner := bufio.NewScanner(stdout)
		scanner.Buffer(make([]byte, 64<<10), fakeCakeHelperLimit)
		for scanner.Scan() {
			line := bytes.TrimSpace(scanner.Bytes())
			if len(line) == 0 {
				continue
			}
			var record map[string]json.RawMessage
			if err := json.Unmarshal(line, &record); err != nil {
				writer.raw(line)
				continue
			}
			var recordType string
			_ = json.Unmarshal(record["type"], &recordType)
			switch recordType {
			case "task_start":
				if _, exists := record["prompt_id"]; !exists {
					encodedID, _ := json.Marshal(promptID)
					record["prompt_id"] = encodedID
				}
				if result.taskID == "" {
					var taskID string
					if json.Unmarshal(record["task_id"], &taskID) == nil {
						result.taskID = taskID
					}
				}
				writer.object(record)
			case "task_complete":
				result.sawComplete = true
				var subtype string
				_ = json.Unmarshal(record["subtype"], &subtype)
				result.subtype = subtype
				var isError bool
				_ = json.Unmarshal(record["is_error"], &isError)
				result.isError = isError
				if result.taskID == "" {
					var taskID string
					if json.Unmarshal(record["task_id"], &taskID) == nil {
						result.taskID = taskID
					}
				}
				writer.object(record)
			default:
				writer.raw(line)
			}
		}
		waitErr := cmd.Wait()
		if waitErr != nil {
			var exitErr *exec.ExitError
			if errors.As(waitErr, &exitErr) {
				result.exitCode = exitErr.ExitCode()
				if result.exitCode < 0 {
					result.exitCode = 1
				}
			} else {
				result.exitCode = 1
			}
		}
		result.interrupted = task.interrupted.Load()
		task.mu.Lock()
		task.cmd = nil
		task.mu.Unlock()
		task.done <- result
	}()
	return task
}
