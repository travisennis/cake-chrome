import assert from "node:assert/strict";
import test from "node:test";

import {
  REMOTE_BUSY_REASON,
  SUBMISSION_FAILED,
  SUBMISSION_PENDING,
  SUBMISSION_REJECTED,
  SUBMISSION_UNCONFIRMED,
  errorGuidance,
  eventConversationApplies,
  formatElapsed,
  helloCursor,
  historyEntryView,
  isNearBottom,
  newSessionView,
  operationConversationApplies,
  pendingSendGate,
  resetView,
  sameAttachmentSnapshot,
  sendGate,
  shouldClearComposer,
  stateApplies,
  submissionActions,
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

test("conversation tags filter events and state without breaking old hosts", () => {
  assert.equal(eventConversationApplies({type: "assistant.delta"}, "conv-a"), true);
  assert.equal(eventConversationApplies({conversation_id: "conv-a"}, "conv-a"), true);
  assert.equal(eventConversationApplies({conversation_id: "conv-b"}, "conv-a"), false);
  assert.equal(eventConversationApplies({conversation_id: "conv-a"}, ""), false);
  assert.equal(operationConversationApplies({kind: "turn"}, "conv-a"), true);
  assert.equal(operationConversationApplies({kind: "turn", conversation_id: "conv-a"}, "conv-a"), true);
  assert.equal(operationConversationApplies({kind: "turn", conversation_id: "conv-b"}, "conv-a"), false);
});

test("send gate explains every disabled state", () => {
  assert.match(sendGate({connected: false}).reason, /Connect/);
  assert.match(sendGate({connected: true, busy: true}).reason, /running/);
  assert.match(sendGate({connected: true, replaying: true}).reason, /loading/);
  assert.equal(sendGate({connected: true, remoteBusy: true, prompt: "hello"}).reason, REMOTE_BUSY_REASON);
  assert.match(
    sendGate({connected: true, projectUnsupported: true, prompt: "hello"}).reason,
    /Update cake-chrome-host/,
  );
  assert.match(sendGate({connected: true, mode: "history"}).reason, /new session/);
  assert.match(sendGate({connected: true, prompt: "  "}).reason, /Type a question/);
  assert.match(
    sendGate({connected: true, prompt: "hello", submissionState: SUBMISSION_PENDING}).reason,
    /Waiting for Cake to accept/,
  );
  assert.match(
    sendGate({connected: true, prompt: "hello", submissionState: SUBMISSION_UNCONFIRMED}).reason,
    /unconfirmed/,
  );
  assert.deepEqual(sendGate({connected: true, prompt: "hello"}), {
    disabled: false,
    reason: "",
  });
});

test("pending send gate blocks duplicate submissions only while pending or unconfirmed", () => {
  assert.equal(pendingSendGate(SUBMISSION_PENDING).disabled, true);
  assert.match(pendingSendGate(SUBMISSION_PENDING).reason, /Duplicate sends are ignored/);
  assert.equal(pendingSendGate(SUBMISSION_UNCONFIRMED).disabled, true);
  assert.match(pendingSendGate(SUBMISSION_UNCONFIRMED).reason, /Reconnect, dismiss/);
  assert.equal(pendingSendGate(SUBMISSION_FAILED).disabled, false);
  assert.equal(pendingSendGate(SUBMISSION_REJECTED).disabled, false);
  assert.equal(pendingSendGate("").disabled, false);
});

test("composer clears only while the submitted draft is unchanged", () => {
  assert.equal(shouldClearComposer({current: "question", submitted: "question"}), true);
  assert.equal(shouldClearComposer({current: "new draft", submitted: "question"}), false);
  assert.equal(shouldClearComposer({current: "", submitted: "question"}), false);
  assert.equal(shouldClearComposer({current: " question", submitted: "question"}), false);
});

test("attachment snapshots compare the exact wire pages", () => {
  const left = [{url: "", title: "", text: "body", selection: "selected"}];
  assert.equal(sameAttachmentSnapshot(left, [{url: "", title: "", text: "body", selection: "selected"}]), true);
  assert.equal(sameAttachmentSnapshot(left, [{url: "", title: "", text: "body"}]), false);
  assert.equal(sameAttachmentSnapshot([], []), true);
});

test("submission actions gate retry and edit for drafts and attachments", () => {
  const snapshot = [{url: "https://example.test", title: "Page", text: "body"}];
  const base = {
    state: SUBMISSION_FAILED,
    connected: true,
    busy: false,
    replaying: false,
    composerPrompt: "question",
    submittedPrompt: "question",
    submittedDraft: "question",
    composerPages: snapshot,
    submittedPages: snapshot,
  };
  let actions = submissionActions(base);
  assert.equal(actions.retry.disabled, false);
  assert.equal(actions.edit.disabled, false);
  assert.equal(actions.promptRestorable, true);
  assert.equal(actions.attachmentsRestorable, true);

  actions = submissionActions({...base, connected: false});
  assert.equal(actions.retry.disabled, true);
  assert.match(actions.retry.reason, /Connect/);
  actions = submissionActions({...base, busy: true});
  assert.equal(actions.retry.disabled, true);
  actions = submissionActions({...base, remoteBusy: true});
  assert.equal(actions.retry.disabled, true);
  assert.equal(actions.retry.reason, REMOTE_BUSY_REASON);
  assert.equal(actions.edit.disabled, false);
  actions = submissionActions({...base, replaying: true});
  assert.equal(actions.retry.disabled, true);
  actions = submissionActions({...base, state: SUBMISSION_UNCONFIRMED});
  assert.equal(actions.retry.disabled, true);
  assert.match(actions.retry.reason, /Confirm/);
  assert.equal(actions.edit.disabled, false);
  actions = submissionActions({...base, state: SUBMISSION_PENDING});
  assert.equal(actions.retry.disabled, true);
  assert.equal(actions.edit.disabled, true);
  actions = submissionActions({...base, state: SUBMISSION_REJECTED});
  assert.equal(actions.retry.disabled, false);
  assert.equal(actions.edit.disabled, false);

  actions = submissionActions({...base, composerPrompt: "newer draft"});
  assert.equal(actions.edit.disabled, true);
  assert.match(actions.edit.reason, /newer draft/);
  assert.equal(actions.promptRestorable, false);
  actions = submissionActions({...base, composerPrompt: ""});
  assert.equal(actions.edit.disabled, false);
  assert.equal(actions.promptRestorable, true);
  actions = submissionActions({...base, composerPrompt: "", composerPages: []});
  assert.equal(actions.edit.disabled, false);
  assert.equal(actions.attachmentsRestorable, true);
  actions = submissionActions({
    ...base,
    composerPages: [{url: "https://other.test", title: "Other", text: "new"}],
  });
  assert.equal(actions.edit.disabled, true);
  assert.match(actions.edit.reason, /different attachments/);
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
