package cake

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/travisennis/cake-chrome/host/internal/protocol"
)

func serveReadyJSON(t *testing.T, sessionID string, resumed bool, cwd string, features []string) string {
	t.Helper()
	raw, err := json.Marshal(map[string]any{
		"type":       "ready",
		"protocol":   "cake-serve",
		"version":    1,
		"session_id": sessionID,
		"resumed":    resumed,
		"cwd":        cwd,
		"features":   features,
	})
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func writeServeScript(t *testing.T, root, script string) string {
	t.Helper()
	path := filepath.Join(root, "fake-cake")
	if err := os.WriteFile(path, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	return path
}

func waitReady(t *testing.T, owner *ServeOwner) (ServeReady, error) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	return owner.WaitReady(ctx)
}

func TestServeReadyValidation(t *testing.T) {
	root := t.TempDir()
	features := []string{"prompt_cancelled"}
	validReady := func(sessionID string, resumed bool) string {
		return serveReadyJSON(t, sessionID, resumed, root, features)
	}
	tests := []struct {
		name     string
		ready    string
		session  string
		wantErr  bool
		wantKind error
	}{
		{
			name:    "valid fresh",
			ready:   validReady("11111111-1111-4111-8111-111111111111", false),
			session: "",
		},
		{
			name:    "valid resume",
			ready:   validReady("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", true),
			session: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
		},
		{
			name:     "unsupported version",
			ready:    `{"type":"ready","protocol":"cake-serve","version":2,"session_id":"11111111-1111-4111-8111-111111111111","resumed":false,"cwd":` + jsonQuote(t, root) + `,"features":["prompt_cancelled"]}`,
			session:  "",
			wantErr:  true,
			wantKind: ErrServeIncompatible,
		},
		{
			name:     "missing features",
			ready:    `{"type":"ready","protocol":"cake-serve","version":1,"session_id":"11111111-1111-4111-8111-111111111111","resumed":false,"cwd":` + jsonQuote(t, root) + `}`,
			session:  "",
			wantErr:  true,
			wantKind: ErrServeIncompatible,
		},
		{
			name:     "missing required feature",
			ready:    serveReadyJSON(t, "11111111-1111-4111-8111-111111111111", false, root, []string{"image_attachments"}),
			session:  "",
			wantErr:  true,
			wantKind: ErrServeIncompatible,
		},
		{
			name:     "cwd mismatch",
			ready:    serveReadyJSON(t, "11111111-1111-4111-8111-111111111111", false, filepath.Join(root, "other"), features),
			session:  "",
			wantErr:  true,
			wantKind: ErrServeIncompatible,
		},
		{
			name:     "fresh reported resumed",
			ready:    validReady("11111111-1111-4111-8111-111111111111", true),
			session:  "",
			wantErr:  true,
			wantKind: ErrServeIncompatible,
		},
		{
			name:     "resume reported fresh",
			ready:    validReady("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", false),
			session:  "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
			wantErr:  true,
			wantKind: ErrServeIncompatible,
		},
		{
			name:     "resume session mismatch",
			ready:    validReady("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", true),
			session:  "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
			wantErr:  true,
			wantKind: ErrServeIncompatible,
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			// Override the ready payload through a header line in the script:
			// TestServeReadyValidation scripts ignore the generated ready and
			// print test.ready instead.
			script := "#!/bin/sh\nprintf '%s\\n' " + shellQuoteTestJSON(test.ready) + "\nwhile IFS= read -r line; do case \"$line\" in *shutdown*) exit 0;; esac; done\nexit 0\n"
			binary := writeServeScript(t, root, script)
			owner, err := StartServe(ServeOptions{Binary: binary, Workspace: root, SessionID: test.session})
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = owner.Close(false) }()
			_, err = waitReady(t, owner)
			if test.wantErr {
				if err == nil {
					t.Fatal("WaitReady accepted an incompatible ready frame")
				}
				if test.wantKind != nil && !errors.Is(err, test.wantKind) {
					t.Fatalf("WaitReady error = %v, want %v", err, test.wantKind)
				}
				return
			}
			if err != nil {
				t.Fatalf("WaitReady rejected a valid ready frame: %v", err)
			}
		})
	}
	// Unsupported protocol must actually report the protocol mismatch.
	script := "#!/bin/sh\nprintf '%s\\n' " + shellQuoteTestJSON(`{"type":"ready","protocol":"other","version":1,"session_id":"s","resumed":false,"cwd":`+jsonQuote(t, root)+`,"features":["prompt_cancelled"]}`) + "\nwhile IFS= read -r line; do case \"$line\" in *shutdown*) exit 0;; esac; done\nexit 0\n"
	binary := writeServeScript(t, root, script)
	owner, err := StartServe(ServeOptions{Binary: binary, Workspace: root})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = owner.Close(false) }()
	_, err = waitReady(t, owner)
	if !errors.Is(err, ErrServeIncompatible) || !strings.Contains(err.Error(), "protocol") {
		t.Fatalf("unsupported protocol error = %v", err)
	}
}

func jsonQuote(t *testing.T, value string) string {
	t.Helper()
	raw, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func shellQuoteTestJSON(value string) string {
	return "'" + strings.ReplaceAll(value, "'", "'\\''") + "'"
}

func TestServeUnsupportedBinaryReportsErrServeUnsupported(t *testing.T) {
	root := t.TempDir()
	script := "#!/bin/sh\nprintf '%s\\n' \"error: unrecognized subcommand 'serve'\" >&2\nexit 2\n"
	binary := writeServeScript(t, root, script)
	owner, err := StartServe(ServeOptions{Binary: binary, Workspace: root})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = owner.Close(false) }()
	_, err = waitReady(t, owner)
	if !errors.Is(err, ErrServeUnsupported) {
		t.Fatalf("WaitReady error = %v, want ErrServeUnsupported", err)
	}
}

const promptServeLoop = `while IFS= read -r line; do
  case "$line" in
    *'"type":"prompt"'*)
      id=$(printf '%s' "$line" | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')
{{BODY}}
      ;;
    *'"type":"shutdown"'*)
      exit 0
      ;;
  esac
done
exit 0
`

func promptServeScript(body string) string {
	return strings.Replace(promptServeLoop, "{{BODY}}", body, 1)
}

func TestServePromptCorrelationCompactionAndControlDispatch(t *testing.T) {
	root := t.TempDir()
	ready := serveReadyJSON(t, "11111111-1111-4111-8111-111111111111", false, root, []string{"prompt_queue", "keep_queue", "prompt_cancelled", "image_attachments"})
	body := `      printf '%s\n' '{"type":"mcp_server_status","server":"xapi","state":"ready"}'
      printf '%s\n' '{"type":"future_control","detail":"ignored"}'
      printf '%s\n' "{\"type\":\"prompt_accepted\",\"id\":\"$id\"}"
      printf '%s\n' "{\"type\":\"task_start\",\"session_id\":\"11111111-1111-4111-8111-111111111111\",\"task_id\":\"t1\",\"prompt_id\":\"$id\",\"timestamp\":\"2026-12-23T12:00:00Z\"}"
      printf '%s\n' '{"type":"compaction_start","session_id":"s","task_id":"t1","checkpoint_id":"cp-1","timestamp":"2026-12-23T12:00:01Z","trigger":"threshold","estimated_before_tokens":120000,"summary_instruction_version":7}'
      printf '%s\n' '{"type":"compaction","session_id":"s","task_id":"t1","checkpoint_id":"cp-1","timestamp":"2026-12-23T12:00:02Z","trigger":"threshold","summary":"secret summary text","retained":[],"model":{"model":"m","model_config":"c"},"summary_instruction_version":7,"estimated_input":{"before_tokens":120000,"after_tokens":24000},"summary_usage":{"input_tokens":1200,"cached_tokens":900,"output_tokens":100,"reasoning_tokens":10,"total_tokens":1300,"summary_visible_tokens":80},"summary_time_ms":250}'
      printf '%s\n' '{"type":"compaction_end","session_id":"s","task_id":"t1","checkpoint_id":"cp-1","timestamp":"2026-12-23T12:00:03Z","trigger":"threshold","status":"committed","estimated_before_tokens":120000,"estimated_after_tokens":24000,"elapsed_ms":777}'
      printf '%s\n' '{"type":"compaction_start","session_id":"s","task_id":"t1","checkpoint_id":"cp-2","timestamp":"2026-12-23T12:00:04Z","trigger":"threshold","estimated_before_tokens":90000,"summary_instruction_version":7}'
      printf '%s\n' '{"type":"compaction_end","session_id":"s","task_id":"t1","checkpoint_id":"cp-2","timestamp":"2026-12-23T12:00:05Z","trigger":"threshold","status":"no_fit","estimated_before_tokens":90000,"elapsed_ms":12}'
      printf '%s\n' '{"type":"message","role":"assistant","content":"Answer","id":"msg-1","timestamp":"2026-12-23T12:00:06Z"}'
      printf '%s\n' "{\"type\":\"task_complete\",\"session_id\":\"11111111-1111-4111-8111-111111111111\",\"task_id\":\"t1\",\"subtype\":\"success\",\"is_error\":false,\"duration_ms\":5,\"turn_count\":1,\"usage\":{\"input_tokens\":10,\"output_tokens\":5,\"total_tokens\":15}}"
      printf '%s\n' '{"type":"idle","last_task_id":"t1","outcome":"success"}'
`
	script := "#!/bin/sh\nset -eu\nprintf '%s\\n' " + shellQuoteTestJSON(ready) + "\n" + promptServeScript(body)
	binary := writeServeScript(t, root, script)
	owner, err := StartServe(ServeOptions{Binary: binary, Workspace: root})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = owner.Close(true) }()
	if _, err := waitReady(t, owner); err != nil {
		t.Fatal(err)
	}
	var events []protocol.Event
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	outcome := owner.RunPrompt(ctx, "turn-1", "Hello", func(event protocol.Event) {
		events = append(events, event)
	})
	if outcome.Err != nil || !outcome.Completed || outcome.Accepted != true {
		t.Fatalf("outcome = %+v", outcome)
	}
	if !owner.Usable() {
		t.Fatal("owner is not reusable after a clean idle")
	}
	var types []string
	for _, event := range events {
		types = append(types, event.Type)
	}
	want := []string{
		"turn.started",
		"compaction.started",
		"compaction.completed",
		"compaction.started",
		"compaction.completed",
		"assistant.message",
		"turn.completed",
	}
	if strings.Join(types, ",") != strings.Join(want, ",") {
		t.Fatalf("event types = %v, want %v", types, want)
	}
	first := events[2]
	if first.Status != "committed" || first.BeforeTokens == nil || *first.BeforeTokens != 120000 || first.AfterTokens == nil || *first.AfterTokens != 24000 || first.ElapsedMS == nil || *first.ElapsedMS != 777 {
		t.Fatalf("first compaction.completed = %+v", first)
	}
	second := events[4]
	if second.Status != "no_fit" || second.BeforeTokens == nil || *second.BeforeTokens != 90000 || second.AfterTokens != nil {
		t.Fatalf("second compaction.completed = %+v", second)
	}
	for _, event := range events {
		if err := event.Validate(); err != nil {
			t.Fatalf("event failed protocol validation: %+v: %v", event, err)
		}
	}
}

func TestServePromptRejectionAndCancellation(t *testing.T) {
	root := t.TempDir()
	ready := serveReadyJSON(t, "11111111-1111-4111-8111-111111111111", false, root, []string{"prompt_cancelled"})
	body := `      printf '%s\n' "{\"type\":\"serve_error\",\"code\":\"invalid_prompt\",\"message\":\"empty prompt\",\"fatal\":false,\"prompt_id\":\"$id\"}"`
	script := "#!/bin/sh\nset -eu\nprintf '%s\\n' " + shellQuoteTestJSON(ready) + "\n" + promptServeScript(body)
	binary := writeServeScript(t, root, script)
	owner, err := StartServe(ServeOptions{Binary: binary, Workspace: root})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = owner.Close(true) }()
	if _, err := waitReady(t, owner); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	outcome := owner.RunPrompt(ctx, "turn-1", "Hello", func(protocol.Event) {
		t.Fatal("rejected prompt emitted an event")
	})
	if !outcome.Rejected || outcome.RejectCode != "invalid_prompt" || outcome.Err != nil {
		t.Fatalf("rejected outcome = %+v", outcome)
	}
	if !owner.Usable() {
		t.Fatal("owner is unusable after a nonfatal prompt rejection")
	}

	// Reserved cancellation without prompt_accepted followed by idle.
	body = `      printf '%s\n' "{\"type\":\"prompt_cancelled\",\"id\":\"$id\",\"reason\":\"interrupted\"}"
      printf '%s\n' '{"type":"idle","outcome":"interrupted"}'`
	script = "#!/bin/sh\nset -eu\nprintf '%s\\n' " + shellQuoteTestJSON(ready) + "\n" + promptServeScript(body)
	binary = writeServeScript(t, root, script)
	owner2, err := StartServe(ServeOptions{Binary: binary, Workspace: root})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = owner2.Close(true) }()
	if _, err := waitReady(t, owner2); err != nil {
		t.Fatal(err)
	}
	outcome = owner2.RunPrompt(ctx, "turn-2", "Hello", func(protocol.Event) {
		t.Fatal("cancelled prompt emitted an event")
	})
	if !outcome.Cancelled || outcome.CancelReason != "interrupted" || outcome.Err != nil {
		t.Fatalf("cancelled outcome = %+v", outcome)
	}
	if !owner2.Usable() {
		t.Fatal("owner is unusable after prompt_cancelled and idle")
	}
}

func TestServeTaskStartPromptMismatchAndOwnerExit(t *testing.T) {
	root := t.TempDir()
	ready := serveReadyJSON(t, "11111111-1111-4111-8111-111111111111", false, root, []string{"prompt_cancelled"})
	body := `      printf '%s\n' "{\"type\":\"prompt_accepted\",\"id\":\"$id\"}"
      printf '%s\n' '{"type":"task_start","session_id":"11111111-1111-4111-8111-111111111111","task_id":"t1","prompt_id":"wrong","timestamp":"2026-12-23T12:00:00Z"}'`
	script := "#!/bin/sh\nset -eu\nprintf '%s\\n' " + shellQuoteTestJSON(ready) + "\n" + promptServeScript(body)
	binary := writeServeScript(t, root, script)
	owner, err := StartServe(ServeOptions{Binary: binary, Workspace: root})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = owner.Close(false) }()
	if _, err := waitReady(t, owner); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	outcome := owner.RunPrompt(ctx, "turn-1", "Hello", func(protocol.Event) {})
	if outcome.Err == nil || !strings.Contains(outcome.Err.Error(), "prompt_id") {
		t.Fatalf("mismatched prompt_id outcome = %+v", outcome)
	}
	if owner.Usable() {
		t.Fatal("owner remained usable after a prompt_id mismatch")
	}

	body = `      printf '%s\n' "{\"type\":\"prompt_accepted\",\"id\":\"$id\"}"
      printf '%s\n' "{\"type\":\"task_start\",\"session_id\":\"11111111-1111-4111-8111-111111111111\",\"task_id\":\"t1\",\"prompt_id\":\"$id\",\"timestamp\":\"2026-12-23T12:00:00Z\"}"
      printf '%s\n' 'owner died mid turn' >&2
      exit 7`
	script = "#!/bin/sh\nset -eu\nprintf '%s\\n' " + shellQuoteTestJSON(ready) + "\n" + promptServeScript(body)
	binary = writeServeScript(t, root, script)
	owner2, err := StartServe(ServeOptions{Binary: binary, Workspace: root})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = owner2.Close(false) }()
	if _, err := waitReady(t, owner2); err != nil {
		t.Fatal(err)
	}
	outcome = owner2.RunPrompt(ctx, "turn-2", "Hello", func(protocol.Event) {})
	if outcome.Err == nil || outcome.Completed {
		t.Fatalf("owner exit outcome = %+v", outcome)
	}
	if !strings.Contains(outcome.Stderr, "owner died mid turn") || outcome.ExitCode != 7 {
		t.Fatalf("owner exit detail = %+v", outcome)
	}
}

func TestServeCompactionInterruptedBeforeTaskComplete(t *testing.T) {
	root := t.TempDir()
	ready := serveReadyJSON(t, "11111111-1111-4111-8111-111111111111", false, root, []string{"prompt_cancelled"})
	body := `      printf '%s\n' "{\"type\":\"prompt_accepted\",\"id\":\"$id\"}"
      printf '%s\n' "{\"type\":\"task_start\",\"session_id\":\"11111111-1111-4111-8111-111111111111\",\"task_id\":\"t1\",\"prompt_id\":\"$id\",\"timestamp\":\"2026-12-23T12:00:00Z\"}"
      printf '%s\n' '{"type":"compaction_start","session_id":"s","task_id":"t1","checkpoint_id":"cp-1","timestamp":"2026-12-23T12:00:01Z","trigger":"threshold","estimated_before_tokens":120000,"summary_instruction_version":7}'
      printf '%s\n' "{\"type\":\"task_complete\",\"session_id\":\"11111111-1111-4111-8111-111111111111\",\"task_id\":\"t1\",\"subtype\":\"interrupted\",\"is_error\":true,\"error\":\"stopped by user\",\"duration_ms\":5,\"turn_count\":1,\"usage\":{\"input_tokens\":1,\"output_tokens\":0,\"total_tokens\":1}}"
      printf '%s\n' '{"type":"idle","last_task_id":"t1","outcome":"interrupted"}'`
	script := "#!/bin/sh\nset -eu\nprintf '%s\\n' " + shellQuoteTestJSON(ready) + "\n" + promptServeScript(body)
	binary := writeServeScript(t, root, script)
	owner, err := StartServe(ServeOptions{Binary: binary, Workspace: root})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = owner.Close(true) }()
	if _, err := waitReady(t, owner); err != nil {
		t.Fatal(err)
	}
	var events []protocol.Event
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	outcome := owner.RunPrompt(ctx, "turn-1", "Hello", func(event protocol.Event) {
		events = append(events, event)
	})
	if outcome.Err != nil || !outcome.Completed {
		t.Fatalf("outcome = %+v", outcome)
	}
	if len(events) != 4 {
		t.Fatalf("events = %+v", events)
	}
	if events[1].Type != "compaction.started" || events[2].Type != "compaction.completed" || events[2].Status != "interrupted" {
		t.Fatalf("compaction settle events = %+v", events)
	}
	if events[2].BeforeTokens == nil || *events[2].BeforeTokens != 120000 {
		t.Fatalf("interrupted compaction before_tokens = %+v", events[2])
	}
	if events[3].Type != "turn.completed" || events[3].Subtype != "interrupted" {
		t.Fatalf("terminal event = %+v", events[3])
	}
}

func TestServeOwnerDoneSignalsExitAndStreamEnd(t *testing.T) {
	t.Run("process exit", func(t *testing.T) {
		root := t.TempDir()
		ready := serveReadyJSON(t, "11111111-1111-4111-8111-111111111111", false, root, []string{"prompt_cancelled"})
		script := "#!/bin/sh\nset -eu\nprintf '%s\\n' " + shellQuoteTestJSON(ready) + "\nexit 7\n"
		binary := writeServeScript(t, root, script)
		owner, err := StartServe(ServeOptions{Binary: binary, Workspace: root})
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = owner.Close(false) }()
		if _, err := waitReady(t, owner); err != nil {
			t.Fatalf("WaitReady: %v", err)
		}
		select {
		case <-owner.Done():
		case <-time.After(3 * time.Second):
			t.Fatal("Done was not closed after owner exit")
		}
		if owner.Usable() {
			t.Fatal("exited owner reported usable")
		}
	})

	t.Run("stdout ends", func(t *testing.T) {
		root := t.TempDir()
		ready := serveReadyJSON(t, "11111111-1111-4111-8111-111111111111", false, root, []string{"prompt_cancelled"})
		script := "#!/bin/sh\nset -eu\nprintf '%s\\n' " + shellQuoteTestJSON(ready) + "\nexec 1>&-\nwhile IFS= read -r line; do :; done\n"
		binary := writeServeScript(t, root, script)
		owner, err := StartServe(ServeOptions{Binary: binary, Workspace: root})
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = owner.Close(false) }()
		if _, err := waitReady(t, owner); err != nil {
			t.Fatalf("WaitReady: %v", err)
		}
		select {
		case <-owner.Done():
		case <-time.After(3 * time.Second):
			t.Fatal("Done was not closed after stdout ended")
		}
		if owner.Usable() {
			t.Fatal("owner with ended stdout reported usable")
		}
	})
}
