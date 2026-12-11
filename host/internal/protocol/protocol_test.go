package protocol

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"testing"
)

type fixtures struct {
	Client []json.RawMessage `json:"client"`
	Server []json.RawMessage `json:"server"`
	Chunks []json.RawMessage `json:"chunks"`
}

func TestFixturesRoundTrip(t *testing.T) {
	raw := readFixture(t, "fixtures.json")
	var corpus fixtures
	if err := json.Unmarshal(raw, &corpus); err != nil {
		t.Fatal(err)
	}
	for index, raw := range corpus.Client {
		var message ClientMessage
		roundTrip(t, raw, &message)
		if err := message.Validate(); err != nil {
			t.Fatalf("client fixture %d: %v", index, err)
		}
	}
	for index, raw := range corpus.Server {
		var message ServerMessage
		roundTrip(t, raw, &message)
		if message.Type == "event" {
			if message.Event == nil {
				t.Fatalf("server fixture %d: event is nil", index)
			}
			if err := message.Event.Validate(); err != nil {
				t.Fatalf("server fixture %d: %v", index, err)
			}
		}
	}
	for index, raw := range corpus.Chunks {
		var chunk Chunk
		roundTrip(t, raw, &chunk)
		if chunk.Type != "chunk" || chunk.Count < 1 || chunk.Index < 0 {
			t.Fatalf("chunk fixture %d is invalid: %+v", index, chunk)
		}
	}
}

func TestSchemaIsJSON(t *testing.T) {
	if !json.Valid(readFixture(t, "schema.json")) {
		t.Fatal("schema.json is not valid JSON")
	}
}

func TestHelloSequenceZero(t *testing.T) {
	zero := uint64(0)
	message := Hello("dev")
	message.LatestSeq = &zero
	raw, err := json.Marshal(message)
	if err != nil {
		t.Fatal(err)
	}
	if !containsJSONField(t, raw, "latest_seq") {
		t.Fatal("hello lost latest_seq: 0")
	}
}

func TestWorkspacesMessageKeepsEmptyList(t *testing.T) {
	message := WorkspacesMessage("ws-1", nil)
	raw, err := json.Marshal(message)
	if err != nil {
		t.Fatal(err)
	}
	var object struct {
		Workspaces *[]Workspace `json:"workspaces"`
	}
	if err := json.Unmarshal(raw, &object); err != nil {
		t.Fatal(err)
	}
	if object.Workspaces == nil || len(*object.Workspaces) != 0 {
		t.Fatalf("empty workspace list was not encoded: %s", raw)
	}
}

func TestSessionsMessageKeepsEmptyList(t *testing.T) {
	message := SessionsMessage("sessions-1", "/tmp/project", "project", nil)
	raw, err := json.Marshal(message)
	if err != nil {
		t.Fatal(err)
	}
	var object struct {
		Sessions *[]Session `json:"sessions"`
	}
	if err := json.Unmarshal(raw, &object); err != nil {
		t.Fatal(err)
	}
	if object.Sessions == nil || len(*object.Sessions) != 0 {
		t.Fatalf("empty session list was not encoded: %s", raw)
	}
}

func TestDiagnosticsMessageKeepsEmptyChecks(t *testing.T) {
	message := DiagnosticsMessage("diagnostics-1", DiagnosticsReport{Mode: "page"})
	raw, err := json.Marshal(message)
	if err != nil {
		t.Fatal(err)
	}
	var object struct {
		Diagnostics *DiagnosticsReport `json:"diagnostics"`
	}
	if err := json.Unmarshal(raw, &object); err != nil {
		t.Fatal(err)
	}
	if object.Diagnostics == nil || object.Diagnostics.Checks == nil || len(object.Diagnostics.Checks) != 0 {
		t.Fatalf("empty diagnostics list was not encoded: %s", raw)
	}
}

func TestResetSequenceZero(t *testing.T) {
	raw, err := json.Marshal(ResetMessage(0, 0, "empty"))
	if err != nil {
		t.Fatal(err)
	}
	for _, field := range []string{"oldest_seq", "latest_seq"} {
		if !containsJSONField(t, raw, field) {
			t.Fatalf("reset lost %s: 0", field)
		}
	}
}

func roundTrip(t *testing.T, raw json.RawMessage, target any) {
	t.Helper()
	if err := json.Unmarshal(raw, target); err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(target)
	if err != nil {
		t.Fatal(err)
	}
	var before any
	var after any
	if err := json.Unmarshal(raw, &before); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(encoded, &after); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(before, after) {
		t.Fatalf("round trip changed message\nbefore: %s\nafter:  %s", raw, encoded)
	}
}

func readFixture(t *testing.T, name string) []byte {
	t.Helper()
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("runtime.Caller failed")
	}
	path := filepath.Join(filepath.Dir(file), "..", "..", "..", "protocol", "v1", name)
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func containsJSONField(t *testing.T, raw []byte, field string) bool {
	t.Helper()
	var object map[string]json.RawMessage
	if err := json.Unmarshal(raw, &object); err != nil {
		t.Fatal(err)
	}
	_, ok := object[field]
	return ok
}
