import assert from "node:assert/strict";
import test from "node:test";

import {
  errorGuidance,
  formatElapsed,
  helloCursor,
  historyEntryView,
  isNearBottom,
  newSessionView,
  resetView,
  sendGate,
  stateApplies,
  workspaceSwitchView,
} from "../extension/view-state.js";

test("new session keeps the workspace and starts a fresh compose view", () => {
  const next = newSessionView({lastSeq: 41, workspace: "/tmp/project"});
  assert.equal(next.mode, "compose");
  assert.equal(next.viewStartSeq, 41);
  assert.equal(next.viewStartInitialized, true);
  assert.equal(next.currentWorkspace, "/tmp/project");
  assert.equal(next.currentTurn, null);
  assert.equal(next.currentRequest, null);
  assert.equal(next.liveSession, "");
  assert.equal(next.replaySession, "");
  assert.equal(next.replayResumeCommand, "");
  assert.equal(next.busy, false);
  assert.equal(next.replaying, false);
});

test("workspace switch clears the view and targets the new workspace", () => {
  const next = workspaceSwitchView({lastSeq: 12, workspace: "/tmp/other"});
  assert.equal(next.mode, "compose");
  assert.equal(next.selectedWorkspace, "/tmp/other");
  assert.equal(next.currentWorkspace, "/tmp/other");
  assert.equal(next.viewStartSeq, 12);
  assert.equal(next.liveSession, "");
  assert.equal(next.replaySession, "");
});

test("history entry retains the replay-started event and is read-only", () => {
  const next = historyEntryView({
    lastSeq: 20,
    sessionID: "session-1",
    workspace: "/tmp/project",
    replayMode: "project",
  });
  assert.equal(next.mode, "history");
  assert.equal(next.viewStartSeq, 19);
  assert.equal(next.liveSession, "");
  assert.equal(next.replaySession, "session-1");
  assert.equal(next.currentWorkspace, "/tmp/project");
  assert.equal(next.replayMode, "project");
  assert.equal(next.replaying, true);
  assert.equal(next.busy, false);
  assert.equal(next.currentTurn, null);
});

test("reset moves both cursors before the retained stream", () => {
  const next = resetView({oldestSeq: 90, mode: "history"});
  assert.equal(next.mode, "compose");
  assert.equal(next.lastSeq, 89);
  assert.equal(next.viewStartSeq, 89);
  assert.equal(next.viewStartInitialized, true);
  assert.equal(next.replaying, false);
  assert.equal(next.liveSession, "");
  assert.equal(next.replaySession, "");
});

test("reset keeps a live view live", () => {
  const next = resetView({oldestSeq: 9, mode: "live"});
  assert.equal(next.mode, "live");
  assert.equal(next.lastSeq, 8);
  assert.equal(next.viewStartSeq, 8);
});

test("hello uses the latest sequence only when it is positive", () => {
  assert.equal(helloCursor({latestSeq: 44, fallback: 7}), 44);
  assert.equal(helloCursor({latestSeq: 0, fallback: 7}), 7);
  assert.equal(helloCursor({latestSeq: -1, fallback: -2}), 0);
});

test("elapsed formatting keeps a stable clock across minutes and hours", () => {
  assert.equal(formatElapsed(0), "0:00");
  assert.equal(formatElapsed(7_400), "0:07");
  assert.equal(formatElapsed(62_000), "1:02");
  assert.equal(formatElapsed(3_723_000), "1:02:03");
  assert.equal(formatElapsed(-500), "0:00");
  assert.equal(formatElapsed(Number.NaN), "0:00");
});

test("state snapshots apply only when as_of_seq is not stale", () => {
  assert.equal(stateApplies({asOfSeq: 5, lastSeq: 5}), true);
  assert.equal(stateApplies({asOfSeq: 6, lastSeq: 5}), true);
  assert.equal(stateApplies({asOfSeq: 4, lastSeq: 5}), false);
  assert.equal(stateApplies({asOfSeq: 0, lastSeq: 0}), true);
  assert.equal(stateApplies({asOfSeq: -1, lastSeq: 0}), false);
  assert.equal(stateApplies({asOfSeq: undefined, lastSeq: 0}), false);
  assert.equal(stateApplies({asOfSeq: "bad", lastSeq: 0}), false);
});

test("send gate explains every disabled state", () => {
  assert.match(sendGate({connected: false}).reason, /Connect/);
  assert.match(sendGate({connected: true, busy: true}).reason, /running/);
  assert.match(sendGate({connected: true, replaying: true}).reason, /loading/);
  assert.match(
    sendGate({connected: true, projectUnsupported: true, prompt: "hello"}).reason,
    /Update cake-chrome-host/,
  );
  assert.match(sendGate({connected: true, mode: "history"}).reason, /new session/);
  assert.match(sendGate({connected: true, prompt: "  "}).reason, /Type a question/);
  assert.deepEqual(sendGate({connected: true, prompt: "hello"}), {
    disabled: false,
    reason: "",
  });
});

test("near-bottom follows only within the threshold", () => {
  assert.equal(
    isNearBottom({scrollTop: 920, scrollHeight: 1000, clientHeight: 70, threshold: 20}),
    true,
  );
  assert.equal(
    isNearBottom({scrollTop: 700, scrollHeight: 1000, clientHeight: 70, threshold: 20}),
    false,
  );
  assert.equal(isNearBottom({scrollTop: 0, scrollHeight: 0, clientHeight: 0}), true);
});

test("error guidance supplies the right action and command", () => {
  assert.equal(errorGuidance("workspace_not_allowed").section, "workspaces");
  assert.equal(errorGuidance("workspace_not_allowed").action, "settings");
  assert.equal(errorGuidance("workspaces_unavailable").section, "workspaces");
  assert.equal(errorGuidance("environment_unavailable").section, "environment");
  assert.match(errorGuidance("environment_unavailable").command, /doctor/);
  assert.equal(errorGuidance("approval_unavailable"), null);
  assert.equal(errorGuidance("sessions_unavailable").retry, "sessions");
  assert.equal(errorGuidance("session_not_found").retry, "sessions");
  assert.equal(errorGuidance("session_replay_failed").retry, "sessions");
  assert.equal(errorGuidance("busy").action, "stop");
  assert.equal(errorGuidance("unknown"), null);
});
