//go:build unix

package daemon

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/travisennis/cake-chrome/host/internal/cake"
	"github.com/travisennis/cake-chrome/host/internal/config"
	"github.com/travisennis/cake-chrome/host/internal/protocol"
)

func mcpProjectWorkspace(t *testing.T, root string) string {
	t.Helper()
	projectWorkspace := filepath.Join(root, "project")
	if err := os.MkdirAll(projectWorkspace, 0o755); err != nil {
		t.Fatal(err)
	}
	allowed, err := config.AddWorkspace(root, projectWorkspace, "project")
	if err != nil {
		t.Fatal(err)
	}
	return allowed.Path
}

func startMCPTestDaemon(t *testing.T, mode string) (string, *testClient, string) {
	t.Helper()
	return startMCPTestDaemonWith(t, mode, normalCake)
}

func startMCPTestDaemonWith(t *testing.T, mode, script string) (string, *testClient, string) {
	t.Helper()
	return startMCPTestDaemonWithOptions(t, mode, script, Options{})
}

func startMCPTestDaemonWithOptions(t *testing.T, mode, script string, opts Options) (string, *testClient, string) {
	t.Helper()
	root := shortTempDir(t)
	workspace := mcpProjectWorkspace(t, root)
	t.Setenv("CAKE_CHROME_TEST_PROMPT", filepath.Join(root, "prompt"))
	t.Setenv("CAKE_CHROME_TEST_SERVE_LOG", filepath.Join(root, "serve.log"))
	t.Setenv("CAKE_CHROME_TEST_MCP", mode)
	t.Setenv("CAKE_CHROME_TEST_MCP_RELEASE", filepath.Join(root, "mcp-release"))
	t.Setenv("CAKE_CHROME_TEST_TURN_STARTED", filepath.Join(root, "turn-started"))
	t.Setenv("CAKE_CHROME_TEST_TURN_RELEASE", filepath.Join(root, "turn-release"))
	binary := writeCake(t, root, script)
	ctx, cancel := context.WithCancel(context.Background())
	socket, wait := startDaemonWithOptions(t, ctx, root, binary, opts)
	t.Cleanup(func() {
		cancel()
		wait()
	})
	conn := dial(t, socket)
	t.Cleanup(func() { _ = conn.Close() })
	sendHelloWithConversation(t, conn, 0, "conv-a")
	expectIdleState(t, conn, nil)
	return workspace, conn, socket
}

func startMCPOwnerTurn(t *testing.T, conn *testClient, conversationID, workspace, requestID string) protocol.MCPStatus {
	t.Helper()
	sendClient(t, conn, protocol.ClientMessage{
		V:              1,
		Type:           "prompt",
		RequestID:      requestID,
		ConversationID: conversationID,
		Prompt:         "List tools.",
		Workspace:      workspace,
	})
	initial, _ := waitInitialMCP(t, conn)
	terminal := readTerminalEvent(t, conn)
	if terminal.Type != "turn.completed" {
		t.Fatalf("owner prompt terminal = %+v", terminal)
	}
	return initial
}

func waitForMCPError(t *testing.T, conn *testClient, requestID string) (protocol.ServerMessage, []protocol.MCPStatus) {
	t.Helper()
	var snapshots []protocol.MCPStatus
	for {
		message := readServer(t, conn)
		if message.Type == "mcp_status" && message.MCP != nil {
			snapshots = append(snapshots, *message.MCP)
			continue
		}
		if message.Type == "mcp_reconnect_result" {
			t.Fatalf("unexpected reconnect result while waiting for %s: %+v", requestID, message)
		}
		if message.Type == "error" {
			if message.RequestID != requestID {
				t.Fatalf("unexpected error while waiting for %s: %+v", requestID, message)
			}
			return message, snapshots
		}
	}
}

func mcpSnapshotCleared(snapshot protocol.MCPStatus) bool {
	return snapshot.Owner == "" && snapshot.Pending == "" && len(snapshot.Servers) == 0
}

func hasClearedMCPSnapshot(snapshots []protocol.MCPStatus) bool {
	for _, snapshot := range snapshots {
		if mcpSnapshotCleared(snapshot) {
			return true
		}
	}
	return false
}

func readAttachedState(t *testing.T, socket, conversationID string) protocol.ServerMessage {
	t.Helper()
	conn := dial(t, socket)
	defer conn.Close()
	sendHelloWithConversation(t, conn, 0, conversationID)
	for {
		message := readServer(t, conn)
		if message.Type == "state" {
			if message.Operation == nil {
				t.Fatal("state omitted operation")
			}
			return message
		}
		if message.Type == "error" {
			t.Fatalf("state lookup failed: %+v", message)
		}
	}
}

func waitForPendingMCP(t *testing.T, conn *testClient, server string) protocol.MCPStatus {
	t.Helper()
	for {
		message := readServer(t, conn)
		if message.Type == "error" {
			t.Fatalf("error while waiting for pending %s: %+v", server, message)
		}
		if message.Type == "mcp_status" && message.MCP != nil && message.MCP.Pending == server {
			return *message.MCP
		}
	}
}

func waitForClearedMCPStatus(t *testing.T, conn *testClient, afterRevision uint64) protocol.MCPStatus {
	t.Helper()
	for {
		message := readServer(t, conn)
		if message.Type == "error" {
			t.Fatalf("error while waiting for cleared MCP status: %+v", message)
		}
		if message.Type == "mcp_reconnect_result" {
			t.Fatalf("unexpected reconnect result while waiting for clear: %+v", message)
		}
		if message.Type == "mcp_status" && message.MCP != nil && mcpSnapshotCleared(*message.MCP) && message.MCP.Revision > afterRevision {
			return *message.MCP
		}
	}
}

func readMCPSnapshot(t *testing.T, conn *testClient, label string) protocol.MCPStatus {
	t.Helper()
	for {
		message := readServer(t, conn)
		if message.Type == "error" {
			t.Fatalf("%s: server error: %+v", label, message)
		}
		if message.Type == "mcp_status" && message.MCP != nil {
			if message.ConversationID != "conv-a" {
				t.Fatalf("%s: mcp_status conversation_id = %q", label, message.ConversationID)
			}
			return *message.MCP
		}
	}
}

func mcpServersByName(snapshot protocol.MCPStatus) map[string]protocol.MCPServerStatus {
	result := make(map[string]protocol.MCPServerStatus, len(snapshot.Servers))
	for _, server := range snapshot.Servers {
		result[server.Server] = server
	}
	return result
}

func waitInitialMCP(t *testing.T, conn *testClient) (protocol.MCPStatus, []protocol.MCPStatus) {
	t.Helper()
	var snapshots []protocol.MCPStatus
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		message := readServer(t, conn)
		if message.Type == "error" {
			t.Fatalf("initial MCP status error: %+v", message)
		}
		if message.Type != "mcp_status" || message.MCP == nil {
			continue
		}
		snapshots = append(snapshots, *message.MCP)
		if len(message.MCP.Servers) > 0 {
			return *message.MCP, snapshots
		}
	}
	t.Fatalf("timed out waiting for initial MCP failure: %+v", snapshots)
	return protocol.MCPStatus{}, snapshots
}

func TestProjectMCPStatusCoalescesRestoresAndRoutesByConversation(t *testing.T) {
	workspace, connA, socket := startMCPTestDaemon(t, "status")
	connB := dial(t, socket)
	defer connB.Close()
	sendHelloWithConversation(t, connB, 0, "conv-b")
	expectIdleState(t, connB, nil)

	sendClient(t, connA, protocol.ClientMessage{
		V:              1,
		Type:           "prompt",
		RequestID:      "mcp-turn",
		ConversationID: "conv-a",
		Prompt:         "List tools.",
		Workspace:      workspace,
	})
	initial, snapshots := waitInitialMCP(t, connA)
	servers := mcpServersByName(initial)
	if len(servers) != 1 {
		t.Fatalf("initial MCP servers = %+v, want only xapi", initial.Servers)
	}
	xapi := servers["xapi"]
	if initial.Owner == "" || !initial.Reconnect || xapi.State != "unavailable" ||
		xapi.Reason != "initialize_timeout" || xapi.Hint != "Run xurl auth login" {
		t.Fatalf("initial MCP snapshot = %+v", initial)
	}
	nonEmpty := 0
	var previousRevision uint64
	for _, snapshot := range snapshots {
		if snapshot.Revision <= previousRevision {
			t.Fatalf("MCP revisions did not advance: %+v", snapshots)
		}
		previousRevision = snapshot.Revision
		if len(snapshot.Servers) > 0 {
			nonEmpty++
		}
	}
	if nonEmpty != 1 {
		t.Fatalf("duplicate unavailable status produced %d non-empty snapshots: %+v", nonEmpty, snapshots)
	}

	var terminal *protocol.Event
	for terminal == nil {
		message := readServer(t, connA)
		if message.Type == "error" {
			t.Fatalf("turn error: %+v", message)
		}
		if message.Type == "event" && message.Event != nil &&
			(message.Event.Type == "turn.completed" || message.Event.Type == "turn.failed") {
			terminal = message.Event
		}
	}
	if terminal.Type != "turn.completed" {
		t.Fatalf("terminal = %+v", terminal)
	}

	// Another window receives no MCP state from conv-a.
	sendClient(t, connB, protocol.ClientMessage{V: 1, Type: "ping", RequestID: "other-sync"})
	for {
		message := readServer(t, connB)
		if message.Type == "pong" && message.RequestID == "other-sync" {
			break
		}
		if message.Type == "mcp_status" || message.Type == "mcp_reconnect_result" {
			t.Fatalf("MCP frame leaked to another conversation: %+v", message)
		}
		if message.Type == "state" && message.MCP != nil {
			t.Fatalf("MCP state leaked to another conversation: %+v", message)
		}
	}

	// A reconnecting panel restores the latest status through its state
	// snapshot without any MCP frame entering replay history.
	restored := dial(t, socket)
	defer restored.Close()
	sendHelloWithConversation(t, restored, 0, "conv-a")
	var restoredState *protocol.ServerMessage
	for {
		message := readServer(t, restored)
		if message.Type == "mcp_status" {
			t.Fatalf("mcp_status was stored and replayed: %+v", message)
		}
		if message.Type == "state" {
			restoredState = &message
			break
		}
	}
	if restoredState.MCP == nil || restoredState.MCP.Owner != initial.Owner ||
		!restoredState.MCP.Reconnect || len(restoredState.MCP.Servers) != 1 ||
		restoredState.MCP.Servers[0].Server != "xapi" {
		t.Fatalf("restored state MCP = %+v", restoredState.MCP)
	}
}

func TestProjectMCPReconnectFailureRecoveryRejectionAndOwnerReplacement(t *testing.T) {
	workspace, conn, _ := startMCPTestDaemon(t, "retry")
	sendClient(t, conn, protocol.ClientMessage{
		V:              1,
		Type:           "prompt",
		RequestID:      "mcp-turn-1",
		ConversationID: "conv-a",
		Prompt:         "List tools.",
		Workspace:      workspace,
	})
	initial, _ := waitInitialMCP(t, conn)
	owner := initial.Owner
	if owner == "" || !initial.Reconnect || len(initial.Servers) != 2 {
		t.Fatalf("initial retry snapshot = %+v", initial)
	}
	for {
		message := readServer(t, conn)
		if message.Type == "error" {
			t.Fatalf("turn error: %+v", message)
		}
		if message.Type == "event" && message.Event != nil && message.Event.Type == "turn.completed" {
			break
		}
	}

	// First reconnect reports an unchanged failure and remains visible.
	sendClient(t, conn, protocol.ClientMessage{
		V:              1,
		Type:           "mcp_reconnect",
		RequestID:      "reconnect-1",
		ConversationID: "conv-a",
		Owner:          owner,
		Server:         "xapi",
	})
	var pendingStatus bool
	var failedResult *protocol.MCPReconnectResult
	var failedSnapshot *protocol.MCPStatus
	for failedResult == nil {
		message := readServer(t, conn)
		if message.Type == "error" {
			t.Fatalf("unexpected reconnect error: %+v", message)
		}
		if message.Type == "mcp_status" && message.MCP != nil {
			snapshot := *message.MCP
			if snapshot.Pending == "xapi" {
				pendingStatus = true
			} else if pendingStatus && snapshot.Pending == "" {
				failedSnapshot = &snapshot
			}
		}
		if message.Type == "mcp_reconnect_result" && message.MCPReconnectResult != nil {
			failedResult = message.MCPReconnectResult
		}
	}
	if !pendingStatus || failedSnapshot == nil || failedSnapshot.Owner != owner ||
		len(mcpServersByName(*failedSnapshot)) != 2 {
		t.Fatalf("failed reconnect snapshots: pending=%v final=%+v", pendingStatus, failedSnapshot)
	}
	if failedResult.RequestID != "reconnect-1" || failedResult.Owner != owner ||
		failedResult.Server != "xapi" || failedResult.State != "unavailable" ||
		failedResult.Reason != "initialize_timeout" {
		t.Fatalf("failed reconnect result = %+v", failedResult)
	}

	// The next explicit attempt recovers xapi and clears its warning.
	sendClient(t, conn, protocol.ClientMessage{
		V:              1,
		Type:           "mcp_reconnect",
		RequestID:      "reconnect-2",
		ConversationID: "conv-a",
		Owner:          owner,
		Server:         "xapi",
	})
	var recoveredResult *protocol.MCPReconnectResult
	var finalSnapshot *protocol.MCPStatus
	for recoveredResult == nil {
		message := readServer(t, conn)
		if message.Type == "error" {
			t.Fatalf("unexpected recovery error: %+v", message)
		}
		if message.Type == "mcp_status" && message.MCP != nil {
			snapshot := *message.MCP
			if snapshot.Pending == "" {
				finalSnapshot = &snapshot
			}
		}
		if message.Type == "mcp_reconnect_result" && message.MCPReconnectResult != nil &&
			message.MCPReconnectResult.RequestID == "reconnect-2" {
			recoveredResult = message.MCPReconnectResult
		}
	}
	if recoveredResult.State != "ready" || recoveredResult.Owner != owner {
		t.Fatalf("recovered result = %+v", recoveredResult)
	}
	if finalSnapshot == nil || len(finalSnapshot.Servers) != 1 || finalSnapshot.Servers[0].Server != "reject" {
		t.Fatalf("final recovery snapshot = %+v", finalSnapshot)
	}

	// A node-side rejection becomes one safe fixed error, without raw stderr.
	sendClient(t, conn, protocol.ClientMessage{
		V:              1,
		Type:           "mcp_reconnect",
		RequestID:      "reconnect-reject",
		ConversationID: "conv-a",
		Owner:          owner,
		Server:         "reject",
	})
	var rejection *protocol.ServerMessage
	for rejection == nil {
		message := readServer(t, conn)
		if message.Type == "mcp_status" {
			continue
		}
		if message.Type == "error" {
			rejection = &message
			break
		}
		t.Fatalf("unexpected frame while waiting for rejection: %+v", message)
	}
	if rejection.RequestID != "reconnect-reject" || rejection.Code != "unknown_mcp_server" {
		t.Fatalf("rejection = %+v", rejection)
	}
	if strings.Contains(rejection.Message, "TOPSECRET") || strings.Contains(rejection.Message, "stderr") {
		t.Fatalf("rejection leaked raw stderr: %+v", rejection)
	}

	// New Session retires the owner and publishes an empty snapshot.
	sendClient(t, conn, protocol.ClientMessage{
		V:              1,
		Type:           "new_session",
		RequestID:      "new-owner",
		ConversationID: "conv-a",
	})
	var cleared *protocol.MCPStatus
	for cleared == nil {
		message := readServer(t, conn)
		if message.Type != "mcp_status" || message.MCP == nil {
			continue
		}
		if message.MCP.Owner == "" && len(message.MCP.Servers) == 0 {
			clear := *message.MCP
			cleared = &clear
		}
	}
	if cleared.Revision <= finalSnapshot.Revision {
		t.Fatalf("owner retirement revision = %+v", cleared)
	}

	// A fresh prompt starts a new owner with a new opaque identity. A stale
	// token from the retired owner is rejected without reaching the new owner.
	sendClient(t, conn, protocol.ClientMessage{
		V:              1,
		Type:           "prompt",
		RequestID:      "mcp-turn-2",
		ConversationID: "conv-a",
		Prompt:         "List tools again.",
		Workspace:      workspace,
	})
	second, _ := waitInitialMCP(t, conn)
	if second.Owner == "" || second.Owner == owner {
		t.Fatalf("replacement owner token = %q, previous %q", second.Owner, owner)
	}
	serveLog := filepath.Join(filepath.Dir(workspace), "serve.log")
	before := serveLogCount(t, serveLog, "mcp_reconnect ")
	sendClient(t, conn, protocol.ClientMessage{
		V:              1,
		Type:           "mcp_reconnect",
		RequestID:      "stale-reconnect",
		ConversationID: "conv-a",
		Owner:          owner,
		Server:         "xapi",
	})
	for {
		message := readServer(t, conn)
		if message.Type == "error" {
			if message.RequestID != "stale-reconnect" || message.Code != "mcp_status_stale" {
				t.Fatalf("stale reconnect error = %+v", message)
			}
			break
		}
		if message.Type == "mcp_reconnect_result" || message.Type == "mcp_status" {
			t.Fatalf("stale reconnect was forwarded: %+v", message)
		}
	}
	time.Sleep(50 * time.Millisecond)
	if after := serveLogCount(t, serveLog, "mcp_reconnect "); after != before {
		t.Fatalf("stale reconnect reached the replacement owner: %d -> %d", before, after)
	}
}

func TestProjectMCPOlderOwnerExplainsUnsupportedReconnect(t *testing.T) {
	t.Setenv("CAKE_CHROME_TEST_MCP_NO_RECONNECT", "1")
	workspace, conn, _ := startMCPTestDaemon(t, "status")
	sendClient(t, conn, protocol.ClientMessage{
		V:              1,
		Type:           "prompt",
		RequestID:      "older-owner",
		ConversationID: "conv-a",
		Prompt:         "List tools.",
		Workspace:      workspace,
	})
	initial, _ := waitInitialMCP(t, conn)
	if initial.Owner == "" || initial.Reconnect {
		t.Fatalf("older owner snapshot = %+v", initial)
	}
	sendClient(t, conn, protocol.ClientMessage{
		V:              1,
		Type:           "mcp_reconnect",
		RequestID:      "unsupported",
		ConversationID: "conv-a",
		Owner:          initial.Owner,
		Server:         "xapi",
	})
	for {
		message := readServer(t, conn)
		if message.Type == "error" {
			if message.RequestID != "unsupported" || message.Code != "mcp_reconnect_unsupported" {
				t.Fatalf("unsupported reconnect error = %+v", message)
			}
			break
		}
		if message.Type == "mcp_reconnect_result" {
			t.Fatalf("older owner received reconnect frame: %+v", message)
		}
	}
}

const blockingServeCake = `#!/bin/sh
set -eu
cat > "${CAKE_CHROME_TEST_PROMPT:-/dev/null}"
printf 'started\n' > "$CAKE_CHROME_TEST_TURN_STARTED"
printf '%s\n' '{"type":"task_start","session_id":"11111111-1111-4111-8111-111111111111","task_id":"t1"}'
while [ ! -f "$CAKE_CHROME_TEST_TURN_RELEASE" ]; do sleep 0.02; done
printf '%s\n' '{"type":"message","task_id":"t1","role":"assistant","content":"Done","id":"msg-1"}'
printf '%s\n' '{"type":"task_complete","task_id":"t1","session_id":"11111111-1111-4111-8111-111111111111","subtype":"success","is_error":false,"duration_ms":5,"turn_count":1,"result":"Done"}'
`

func TestProjectMCPReconnectBusyAndActiveTurnContinues(t *testing.T) {
	workspace, conn, _ := startMCPTestDaemonWith(t, "gated", blockingServeCake)
	base := filepath.Dir(workspace)
	turnStarted := filepath.Join(base, "turn-started")
	turnRelease := filepath.Join(base, "turn-release")
	mcpRelease := filepath.Join(base, "mcp-release")
	serveLog := filepath.Join(base, "serve.log")

	sendClient(t, conn, protocol.ClientMessage{
		V:              1,
		Type:           "prompt",
		RequestID:      "mcp-active-turn",
		ConversationID: "conv-a",
		Prompt:         "List tools.",
		Workspace:      workspace,
	})
	var initial *protocol.MCPStatus
	for initial == nil {
		message := readServer(t, conn)
		if message.Type == "error" {
			t.Fatalf("turn error: %+v", message)
		}
		if message.Type == "mcp_status" && message.MCP != nil && len(message.MCP.Servers) > 0 {
			snapshot := *message.MCP
			initial = &snapshot
		}
	}
	owner := initial.Owner
	if owner == "" || !initial.Reconnect {
		t.Fatalf("initial MCP snapshot = %+v", initial)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		if _, err := os.Stat(turnStarted); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("timed out waiting for the fake turn to start")
		}
		time.Sleep(10 * time.Millisecond)
	}

	sendClient(t, conn, protocol.ClientMessage{
		V:              1,
		Type:           "mcp_reconnect",
		RequestID:      "active-reconnect-1",
		ConversationID: "conv-a",
		Owner:          owner,
		Server:         "xapi",
	})
	var pending *protocol.MCPStatus
	for pending == nil {
		message := readServer(t, conn)
		if message.Type == "error" {
			t.Fatalf("unexpected reconnect error: %+v", message)
		}
		if message.Type == "mcp_status" && message.MCP != nil && message.MCP.Pending == "xapi" {
			snapshot := *message.MCP
			pending = &snapshot
		}
	}

	sendClient(t, conn, protocol.ClientMessage{
		V:              1,
		Type:           "mcp_reconnect",
		RequestID:      "active-reconnect-busy",
		ConversationID: "conv-a",
		Owner:          owner,
		Server:         "xapi",
	})
	busyRejected := false
	for !busyRejected {
		message := readServer(t, conn)
		if message.Type == "error" {
			if message.RequestID != "active-reconnect-busy" || message.Code != "mcp_reconnect_busy" {
				t.Fatalf("busy reconnect error = %+v", message)
			}
			busyRejected = true
			continue
		}
		if message.Type == "mcp_reconnect_result" ||
			(message.Type == "mcp_status" && message.MCP != nil && message.MCP.Pending == "") {
			t.Fatalf("reconnect settled while the request was gated: %+v", message)
		}
	}

	if err := os.WriteFile(turnRelease, []byte("release"), 0o600); err != nil {
		t.Fatal(err)
	}
	turnCompleted := false
	for !turnCompleted {
		message := readServer(t, conn)
		if message.Type == "error" {
			t.Fatalf("turn error: %+v", message)
		}
		if message.Type == "event" && message.Event != nil && message.Event.Type == "turn.completed" {
			if message.Event.IsError {
				t.Fatalf("turn completed with error: %+v", message.Event)
			}
			turnCompleted = true
		}
		if message.Type == "mcp_reconnect_result" ||
			(message.Type == "mcp_status" && message.MCP != nil && message.MCP.Pending == "") {
			t.Fatalf("reconnect settled before the turn completed: %+v", message)
		}
	}
	waitServeLog(t, serveLog, "mcp_reconnect ", 1)
	if serveLogCount(t, serveLog, "mcp_reconnect ") != 1 {
		t.Fatalf("gated reconnect reached cake serve:\n%s", readFileEventually(t, serveLog))
	}
	if serveLogCount(t, serveLog, "interrupt") != 0 {
		t.Fatalf("reconnect interrupted the active turn:\n%s", readFileEventually(t, serveLog))
	}

	if err := os.WriteFile(mcpRelease, []byte("release"), 0o600); err != nil {
		t.Fatal(err)
	}
	var result *protocol.MCPReconnectResult
	var recovered *protocol.MCPStatus
	for result == nil {
		message := readServer(t, conn)
		if message.Type == "error" {
			t.Fatalf("recovery error: %+v", message)
		}
		if message.Type == "mcp_status" && message.MCP != nil && message.MCP.Pending == "" && len(message.MCP.Servers) == 0 {
			snapshot := *message.MCP
			recovered = &snapshot
		}
		if message.Type == "mcp_reconnect_result" && message.MCPReconnectResult != nil {
			result = message.MCPReconnectResult
		}
	}
	if result.RequestID != "active-reconnect-1" || result.Owner != owner || result.State != "ready" {
		t.Fatalf("active-turn reconnect result = %+v", result)
	}
	if recovered == nil || recovered.Owner != owner || len(recovered.Servers) != 0 {
		t.Fatalf("active-turn recovery snapshot = %+v", recovered)
	}
}

func TestProjectMCPReconnectRevalidatesWorkspaceAuthorization(t *testing.T) {
	t.Run("removed workspace retires affected owner only", func(t *testing.T) {
		workspace, connA, socket := startMCPTestDaemon(t, "status")
		root := filepath.Dir(workspace)
		initialA := startMCPOwnerTurn(t, connA, "conv-a", workspace, "turn-a")

		otherDir := filepath.Join(root, "other-project")
		if err := os.MkdirAll(otherDir, 0o755); err != nil {
			t.Fatal(err)
		}
		other, err := config.AddWorkspace(root, otherDir, "other")
		if err != nil {
			t.Fatal(err)
		}
		connB := dial(t, socket)
		defer connB.Close()
		sendHelloWithConversation(t, connB, 0, "conv-b")
		expectIdleState(t, connB, nil)
		initialB := startMCPOwnerTurn(t, connB, "conv-b", other.Path, "turn-b")

		serveLog := filepath.Join(root, "serve.log")
		before := serveLogCount(t, serveLog, "mcp_reconnect ")
		if _, err := config.RemoveWorkspace(root, workspace); err != nil {
			t.Fatal(err)
		}
		sendClient(t, connA, protocol.ClientMessage{
			V:              1,
			Type:           "mcp_reconnect",
			RequestID:      "revoked-a",
			ConversationID: "conv-a",
			Owner:          initialA.Owner,
			Server:         "xapi",
		})
		response, snapshots := waitForMCPError(t, connA, "revoked-a")
		if response.Code != "workspace_not_allowed" || response.Message != clientErrorWorkspaceNotAllowed {
			t.Fatalf("revoked reconnect response = %+v", response)
		}
		if !hasClearedMCPSnapshot(snapshots) {
			t.Fatalf("revoked owner did not publish a cleared snapshot: %+v", snapshots)
		}
		if after := serveLogCount(t, serveLog, "mcp_reconnect "); after != before {
			t.Fatalf("revoked reconnect reached Cake serve: %d -> %d", before, after)
		}
		reattached := readAttachedState(t, socket, "conv-a")
		if reattached.MCP == nil || !mcpSnapshotCleared(*reattached.MCP) || reattached.Operation.SessionID != "" {
			t.Fatalf("reattached revoked conversation state = %+v", reattached)
		}

		sendClient(t, connB, protocol.ClientMessage{
			V:              1,
			Type:           "mcp_reconnect",
			RequestID:      "allowed-b",
			ConversationID: "conv-b",
			Owner:          initialB.Owner,
			Server:         "xapi",
		})
		var result *protocol.MCPReconnectResult
		for result == nil {
			message := readServer(t, connB)
			if message.Type == "error" {
				t.Fatalf("unaffected conversation reconnect error: %+v", message)
			}
			if message.Type == "mcp_reconnect_result" && message.MCPReconnectResult != nil {
				result = message.MCPReconnectResult
			}
		}
		if result.RequestID != "allowed-b" || result.Owner != initialB.Owner || result.State != "ready" {
			t.Fatalf("unaffected conversation reconnect result = %+v", result)
		}
		if after := serveLogCount(t, serveLog, "mcp_reconnect "); after != before+1 {
			t.Fatalf("unaffected conversation reconnect writes = %d, want %d", after, before+1)
		}
	})

	t.Run("unavailable allowlist fails closed", func(t *testing.T) {
		workspace, conn, socket := startMCPTestDaemon(t, "status")
		root := filepath.Dir(workspace)
		initial := startMCPOwnerTurn(t, conn, "conv-a", workspace, "turn-a")
		serveLog := filepath.Join(root, "serve.log")
		before := serveLogCount(t, serveLog, "mcp_reconnect ")
		if err := os.WriteFile(config.WorkspacesPath(root), []byte("{broken"), 0o600); err != nil {
			t.Fatal(err)
		}
		sendClient(t, conn, protocol.ClientMessage{
			V:              1,
			Type:           "mcp_reconnect",
			RequestID:      "unavailable-allowlist",
			ConversationID: "conv-a",
			Owner:          initial.Owner,
			Server:         "xapi",
		})
		response, snapshots := waitForMCPError(t, conn, "unavailable-allowlist")
		if response.Code != "workspaces_unavailable" || response.Message != clientErrorWorkspacesUnavailable {
			t.Fatalf("unavailable allowlist response = %+v", response)
		}
		if !hasClearedMCPSnapshot(snapshots) {
			t.Fatalf("unavailable allowlist did not clear owner status: %+v", snapshots)
		}
		if after := serveLogCount(t, serveLog, "mcp_reconnect "); after != before {
			t.Fatalf("reconnect with unavailable allowlist reached Cake serve: %d -> %d", before, after)
		}
		reattached := readAttachedState(t, socket, "conv-a")
		if reattached.MCP == nil || !mcpSnapshotCleared(*reattached.MCP) {
			t.Fatalf("reattached state after unavailable allowlist = %+v", reattached)
		}
	})

	t.Run("changed workspace path fails closed", func(t *testing.T) {
		workspace, conn, socket := startMCPTestDaemon(t, "status")
		root := filepath.Dir(workspace)
		initial := startMCPOwnerTurn(t, conn, "conv-a", workspace, "turn-a")
		otherDir := filepath.Join(root, "redirected-project")
		if err := os.MkdirAll(otherDir, 0o755); err != nil {
			t.Fatal(err)
		}
		other, err := config.AddWorkspace(root, otherDir, "other")
		if err != nil {
			t.Fatal(err)
		}
		if err := os.RemoveAll(workspace); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(other.Path, workspace); err != nil {
			t.Fatal(err)
		}
		serveLog := filepath.Join(root, "serve.log")
		before := serveLogCount(t, serveLog, "mcp_reconnect ")
		sendClient(t, conn, protocol.ClientMessage{
			V:              1,
			Type:           "mcp_reconnect",
			RequestID:      "redirected-workspace",
			ConversationID: "conv-a",
			Owner:          initial.Owner,
			Server:         "xapi",
		})
		response, snapshots := waitForMCPError(t, conn, "redirected-workspace")
		if response.Code != "workspace_not_allowed" || response.Message != clientErrorWorkspaceNotAllowed {
			t.Fatalf("changed workspace response = %+v", response)
		}
		if !hasClearedMCPSnapshot(snapshots) {
			t.Fatalf("changed workspace did not clear owner status: %+v", snapshots)
		}
		if after := serveLogCount(t, serveLog, "mcp_reconnect "); after != before {
			t.Fatalf("reconnect after workspace path change reached Cake serve: %d -> %d", before, after)
		}
		reattached := readAttachedState(t, socket, "conv-a")
		if reattached.Operation.SessionID != "" || reattached.MCP == nil || !mcpSnapshotCleared(*reattached.MCP) {
			t.Fatalf("reattached state after changed workspace = %+v", reattached)
		}
		sendClient(t, conn, protocol.ClientMessage{V: 1, Type: "ping", RequestID: "sync"})
		waitForPong(t, conn, "sync")
	})

	t.Run("stale token rejected and authorized reconnect succeeds", func(t *testing.T) {
		workspace, conn, socket := startMCPTestDaemon(t, "status")
		root := filepath.Dir(workspace)
		initial := startMCPOwnerTurn(t, conn, "conv-a", workspace, "turn-a")
		serveLog := filepath.Join(root, "serve.log")
		before := serveLogCount(t, serveLog, "mcp_reconnect ")
		sendClient(t, conn, protocol.ClientMessage{
			V:              1,
			Type:           "mcp_reconnect",
			RequestID:      "stale-token",
			ConversationID: "conv-a",
			Owner:          "mcp-stale",
			Server:         "xapi",
		})
		response, snapshots := waitForMCPError(t, conn, "stale-token")
		if response.Code != "mcp_status_stale" || response.Message != clientErrorMCPStatusStale {
			t.Fatalf("stale token response = %+v", response)
		}
		if hasClearedMCPSnapshot(snapshots) {
			t.Fatalf("stale token retired the current owner: %+v", snapshots)
		}
		if after := serveLogCount(t, serveLog, "mcp_reconnect "); after != before {
			t.Fatalf("stale token reached Cake serve: %d -> %d", before, after)
		}
		current := readAttachedState(t, socket, "conv-a")
		if current.MCP == nil || current.MCP.Owner != initial.Owner || len(current.MCP.Servers) != 1 {
			t.Fatalf("current owner status after stale token = %+v", current.MCP)
		}

		sendClient(t, conn, protocol.ClientMessage{
			V:              1,
			Type:           "mcp_reconnect",
			RequestID:      "authorized",
			ConversationID: "conv-a",
			Owner:          initial.Owner,
			Server:         "xapi",
		})
		var result *protocol.MCPReconnectResult
		var final *protocol.MCPStatus
		for result == nil {
			message := readServer(t, conn)
			if message.Type == "error" {
				t.Fatalf("authorized reconnect error: %+v", message)
			}
			if message.Type == "mcp_status" && message.MCP != nil && message.MCP.Pending == "" && len(message.MCP.Servers) == 0 {
				snapshot := *message.MCP
				final = &snapshot
			}
			if message.Type == "mcp_reconnect_result" && message.MCPReconnectResult != nil {
				result = message.MCPReconnectResult
			}
		}
		if result.RequestID != "authorized" || result.Owner != initial.Owner || result.State != "ready" {
			t.Fatalf("authorized reconnect result = %+v", result)
		}
		if final == nil || final.Owner != initial.Owner {
			t.Fatalf("authorized reconnect final snapshot = %+v", final)
		}
		if after := serveLogCount(t, serveLog, "mcp_reconnect "); after != before+1 {
			t.Fatalf("authorized reconnect writes = %d, want %d", after, before+1)
		}
	})
}

func TestProjectMCPStatusSanitizesUnsafeFields(t *testing.T) {
	workspace, conn, _ := startMCPTestDaemon(t, "sanitize")
	sendClient(t, conn, protocol.ClientMessage{
		V:              1,
		Type:           "prompt",
		RequestID:      "sanitize-turn",
		ConversationID: "conv-a",
		Prompt:         "List tools.",
		Workspace:      workspace,
	})
	initial, _ := waitInitialMCP(t, conn)
	if len(initial.Servers) != 1 {
		t.Fatalf("sanitized servers = %+v", initial.Servers)
	}
	alpha := initial.Servers[0]
	if alpha.Server != "alpha" || alpha.Reason != "" || len([]rune(alpha.Hint)) != protocol.MaxMCPHint {
		t.Fatalf("sanitized alpha status = %+v", alpha)
	}
	if strings.Trim(alpha.Hint, "é") != "" {
		t.Fatalf("sanitized hint was not a clean rune prefix: %q", alpha.Hint)
	}
	if strings.Contains(alpha.Reason+alpha.Hint, "TOPSECRET") {
		t.Fatalf("unsafe MCP detail leaked: %+v", alpha)
	}
}

func TestProjectMCPReconnectSuspendsIdleExpiration(t *testing.T) {
	const idleTimeout = 500 * time.Millisecond

	t.Run("slow success keeps owner until settlement then expires", func(t *testing.T) {
		workspace, conn, socket := startMCPTestDaemonWithOptions(t, "gated", normalCake, Options{OwnerIdleTimeout: idleTimeout})
		base := filepath.Dir(workspace)
		serveLog := filepath.Join(base, "serve.log")
		release := filepath.Join(base, "mcp-release")
		initial := startMCPOwnerTurn(t, conn, "conv-a", workspace, "turn-idle-success")

		sendClient(t, conn, protocol.ClientMessage{
			V:              1,
			Type:           "mcp_reconnect",
			RequestID:      "slow-reconnect",
			ConversationID: "conv-a",
			Owner:          initial.Owner,
			Server:         "xapi",
		})
		pending := waitForPendingMCP(t, conn, "xapi")
		if pending.Owner != initial.Owner {
			t.Fatalf("pending reconnect snapshot = %+v", pending)
		}
		time.Sleep(2 * idleTimeout)
		if serveLogCount(t, serveLog, "shutdown") != 0 || serveLogCount(t, serveLog, "exit") != 0 {
			t.Fatalf("idle owner expired while reconnect was pending:\n%s", readFileEventually(t, serveLog))
		}
		state := readAttachedState(t, socket, "conv-a")
		if state.Operation.SessionID == "" || state.MCP == nil || state.MCP.Pending != "xapi" {
			t.Fatalf("pending reconnect state = %+v", state)
		}

		if err := os.WriteFile(release, []byte("release"), 0o600); err != nil {
			t.Fatal(err)
		}
		var result *protocol.MCPReconnectResult
		var final *protocol.MCPStatus
		for result == nil {
			message := readServer(t, conn)
			if message.Type == "error" {
				t.Fatalf("slow reconnect error: %+v", message)
			}
			if message.Type == "mcp_status" && message.MCP != nil && message.MCP.Pending == "" && len(message.MCP.Servers) == 0 {
				snapshot := *message.MCP
				final = &snapshot
			}
			if message.Type == "mcp_reconnect_result" && message.MCPReconnectResult != nil {
				result = message.MCPReconnectResult
			}
		}
		if result.RequestID != "slow-reconnect" || result.Owner != initial.Owner || result.State != "ready" {
			t.Fatalf("slow reconnect result = %+v", result)
		}
		if final == nil || final.Owner != initial.Owner || final.Pending != "" {
			t.Fatalf("slow reconnect final snapshot = %+v", final)
		}

		waitServeLog(t, serveLog, "shutdown", 1)
		waitServeLog(t, serveLog, "exit", 1)
		cleared := waitForClearedMCPStatus(t, conn, final.Revision)
		if cleared.Revision <= final.Revision {
			t.Fatalf("clear revision = %+v, final %+v", cleared, final)
		}
		after := readAttachedState(t, socket, "conv-a")
		if after.Operation.SessionID != "" || after.MCP == nil || !mcpSnapshotCleared(*after.MCP) {
			t.Fatalf("state after settled idle expiry = %+v", after)
		}
	})

	t.Run("failed reconnect restores idle expiry", func(t *testing.T) {
		workspace, conn, _ := startMCPTestDaemonWithOptions(t, "retry", normalCake, Options{OwnerIdleTimeout: idleTimeout})
		base := filepath.Dir(workspace)
		serveLog := filepath.Join(base, "serve.log")
		initial := startMCPOwnerTurn(t, conn, "conv-a", workspace, "turn-idle-failure")

		sendClient(t, conn, protocol.ClientMessage{
			V:              1,
			Type:           "mcp_reconnect",
			RequestID:      "failed-reconnect",
			ConversationID: "conv-a",
			Owner:          initial.Owner,
			Server:         "xapi",
		})
		var result *protocol.MCPReconnectResult
		for result == nil {
			message := readServer(t, conn)
			if message.Type == "error" {
				t.Fatalf("failed reconnect error: %+v", message)
			}
			if message.Type == "mcp_reconnect_result" && message.MCPReconnectResult != nil {
				result = message.MCPReconnectResult
			}
		}
		if result.RequestID != "failed-reconnect" || result.State != "unavailable" {
			t.Fatalf("failed reconnect result = %+v", result)
		}
		waitServeLog(t, serveLog, "shutdown", 1)
		waitServeLog(t, serveLog, "exit", 1)
	})

	t.Run("rejected reconnect restores idle expiry", func(t *testing.T) {
		workspace, conn, _ := startMCPTestDaemonWithOptions(t, "retry", normalCake, Options{OwnerIdleTimeout: idleTimeout})
		base := filepath.Dir(workspace)
		serveLog := filepath.Join(base, "serve.log")
		initial := startMCPOwnerTurn(t, conn, "conv-a", workspace, "turn-idle-rejection")

		sendClient(t, conn, protocol.ClientMessage{
			V:              1,
			Type:           "mcp_reconnect",
			RequestID:      "rejected-reconnect",
			ConversationID: "conv-a",
			Owner:          initial.Owner,
			Server:         "reject",
		})
		response, snapshots := waitForMCPError(t, conn, "rejected-reconnect")
		if response.Code != "unknown_mcp_server" || response.Message != clientErrorMCPUnknown {
			t.Fatalf("rejected reconnect response = %+v", response)
		}
		if len(snapshots) == 0 || snapshots[len(snapshots)-1].Pending != "" {
			t.Fatalf("rejected reconnect snapshots = %+v", snapshots)
		}
		waitServeLog(t, serveLog, "shutdown", 1)
		waitServeLog(t, serveLog, "exit", 1)
	})
}

func TestProjectMCPOwnerExitClearsStatePromptly(t *testing.T) {
	t.Run("idle process exit", func(t *testing.T) {
		dieFile := filepath.Join(t.TempDir(), "die")
		t.Setenv("CAKE_CHROME_TEST_SERVE_DIE", dieFile)
		workspace, conn, socket := startMCPTestDaemon(t, "status")
		base := filepath.Dir(workspace)
		serveLog := filepath.Join(base, "serve.log")
		initial := startMCPOwnerTurn(t, conn, "conv-a", workspace, "turn-idle-exit")

		if err := os.WriteFile(dieFile, []byte("die"), 0o600); err != nil {
			t.Fatal(err)
		}
		cleared := waitForClearedMCPStatus(t, conn, initial.Revision)
		if !mcpSnapshotCleared(cleared) {
			t.Fatalf("idle exit clear = %+v", cleared)
		}
		waitServeLog(t, serveLog, "exit", 1)
		after := readAttachedState(t, socket, "conv-a")
		if after.Operation.SessionID != "" || after.MCP == nil || !mcpSnapshotCleared(*after.MCP) {
			t.Fatalf("state after idle owner exit = %+v", after)
		}
	})

	t.Run("pending process exit", func(t *testing.T) {
		dieFile := filepath.Join(t.TempDir(), "die")
		t.Setenv("CAKE_CHROME_TEST_SERVE_DIE", dieFile)
		workspace, conn, socket := startMCPTestDaemon(t, "gated")
		base := filepath.Dir(workspace)
		serveLog := filepath.Join(base, "serve.log")
		initial := startMCPOwnerTurn(t, conn, "conv-a", workspace, "turn-pending-exit")
		sendClient(t, conn, protocol.ClientMessage{
			V:              1,
			Type:           "mcp_reconnect",
			RequestID:      "pending-exit",
			ConversationID: "conv-a",
			Owner:          initial.Owner,
			Server:         "xapi",
		})
		pending := waitForPendingMCP(t, conn, "xapi")

		if err := os.WriteFile(dieFile, []byte("die"), 0o600); err != nil {
			t.Fatal(err)
		}
		waitForClearedMCPStatus(t, conn, pending.Revision)
		waitServeLog(t, serveLog, "exit", 1)
		if serveLogCount(t, serveLog, "mcp_reconnect ") != 1 {
			t.Fatalf("pending reconnect was not sent once:\n%s", readFileEventually(t, serveLog))
		}
		after := readAttachedState(t, socket, "conv-a")
		if after.Operation.SessionID != "" || after.MCP == nil || !mcpSnapshotCleared(*after.MCP) {
			t.Fatalf("state after pending owner exit = %+v", after)
		}
	})

	t.Run("pending stdout loss", func(t *testing.T) {
		lossFile := filepath.Join(t.TempDir(), "stdout-loss")
		t.Setenv("CAKE_CHROME_TEST_SERVE_STDOUT_LOSS", lossFile)
		workspace, conn, socket := startMCPTestDaemon(t, "gated")
		base := filepath.Dir(workspace)
		serveLog := filepath.Join(base, "serve.log")
		initial := startMCPOwnerTurn(t, conn, "conv-a", workspace, "turn-transport-loss")
		sendClient(t, conn, protocol.ClientMessage{
			V:              1,
			Type:           "mcp_reconnect",
			RequestID:      "transport-loss",
			ConversationID: "conv-a",
			Owner:          initial.Owner,
			Server:         "xapi",
		})
		pending := waitForPendingMCP(t, conn, "xapi")

		if err := os.WriteFile(lossFile, []byte("loss"), 0o600); err != nil {
			t.Fatal(err)
		}
		waitForClearedMCPStatus(t, conn, pending.Revision)
		waitServeLog(t, serveLog, "exit", 1)
		after := readAttachedState(t, socket, "conv-a")
		if after.Operation.SessionID != "" || after.MCP == nil || !mcpSnapshotCleared(*after.MCP) {
			t.Fatalf("state after stdout transport loss = %+v", after)
		}
	})
}

func TestProjectMCPOwnerReplacementAndOtherConversation(t *testing.T) {
	workspace, connA, socket := startMCPTestDaemon(t, "gated")
	root := filepath.Dir(workspace)
	initialA := startMCPOwnerTurn(t, connA, "conv-a", workspace, "turn-replace-a")

	otherDir := filepath.Join(root, "other-project")
	if err := os.MkdirAll(otherDir, 0o755); err != nil {
		t.Fatal(err)
	}
	other, err := config.AddWorkspace(root, otherDir, "other")
	if err != nil {
		t.Fatal(err)
	}
	connB := dial(t, socket)
	defer connB.Close()
	sendHelloWithConversation(t, connB, 0, "conv-b")
	expectIdleState(t, connB, nil)
	initialB := startMCPOwnerTurn(t, connB, "conv-b", other.Path, "turn-other-b")

	sendClient(t, connA, protocol.ClientMessage{
		V:              1,
		Type:           "mcp_reconnect",
		RequestID:      "pending-replaced",
		ConversationID: "conv-a",
		Owner:          initialA.Owner,
		Server:         "xapi",
	})
	pending := waitForPendingMCP(t, connA, "xapi")
	sendClient(t, connA, protocol.ClientMessage{
		V:              1,
		Type:           "new_session",
		RequestID:      "replace-a",
		ConversationID: "conv-a",
	})
	waitForClearedMCPStatus(t, connA, pending.Revision)

	replaced := startMCPOwnerTurn(t, connA, "conv-a", workspace, "turn-replace-a2")
	if replaced.Owner == "" || replaced.Owner == initialA.Owner {
		t.Fatalf("replacement owner token = %q, previous %q", replaced.Owner, initialA.Owner)
	}
	reattachedA := readAttachedState(t, socket, "conv-a")
	if reattachedA.MCP == nil || reattachedA.MCP.Owner != replaced.Owner {
		t.Fatalf("replacement conversation MCP = %+v", reattachedA.MCP)
	}
	reattachedB := readAttachedState(t, socket, "conv-b")
	if reattachedB.MCP == nil || reattachedB.MCP.Owner != initialB.Owner || len(reattachedB.MCP.Servers) != 1 {
		t.Fatalf("unaffected conversation MCP = %+v", reattachedB.MCP)
	}
}

func TestLateServeOwnerExitDoesNotClearReplacement(t *testing.T) {
	d := &Daemon{
		hub:          newHub("test", nil, nil, 0),
		owners:       make(map[string]*conversationOwner),
		mcpRevisions: map[string]uint64{"conv-a": 7},
		mcpKnown:     map[string]bool{"conv-a": true},
	}
	replacement := &conversationOwner{
		conversationID: "conv-a",
		mode:           "project",
		mcpOwnerID:     "mcp-new",
		mcpRegistered:  true,
		mcpServers: map[string]protocol.MCPServerStatus{
			"xapi": {Server: "xapi", State: "unavailable"},
		},
	}
	d.owners["conv-a"] = replacement
	oldOwner := &cake.ServeOwner{}
	old := &conversationOwner{
		conversationID: "conv-a",
		mode:           "project",
		mcpOwnerID:     "mcp-old",
		mcpRegistered:  true,
		owner:          oldOwner,
	}

	d.handleServeOwnerExit(old, oldOwner)

	if d.owners["conv-a"] != replacement {
		t.Fatalf("late owner exit removed replacement: %p", d.owners["conv-a"])
	}
	if d.mcpRevisions["conv-a"] != 7 {
		t.Fatalf("late owner exit changed revision to %d", d.mcpRevisions["conv-a"])
	}
	snapshot := d.mcpSnapshotLocked(replacement, d.mcpRevisionLocked("conv-a"))
	if snapshot.Owner != "mcp-new" || len(snapshot.Servers) != 1 {
		t.Fatalf("replacement snapshot after late exit = %+v", snapshot)
	}
}
