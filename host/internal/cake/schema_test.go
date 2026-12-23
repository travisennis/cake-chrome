package cake

import (
	"bufio"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"strings"
	"testing"

	"github.com/travisennis/cake-chrome/host/internal/protocol"
	cakeschema "github.com/travisennis/cake-chrome/protocol/cake"
)

func fixtureLines(t *testing.T, name string) [][]byte {
	t.Helper()
	raw, err := cakeschema.Fixtures.ReadFile("fixtures/" + name)
	if err != nil {
		t.Fatal(err)
	}
	var lines [][]byte
	scanner := bufio.NewScanner(strings.NewReader(string(raw)))
	scanner.Buffer(make([]byte, 64<<10), 16<<20)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		lines = append(lines, []byte(line))
	}
	if err := scanner.Err(); err != nil {
		t.Fatal(err)
	}
	if len(lines) == 0 {
		t.Fatalf("fixture %s is empty", name)
	}
	return lines
}

func TestStreamJSONFixturesValidateAgainstPinnedSchema(t *testing.T) {
	tests := []struct {
		file string
		def  string
	}{
		{file: "live.jsonl", def: schemaDefLive},
		{file: "replay.jsonl", def: schemaDefReplay},
		{file: "replay-error.jsonl", def: schemaDefReplay},
		{file: "synthetic-session.jsonl", def: "record"},
	}
	for _, test := range tests {
		t.Run(test.file, func(t *testing.T) {
			for index, line := range fixtureLines(t, test.file) {
				if err := validateStreamRecord(test.def, line); err != nil {
					t.Fatalf("line %d does not validate against %s: %v", index+1, test.def, err)
				}
			}
		})
	}
}

func TestVendoredSchemaMatchesOriginHash(t *testing.T) {
	var origin struct {
		SHA256 string `json:"sha256"`
	}
	if err := json.Unmarshal(cakeschema.OriginJSON, &origin); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(cakeschema.StreamJSON1Schema)
	if fmt.Sprintf("%x", sum) != origin.SHA256 {
		t.Fatalf("vendored schema hash = %x, origin = %s", sum, origin.SHA256)
	}
}

func TestLiveProjectionAcceptsVendoredFixtures(t *testing.T) {
	var events []string
	for _, line := range fixtureLines(t, "live.jsonl") {
		content := string(line) + "\n"
		turn := &Turn{
			opts:       Options{TurnID: "turn-fixture", Workspace: "/tmp/workspace"},
			readStdout: io.NopCloser(strings.NewReader(content)),
		}
		if err := turn.scan(func(event protocol.Event) {
			events = append(events, event.Type)
		}); err != nil {
			t.Fatal(err)
		}
	}
	if len(events) == 0 {
		t.Fatal("live fixture produced no projected events")
	}
	for _, eventType := range events {
		if eventType != "assistant.delta" && eventType != "assistant.aborted" {
			t.Fatalf("unexpected live fixture event %q", eventType)
		}
	}
}

func TestReplayProjectionAcceptsVendoredFixtures(t *testing.T) {
	var lines []string
	for _, line := range fixtureLines(t, "replay.jsonl") {
		lines = append(lines, string(line))
	}
	content := strings.Join(lines, "\n") + "\n"
	var events []string
	replayError, err := scanReplay(strings.NewReader(content), "session-fixture", func(event protocol.Event) {
		events = append(events, event.Type)
	})
	if err != nil {
		t.Fatal(err)
	}
	if replayError != "" {
		t.Fatalf("replay fixture reported an error: %s", replayError)
	}
	if len(events) == 0 {
		t.Fatal("replay fixture produced no projected events")
	}
	for _, eventType := range events {
		switch eventType {
		case "session.message", "session.tool_call", "session.tool_output":
		default:
			t.Fatalf("unexpected replay fixture event %q", eventType)
		}
	}

	replayErrorLine := string(fixtureLines(t, "replay-error.jsonl")[0]) + "\n"
	errorText, err := scanReplay(strings.NewReader(replayErrorLine), "session-fixture", func(protocol.Event) {
		t.Fatal("replay-error fixture emitted an event")
	})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(errorText, "session not found") {
		t.Fatalf("replay-error fixture error = %q", errorText)
	}
}

func TestSchemaValidationToleratesUnknownTypesAndFields(t *testing.T) {
	for _, def := range []string{schemaDefLive, schemaDefReplay} {
		unknown := []byte(`{"type":"future_record","unknown_field":{"nested":true}}`)
		if err := validateStreamRecord(def, unknown); err != nil {
			t.Fatalf("%s rejected an unknown record type: %v", def, err)
		}
		extraField := []byte(`{"type":"message","role":"assistant","content":"ok","future_field":1}`)
		if err := validateStreamRecord(def, extraField); err != nil {
			t.Fatalf("%s rejected an unknown field: %v", def, err)
		}
	}
	invalid := []byte(`{"type":"task_start","session_id":"s"}`)
	if err := validateStreamRecord(schemaDefLive, invalid); err == nil {
		t.Fatal("live schema accepted a task_start missing required fields")
	}
}

func TestProjectorUnknownRecordIsIgnored(t *testing.T) {
	projector := newProjector("turn-1", "/tmp/workspace")
	var record cakeRecord
	if err := json.Unmarshal([]byte(`{"type":"future_record","task_id":"t1"}`), &record); err != nil {
		t.Fatal(err)
	}
	if events := projector.events(record); len(events) != 0 {
		t.Fatalf("unknown record produced events: %+v", events)
	}
}
