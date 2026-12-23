package protocol

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"

	"github.com/santhosh-tekuri/jsonschema/v6"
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

func TestHelloAdvertisesCapabilities(t *testing.T) {
	hello := Hello("dev")
	if !reflect.DeepEqual(hello.Capabilities, []string{CapabilityPages, CapabilityProjectTools, CapabilityProjectLinks}) {
		t.Fatalf("hello capabilities = %v", hello.Capabilities)
	}
	raw, err := json.Marshal(hello)
	if err != nil {
		t.Fatal(err)
	}
	if !containsJSONField(t, raw, "capabilities") {
		t.Fatalf("hello lost capabilities: %s", raw)
	}
}

func TestConversationIDIsBounded(t *testing.T) {
	valid := strings.Repeat("a", MaxConversationID)
	message := ClientMessage{V: Version, Type: "hello", ConversationID: valid}
	if err := message.Validate(); err != nil {
		t.Fatalf("valid conversation id rejected: %v", err)
	}
	message.ConversationID += "a"
	if err := message.Validate(); err == nil || !strings.Contains(err.Error(), "conversation_id exceeds") {
		t.Fatalf("oversized client conversation id error = %v", err)
	}
	event := Event{Type: "assistant.delta", TurnID: "turn-1", Text: "hello", ConversationID: valid}
	if err := event.Validate(); err != nil {
		t.Fatalf("valid event conversation id rejected: %v", err)
	}
	event.ConversationID += "a"
	if err := event.Validate(); err == nil || !strings.Contains(err.Error(), "conversation_id exceeds") {
		t.Fatalf("oversized event conversation id error = %v", err)
	}
}

func TestRetiredApprovalMessageIsRejected(t *testing.T) {
	var message ClientMessage
	if err := json.Unmarshal([]byte(`{"v":1,"type":"approval","approval_id":"approval-1","decision":"allow"}`), &message); err != nil {
		t.Fatal(err)
	}
	if err := message.Validate(); err == nil || !strings.Contains(err.Error(), "unknown client message type") {
		t.Fatalf("retired approval message error = %v", err)
	}
}

func TestTurnAcceptedPromptIsOptionalAndBounded(t *testing.T) {
	event := Event{
		Type:      "turn.accepted",
		TurnID:    "turn-1",
		RequestID: "req-1",
		Workspace: "/tmp/page",
	}
	if err := event.Validate(); err != nil {
		t.Fatalf("turn.accepted without prompt rejected: %v", err)
	}
	event.Prompt = strings.Repeat("é", MaxPrompt/2)
	if len(event.Prompt) != MaxPrompt {
		t.Fatalf("prompt bytes = %d, want %d", len(event.Prompt), MaxPrompt)
	}
	if err := event.Validate(); err != nil {
		t.Fatalf("exact UTF-8 prompt limit rejected: %v", err)
	}
	event.Prompt += "é"
	if err := event.Validate(); err == nil || !strings.Contains(err.Error(), "turn.accepted prompt exceeds 120000 bytes") {
		t.Fatalf("UTF-8 prompt overflow = %v", err)
	}
}

func TestPromptAcceptsResumeSessionID(t *testing.T) {
	message := ClientMessage{
		V:         Version,
		Type:      "prompt",
		RequestID: "req-follow-up",
		Prompt:    "What did I just ask?",
		SessionID: "7d444840-9dc0-11d1-b245-5ffdce74fad2",
	}
	if err := message.Validate(); err != nil {
		t.Fatalf("valid follow-up prompt rejected: %v", err)
	}
}

func TestPromptRejectsOversizedResumeSessionID(t *testing.T) {
	message := ClientMessage{
		V:         Version,
		Type:      "prompt",
		RequestID: "req-follow-up",
		Prompt:    "What did I just ask?",
		SessionID: strings.Repeat("a", MaxSessionID+1),
	}
	err := message.Validate()
	if err == nil || !strings.Contains(err.Error(), "session_id exceeds") {
		t.Fatalf("oversized session id error = %v", err)
	}
}

func TestPromptAcceptsPages(t *testing.T) {
	message := ClientMessage{
		V:         Version,
		Type:      "prompt",
		RequestID: "req-pages",
		Prompt:    "Compare these pages.",
		Pages: []Page{
			{URL: "https://example.com/alpha", Title: "Alpha", Text: "Alpha body."},
			{URL: "https://example.com/beta", Title: "Beta", Text: "Beta body.", Selection: "Beta selection."},
		},
	}
	if err := message.Validate(); err != nil {
		t.Fatalf("valid pages prompt rejected: %v", err)
	}
}

func TestPromptPagesValidation(t *testing.T) {
	validPage := func() Page {
		return Page{URL: "https://example.com/", Title: "Example", Text: "body"}
	}
	tenPages := make([]Page, MaxPages)
	for index := range tenPages {
		tenPages[index] = Page{URL: "https://example.com/", Title: "Example", Text: strings.Repeat("a", MaxPageTextTotal/MaxPages)}
	}
	manyPages := make([]Page, MaxPages+1)
	for index := range manyPages {
		manyPages[index] = validPage()
	}
	aggregateText := make([]Page, 3)
	for index := range aggregateText {
		aggregateText[index] = Page{URL: "https://example.com/", Title: "Example", Text: strings.Repeat("a", MaxPageTextTotal/3+1)}
	}
	aggregateSelection := make([]Page, 3)
	for index := range aggregateSelection {
		aggregateSelection[index] = Page{
			URL:       "https://example.com/",
			Title:     "Example",
			Text:      "body",
			Selection: strings.Repeat("a", MaxSelectionTotal/3+1),
		}
	}

	tests := []struct {
		name    string
		message ClientMessage
		want    string
	}{
		{
			name: "page and pages",
			message: ClientMessage{
				V: Version, Type: "prompt", RequestID: "req", Prompt: "Compare.",
				Page: &Page{Text: "body"}, Pages: []Page{validPage()},
			},
			want: "not both",
		},
		{
			name: "empty pages",
			message: ClientMessage{
				V: Version, Type: "prompt", RequestID: "req", Prompt: "Compare.", Pages: []Page{},
			},
			want: "pages is empty",
		},
		{
			name: "too many pages",
			message: ClientMessage{
				V: Version, Type: "prompt", RequestID: "req", Prompt: "Compare.", Pages: manyPages,
			},
			want: "exceeds 10 entries",
		},
		{
			name: "empty page",
			message: ClientMessage{
				V: Version, Type: "prompt", RequestID: "req", Prompt: "Compare.", Pages: []Page{{Title: "Empty"}},
			},
			want: "page 1 is empty",
		},
		{
			name: "page text per page",
			message: ClientMessage{
				V: Version, Type: "prompt", RequestID: "req", Prompt: "Compare.",
				Pages: []Page{{URL: "https://example.com/", Title: "Long", Text: strings.Repeat("a", MaxPageTextPerPage+1)}},
			},
			want: "page text exceeds 60000 bytes",
		},
		{
			name: "aggregate text",
			message: ClientMessage{
				V: Version, Type: "prompt", RequestID: "req", Prompt: "Compare.", Pages: aggregateText,
			},
			want: "pages text exceeds 150000 bytes",
		},
		{
			name: "aggregate selection",
			message: ClientMessage{
				V: Version, Type: "prompt", RequestID: "req", Prompt: "Compare.", Pages: aggregateSelection,
			},
			want: "pages selection exceeds 40000 bytes",
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			err := test.message.Validate()
			if err == nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("Validate() = %v, want error containing %q", err, test.want)
			}
		})
	}

	maxMessage := ClientMessage{
		V: Version, Type: "prompt", RequestID: "req", Prompt: "Compare.", Pages: tenPages,
	}
	if err := maxMessage.Validate(); err != nil {
		t.Fatalf("ten-page limit rejected: %v", err)
	}

	var emptyFromJSON ClientMessage
	if err := json.Unmarshal([]byte(`{"v":1,"type":"prompt","request_id":"req","prompt":"Compare.","pages":[]}`), &emptyFromJSON); err != nil {
		t.Fatal(err)
	}
	if err := emptyFromJSON.Validate(); err == nil || !strings.Contains(err.Error(), "pages is empty") {
		t.Fatalf("JSON empty pages = %v, want pages is empty", err)
	}
}

func TestPromptAcceptsProjectLinkPages(t *testing.T) {
	message := ClientMessage{
		V:         Version,
		Type:      "prompt",
		RequestID: "req-links",
		Prompt:    "Check these pages.",
		Pages: []Page{
			{URL: "https://example.com/alpha", Title: "Alpha"},
			{URL: "https://example.com/beta", Title: "Beta"},
		},
	}
	if err := message.Validate(); err != nil {
		t.Fatalf("URL-only pages rejected by structural validation: %v", err)
	}
	if err := message.ValidatePromptMode(true); err != nil {
		t.Fatalf("project link pages rejected: %v", err)
	}
	if err := message.ValidatePromptMode(false); err == nil || !strings.Contains(err.Error(), "page 1 is empty") {
		t.Fatalf("page-mode link pages error = %v", err)
	}

	single := ClientMessage{
		V:         Version,
		Type:      "prompt",
		RequestID: "req-link",
		Prompt:    "Check this page.",
		Page:      &Page{URL: "https://example.com/", Title: "Example"},
	}
	if err := single.Validate(); err != nil {
		t.Fatalf("single link page rejected: %v", err)
	}
	if err := single.ValidatePromptMode(true); err != nil {
		t.Fatalf("project single link page rejected: %v", err)
	}
	empty := single
	empty.Page = &Page{}
	if err := empty.ValidatePromptMode(true); err == nil || !strings.Contains(err.Error(), "page is empty") {
		t.Fatalf("empty project page error = %v", err)
	}
}

func TestPageLimitsCountUTF8Bytes(t *testing.T) {
	message := ClientMessage{
		V: Version, Type: "prompt", RequestID: "req", Prompt: "Compare.",
		Pages: []Page{{URL: "https://example.com/", Title: "Example", Text: strings.Repeat("é", MaxPageTextPerPage/2)}},
	}
	if err := message.Validate(); err != nil {
		t.Fatalf("exact UTF-8 byte limit rejected: %v", err)
	}
	message.Pages[0].Text += "é"
	if err := message.Validate(); err == nil || !strings.Contains(err.Error(), "page text exceeds 60000 bytes") {
		t.Fatalf("UTF-8 byte overflow = %v", err)
	}
}

func TestSinglePageKeepsLegacyTextLimit(t *testing.T) {
	message := ClientMessage{
		V: Version, Type: "prompt", RequestID: "req", Prompt: "Summarize.",
		Page: &Page{Text: strings.Repeat("a", MaxPageText)},
	}
	if err := message.Validate(); err != nil {
		t.Fatalf("legacy page limit rejected: %v", err)
	}
	message.Page.Text += "a"
	if err := message.Validate(); err == nil || !strings.Contains(err.Error(), "page text exceeds 120000 bytes") {
		t.Fatalf("legacy page overflow = %v", err)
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

func TestStateMessageKeepsZeroSequenceAndOperation(t *testing.T) {
	raw, err := json.Marshal(StateMessage(0, OperationSnapshot{Kind: OperationIdle}))
	if err != nil {
		t.Fatal(err)
	}
	for _, field := range []string{"as_of_seq", "operation"} {
		if !containsJSONField(t, raw, field) {
			t.Fatalf("state lost %s: 0", field)
		}
	}
	var decoded ServerMessage
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded.Operation == nil || decoded.Operation.Kind != OperationIdle {
		t.Fatalf("decoded state operation = %+v", decoded.Operation)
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

func TestProtocolFixturesValidateAgainstSchema(t *testing.T) {
	decoded, err := jsonschema.UnmarshalJSON(bytes.NewReader(readFixture(t, "schema.json")))
	if err != nil {
		t.Fatal(err)
	}
	schemaDoc, ok := decoded.(map[string]any)
	if !ok {
		t.Fatal("schema.json is not an object")
	}
	compile := func(def string) *jsonschema.Schema {
		t.Helper()
		raw, err := json.Marshal(schemaDoc)
		if err != nil {
			t.Fatal(err)
		}
		var clone map[string]any
		if err := json.Unmarshal(raw, &clone); err != nil {
			t.Fatal(err)
		}
		clone["oneOf"] = []any{map[string]any{"$ref": "#/$defs/" + def}}
		const schemaURL = "https://github.com/travisennis/cake-chrome/protocol/v1/schema.json"
		compiler := jsonschema.NewCompiler()
		if err := compiler.AddResource(schemaURL, clone); err != nil {
			t.Fatal(err)
		}
		schema, err := compiler.Compile(schemaURL)
		if err != nil {
			t.Fatal(err)
		}
		return schema
	}
	var corpus fixtures
	if err := json.Unmarshal(readFixture(t, "fixtures.json"), &corpus); err != nil {
		t.Fatal(err)
	}
	check := func(group, def string, items []json.RawMessage) {
		t.Helper()
		schema := compile(def)
		for index, raw := range items {
			instance, err := jsonschema.UnmarshalJSON(bytes.NewReader(raw))
			if err != nil {
				t.Fatalf("%s fixture %d: %v", group, index, err)
			}
			if err := schema.Validate(instance); err != nil {
				t.Fatalf("%s fixture %d does not match %s schema: %v\n%s", group, index, def, err, raw)
			}
		}
	}
	check("client", "client", corpus.Client)
	check("server", "server", corpus.Server)
	check("chunks", "chunk", corpus.Chunks)
}

func TestCompactionEventValidation(t *testing.T) {
	before := uint64(120)
	after := uint64(24)
	elapsed := uint64(777)
	event := Event{
		Type:         "compaction.completed",
		TurnID:       "turn-1",
		Status:       "committed",
		BeforeTokens: &before,
		AfterTokens:  &after,
		ElapsedMS:    &elapsed,
	}
	if err := event.Validate(); err != nil {
		t.Fatalf("compaction.completed rejected: %v", err)
	}
	started := Event{Type: "compaction.started", TurnID: "turn-1"}
	if err := started.Validate(); err != nil {
		t.Fatalf("compaction.started rejected: %v", err)
	}
}

func TestNewSessionRequiresRequestID(t *testing.T) {
	message := ClientMessage{V: Version, Type: "new_session"}
	if err := message.Validate(); err == nil || !strings.Contains(err.Error(), "new_session requires request_id") {
		t.Fatalf("new_session validation error = %v", err)
	}
	message.RequestID = "new-1"
	if err := message.Validate(); err != nil {
		t.Fatalf("valid new_session rejected: %v", err)
	}
}

func TestMCPReconnectValidationAndBounds(t *testing.T) {
	valid := ClientMessage{
		V:              Version,
		Type:           "mcp_reconnect",
		RequestID:      "reconnect-1",
		ConversationID: "conv-window-1",
		Owner:          strings.Repeat("o", MaxMCPOwner),
		Server:         strings.Repeat("s", MaxMCPServer),
	}
	if err := valid.Validate(); err != nil {
		t.Fatalf("valid mcp_reconnect rejected: %v", err)
	}
	tests := []struct {
		name    string
		message ClientMessage
		want    string
	}{
		{
			name: "missing request id",
			message: ClientMessage{
				V: Version, Type: "mcp_reconnect", Owner: "mcp-owner-1", Server: "xapi",
			},
			want: "mcp_reconnect requires request_id",
		},
		{
			name: "missing owner",
			message: ClientMessage{
				V: Version, Type: "mcp_reconnect", RequestID: "reconnect-1", Server: "xapi",
			},
			want: "mcp_reconnect requires owner",
		},
		{
			name: "oversized owner",
			message: ClientMessage{
				V: Version, Type: "mcp_reconnect", RequestID: "reconnect-1",
				Owner: strings.Repeat("o", MaxMCPOwner+1), Server: "xapi",
			},
			want: "owner exceeds",
		},
		{
			name: "invalid server name",
			message: ClientMessage{
				V: Version, Type: "mcp_reconnect", RequestID: "reconnect-1", Owner: "mcp-owner-1", Server: "bad server",
			},
			want: "valid server name",
		},
		{
			name: "oversized server name",
			message: ClientMessage{
				V: Version, Type: "mcp_reconnect", RequestID: "reconnect-1", Owner: "mcp-owner-1",
				Server: strings.Repeat("s", MaxMCPServer+1),
			},
			want: "valid server name",
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			err := test.message.Validate()
			if err == nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("validation error = %v, want %q", err, test.want)
			}
		})
	}
}
