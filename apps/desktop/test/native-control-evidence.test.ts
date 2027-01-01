// @vitest-environment node
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { REMOTE_ERROR_CODES, parseRemoteErrorCode } from "@agentkib/runtime-protocol";
import { readClaudeDeliveredInputs } from "../../../packages/backend/src/agents/claude/claude-input-delivery";
import { MAX_CLAUDE_TAIL_BYTES } from "../../../packages/backend/src/agents/claude/claude-terminal-turn-evidence";
import { codexControlReason } from "../../../packages/backend/src/agents/codex/control-reasons";
import {
  acceptNativeControlReceipt,
  completeAcceptedStopReceipt,
  isAcceptedStopAwaitingCompletion,
  isPendingNativeReceipt,
  readControlReceipt,
} from "../../../packages/backend/src/control-receipt";
import {
  claimManagedCommand,
  dispatchManagedCommand,
  finishManagedCommand,
  replayManagedCommand,
} from "../../../packages/backend/src/managed-ledger";
import * as transitionAuthorityModule from "../../../packages/backend/src/sessions/transition-authority";
import {
  claudePromptRecorded,
  codexPromptEvidence,
  codexStopRecorded,
} from "../../../packages/backend/src/native-control-evidence";

function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), "agentkib-native-evidence-"));
  onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
  return { dataDir, transcript: join(dataDir, "fixture.jsonl") };
}

it("only confirms a Claude prompt with its own UUID in a complete row of the parent transcript", () => {
  const { transcript } = fixture();
  const sessionId = randomUUID();
  const uuid = randomUUID();
  const prompt = {
    type: "user",
    sessionId,
    uuid,
    message: { role: "user", content: "Same input" },
  };
  const rows = [
    { ...prompt, uuid: randomUUID(), message: { ...prompt.message, content: uuid } },
    { ...prompt, sessionId: randomUUID() },
    { ...prompt, isSidechain: true },
    { ...prompt, isMeta: true },
    { ...prompt, message: { role: "user", content: [{ type: "tool_result" }] } },
  ];
  writeFileSync(transcript, [...rows, prompt].map((row) => JSON.stringify(row)).join("\n"));
  expect(claudePromptRecorded(transcript, sessionId, uuid)).toBe(false);
  appendFileSync(transcript, "\n");
  expect(claudePromptRecorded(transcript, sessionId, uuid)).toBe(true);
});

it("proves delivery of earlier SDK input before completion and of an in-turn or separate-turn steer", async () => {
  const { transcript } = fixture();
  const nativeId = randomUUID();
  const send = randomUUID();
  const steer = randomUUID();
  const nextTurn = randomUUID();
  const scope = { sessionId: nativeId, entrypoint: "sdk-cli" };
  const user = (uuid: string) => ({
    ...scope,
    type: "user",
    uuid,
    message: { role: "user", content: "Synthetic input" },
  });
  const queued = {
    ...scope,
    type: "attachment",
    uuid: randomUUID(),
    attachment: { type: "queued_command", commandMode: "prompt", source_uuid: steer },
  };
  const requests = [
    { requestId: send, kind: "send" },
    { requestId: steer, kind: "steer" },
    { requestId: nextTurn, kind: "steer" },
  ] as const;
  writeFileSync(
    transcript,
    [user(send), queued, user(nextTurn), user(randomUUID())]
      .map((row) => JSON.stringify(row) + "\n")
      .join(""),
  );
  expect(await readClaudeDeliveredInputs(transcript, nativeId, requests)).toEqual(
    new Set([send, steer, nextTurn]),
  );
  expect(
    await readClaudeDeliveredInputs(transcript, nativeId, [{ requestId: steer, kind: "send" }]),
  ).toEqual(new Set());
});

it("requires an exact complete scoped SDK row and never searches before the bounded tail", async () => {
  const { transcript } = fixture();
  const nativeId = randomUUID();
  const requestId = randomUUID();
  const requests = [{ requestId, kind: "steer" }] as const;
  const scope = { sessionId: nativeId, entrypoint: "sdk-cli" };
  const user = {
    ...scope,
    type: "user",
    uuid: requestId,
    message: { role: "user", content: "Synthetic input" },
  };
  const queued = {
    ...scope,
    type: "attachment",
    uuid: randomUUID(),
    attachment: { type: "queued_command", commandMode: "prompt", source_uuid: requestId },
  };
  const forged = [
    { ...user, uuid: randomUUID(), message: { ...user.message, content: requestId } },
    { ...user, sessionId: randomUUID() },
    { ...user, entrypoint: "cli" },
    { ...user, isSidechain: true },
    { ...user, isMeta: true },
    { ...user, isCompactSummary: true },
    { ...user, message: { role: "user", content: [{ type: "tool_result" }] } },
    { ...queued, isSidechain: true },
    { ...queued, sessionId: randomUUID() },
    { ...queued, entrypoint: "cli" },
    { ...queued, attachment: { ...queued.attachment, commandMode: "task-notification" } },
    { ...queued, attachment: { ...queued.attachment, isMeta: true } },
    { ...queued, attachment: { ...queued.attachment, promptRewritten: true } },
  ];
  writeFileSync(
    transcript,
    forged.map((row) => JSON.stringify(row) + "\n").join("") + `{"uuid":"${requestId}"\n`,
  );
  expect(await readClaudeDeliveredInputs(transcript, nativeId, requests)).toEqual(new Set());
  writeFileSync(transcript, JSON.stringify(user) + '\n{"type":"assistant"');
  expect(await readClaudeDeliveredInputs(transcript, nativeId, requests)).toBeUndefined();
  writeFileSync(transcript, JSON.stringify(user) + "\n");
  appendFileSync(
    transcript,
    `{"type":"unknown","content":"${"x".repeat(MAX_CLAUDE_TAIL_BYTES)}"}\n`,
  );
  expect(await readClaudeDeliveredInputs(transcript, nativeId, requests)).toEqual(new Set());
});

it("uses Codex native client and turn IDs without inferring from old user messages or natural completion", () => {
  const { transcript } = fixture();
  const threadId = randomUUID();
  const turnId = randomUUID();
  const requestId = randomUUID();
  const item = { type: "UserMessage", client_id: requestId };
  const prompt = { type: "item_completed", thread_id: threadId, turn_id: turnId, item };
  const append = (...rows: object[]) =>
    appendFileSync(
      transcript,
      rows.map((payload) => JSON.stringify({ type: "event_msg", payload }) + "\n").join(""),
    );
  append(
    { type: "user_message", message: requestId },
    { ...prompt, thread_id: randomUUID() },
    { ...prompt, item: { ...item, client_id: randomUUID(), content: requestId } },
    { ...prompt, type: "item_started" },
    { type: "task_complete", turn_id: turnId },
    { type: "turn_aborted", turn_id: turnId, reason: "replaced" },
    { type: "turn_aborted", turn_id: randomUUID(), reason: "interrupted" },
  );
  expect(codexPromptEvidence(transcript, threadId, requestId)).toBe("missing");
  expect(codexStopRecorded(transcript, turnId)).toBe(false);
  append(prompt, { type: "turn_aborted", turn_id: turnId, reason: "interrupted" });
  expect(codexPromptEvidence(transcript, threadId, requestId)).toBe("matched");
  expect(codexPromptEvidence(transcript, threadId, requestId, turnId)).toBe("matched");
  expect(codexPromptEvidence(transcript, threadId, requestId, randomUUID())).toBe("conflict");
  append(prompt);
  expect(codexPromptEvidence(transcript, threadId, requestId)).toBe("matched");
  append({ ...prompt, turn_id: randomUUID() });
  expect(codexPromptEvidence(transcript, threadId, requestId)).toBe("conflict");
  expect(codexPromptEvidence(transcript, threadId, requestId, turnId)).toBe("conflict");
  expect(codexStopRecorded(transcript, turnId)).toBe(true);
});

it("consumes the native acceptance permit once on the real path", () => {
  const { dataDir } = fixture();
  const requestId = randomUUID();
  const deviceId = "device-a";
  const sessionId = "session-a";
  const runtimeBootId = randomUUID();
  const evidence = { operation: "send", workspaceId: "workspace-a", runtimeBootId };
  claimManagedCommand(dataDir, requestId, sessionId, "fingerprint", deviceId, evidence);
  dispatchManagedCommand(dataDir, requestId);
  const candidate = readControlReceipt(dataDir, { requestId, deviceId });
  if (!isPendingNativeReceipt(candidate)) throw new Error("expected pending receipt");
  let permit: transitionAuthorityModule.TransitionPermit | undefined;
  const original = transitionAuthorityModule.consumeTransitionPermit;
  const spy = vi
    .spyOn(transitionAuthorityModule, "consumeTransitionPermit")
    .mockImplementation((value, ...args) => {
      permit = value;
      return original(value, ...args);
    });
  try {
    expect(acceptNativeControlReceipt(dataDir, deviceId, candidate)).toMatchObject({
      status: "accepted",
    });
    expect(permit).toBeDefined();
    expect(() => original(permit!, "settle", permit!.objectId, ["command:receipt"])).toThrow(
      "transition-permit-mismatch",
    );
    expect(spy).toHaveBeenCalledTimes(1);
    expect(readControlReceipt(dataDir, { requestId, deviceId })).toMatchObject({
      status: "accepted",
    });
  } finally {
    spy.mockRestore();
  }
});

it.each([
  {
    label: "a different runtime boot",
    mutate: (candidate: Record<string, unknown>) => ({
      ...candidate,
      runtimeBootId: randomUUID(),
    }),
  },
  {
    label: "a missing runtime boot",
    mutate: (candidate: Record<string, unknown>) => {
      const missing = { ...candidate };
      delete missing.runtimeBootId;
      return missing;
    },
  },
])("does not settle a native receipt with $label", ({ mutate }) => {
  const { dataDir } = fixture();
  const requestId = randomUUID();
  const deviceId = "device-a";
  const sessionId = "session-a";
  const runtimeBootId = randomUUID();
  claimManagedCommand(dataDir, requestId, sessionId, "fingerprint", deviceId, {
    operation: "send",
    workspaceId: "workspace-a",
    runtimeBootId,
  });
  dispatchManagedCommand(dataDir, requestId);
  const pending = readControlReceipt(dataDir, { requestId, deviceId });
  if (!isPendingNativeReceipt(pending)) throw new Error("expected pending receipt");
  expect(acceptNativeControlReceipt(dataDir, deviceId, mutate(pending))).toMatchObject({
    status: "unknown",
  });
  expect(readControlReceipt(dataDir, { requestId, deviceId })).toMatchObject({
    status: "unknown",
  });
  expect(acceptNativeControlReceipt(dataDir, deviceId, pending)).toMatchObject({
    status: "accepted",
    runtimeBootId,
  });
});

it("settles only the matching dispatched claim and preserves a definite concurrent result", () => {
  const { dataDir } = fixture();
  const requestId = randomUUID();
  const deviceId = "device-a";
  const sessionId = "session-a";
  const params = { requestId, deviceId };
  const originalBootId = randomUUID();
  expect(readControlReceipt(dataDir, params)).toEqual({ found: false, requestId });
  claimManagedCommand(dataDir, requestId, sessionId, "fingerprint", deviceId, {
    operation: "send",
    workspaceId: "workspace-a",
    runtimeBootId: originalBootId,
  });
  const candidate = readControlReceipt(dataDir, params);
  if (!isPendingNativeReceipt(candidate)) throw new Error("expected a pending claim");
  expect(acceptNativeControlReceipt(dataDir, deviceId, candidate)).toMatchObject({
    status: "unknown",
  });
  dispatchManagedCommand(dataDir, requestId);
  expect(acceptNativeControlReceipt(dataDir, "device-b", candidate)).toEqual({
    found: false,
    requestId,
  });
  expect(readControlReceipt(dataDir, params)).toMatchObject({ status: "unknown" });
  expect(acceptNativeControlReceipt(dataDir, deviceId, candidate)).toMatchObject({
    status: "accepted",
    completionObserved: false,
    ack: {
      accepted: true,
      completed: false,
      reconciled: true,
      requestId,
      sessionId,
      runtimeBootId: originalBootId,
    },
  });
  const definite = { accepted: false, controlOutcome: "not-dispatched", reason: "native-refusal" };
  finishManagedCommand(dataDir, requestId, definite);
  expect(acceptNativeControlReceipt(dataDir, deviceId, candidate)).toMatchObject({
    status: "not-dispatched",
    ack: definite,
  });
});

it.each([
  {
    reason: "open /synthetic/private-path: permission denied",
    error: "Refused for /synthetic/private-path",
    publicReason: REMOTE_ERROR_CODES.requestFailed,
  },
  {
    // The retired local allowlist included this spelling; the registered HTTP code uses underscores.
    reason: "control-preflight-rejected",
    error: { message: "Refused for /synthetic/private-path" },
    publicReason: REMOTE_ERROR_CODES.requestFailed,
  },
  {
    reason: "native-session-unconfirmed",
    error: "wrapped exception",
    publicReason: REMOTE_ERROR_CODES.nativeSessionUnconfirmed,
  },
])(
  "projects a stored Codex rejection using only registered reasons",
  ({ reason, error, publicReason }) => {
    const { dataDir } = fixture();
    const requestId = randomUUID();
    const deviceId = "device-a";
    const sessionId = "session-a";
    const fingerprint = "fixture-codex-command";
    const evidence = {
      workspaceId: "workspace-a",
      operation: "send",
      runtimeBootId: "boot-a",
      expectedRevision: 14,
      executionMode: "codex-managed",
    };
    expect(
      claimManagedCommand(dataDir, requestId, sessionId, fingerprint, deviceId, evidence),
    ).toBeNull();
    finishManagedCommand(dataDir, requestId, {
      accepted: false,
      completed: false,
      controlOutcome: "not-dispatched",
      reason,
      error,
      requestId,
      sessionId,
      runtimeBootId: evidence.runtimeBootId,
    });
    const projected = {
      accepted: false,
      completed: false,
      controlOutcome: "not-dispatched",
      reason: publicReason,
      error: publicReason,
      requestId,
      sessionId,
      runtimeBootId: evidence.runtimeBootId,
    };

    expect(codexControlReason(new Error(reason))).toBe(publicReason);
    expect(parseRemoteErrorCode(publicReason)).toBe(publicReason);
    expect(readControlReceipt(dataDir, { requestId, deviceId })).toMatchObject({
      found: true,
      status: "not-dispatched",
      completionObserved: false,
      requestId,
      sessionId,
      ...evidence,
      ack: projected,
    });
    expect(readControlReceipt(dataDir, { requestId, deviceId: "device-b" })).toEqual({
      found: false,
      requestId,
    });
    expect(replayManagedCommand(dataDir, requestId, fingerprint)).toEqual(projected);
    expect(
      claimManagedCommand(dataDir, requestId, sessionId, fingerprint, deviceId, evidence),
    ).toEqual(projected);
  },
);

it("consumes the real completion permit once and rejects a second consume without another write", () => {
  const { dataDir } = fixture();
  const requestId = randomUUID();
  const deviceId = "device-a";
  const sessionId = "session-a";
  const turnId = "turn-a";
  const evidence = {
    operation: "stop",
    workspaceId: "workspace-a",
    executionMode: "codex-managed",
    turnId,
  };
  const accepted = { accepted: true, completed: false, runtimeBootId: randomUUID() };
  claimManagedCommand(dataDir, requestId, sessionId, "fingerprint", deviceId, evidence);
  dispatchManagedCommand(dataDir, requestId);
  finishManagedCommand(dataDir, requestId, accepted);
  const candidate = readControlReceipt(dataDir, { requestId, deviceId });
  if (!isAcceptedStopAwaitingCompletion(candidate)) throw new Error("expected an accepted stop");
  let consumed: transitionAuthorityModule.TransitionPermit | undefined;
  const original = transitionAuthorityModule.consumeTransitionPermit;
  const spy = vi
    .spyOn(transitionAuthorityModule, "consumeTransitionPermit")
    .mockImplementation((permit, ...args) => {
      consumed = permit;
      return original(permit, ...args);
    });
  try {
    expect(completeAcceptedStopReceipt(dataDir, deviceId, candidate)).toMatchObject({
      completionObserved: true,
      ack: { completed: true, completionObserved: true, turnId },
    });
    expect(consumed).toBeDefined();
    expect(() => original(consumed!, "settle", consumed!.objectId, ["command:receipt"])).toThrow(
      "transition-permit-mismatch",
    );
    expect(spy).toHaveBeenCalledTimes(1);
    expect(readControlReceipt(dataDir, { requestId, deviceId })).toMatchObject({
      completionObserved: true,
    });
  } finally {
    spy.mockRestore();
  }
});

it("keeps an AGY stop-shaped receipt out of the Codex completion updater", () => {
  const { dataDir } = fixture();
  const requestId = randomUUID();
  const deviceId = "device-a";
  const sessionId = "agy-session";
  const turnId = "agy-turn";
  const evidence = {
    operation: "stop",
    workspaceId: "workspace-a",
    executionMode: "antigravity-acp-managed",
    turnId,
  };
  const accepted = { accepted: true, completed: false, runtimeBootId: randomUUID() };
  claimManagedCommand(dataDir, requestId, sessionId, "fingerprint", deviceId, evidence);
  dispatchManagedCommand(dataDir, requestId);
  finishManagedCommand(dataDir, requestId, accepted);
  const candidate = readControlReceipt(dataDir, { requestId, deviceId });
  if (!isAcceptedStopAwaitingCompletion(candidate)) throw new Error("expected an accepted stop");

  expect(completeAcceptedStopReceipt(dataDir, deviceId, candidate)).toMatchObject({
    completionObserved: false,
    ack: accepted,
  });
  expect(readControlReceipt(dataDir, { requestId, deviceId })).toMatchObject({
    completionObserved: false,
    ack: accepted,
  });
});

it.each([
  ["sessionId", "other-session"],
  ["workspaceId", "other-workspace"],
  ["executionMode", "other-mode"],
  ["requestId", randomUUID()],
  ["deviceId", "device-b"],
  ["turnId", "turn-b"],
] as const)("rejects stop completion when %s changes", (field, value) => {
  const { dataDir } = fixture();
  const requestId = randomUUID();
  const deviceId = "device-a";
  const sessionId = "session-a";
  const turnId = "turn-a";
  const evidence = {
    operation: "stop",
    workspaceId: "workspace-a",
    executionMode: "codex-managed",
    turnId,
  };
  const accepted = { accepted: true, completed: false, runtimeBootId: randomUUID() };
  claimManagedCommand(dataDir, requestId, sessionId, "fingerprint", deviceId, evidence);
  dispatchManagedCommand(dataDir, requestId);
  finishManagedCommand(dataDir, requestId, accepted);
  const candidate = readControlReceipt(dataDir, { requestId, deviceId });
  if (!isAcceptedStopAwaitingCompletion(candidate)) throw new Error("expected an accepted stop");
  const changed = { ...candidate, [field]: value };
  const result =
    field === "deviceId"
      ? completeAcceptedStopReceipt(dataDir, "device-b", candidate)
      : completeAcceptedStopReceipt(dataDir, deviceId, changed);
  if (field === "requestId" || field === "deviceId")
    expect(result).toEqual({ found: false, requestId: field === "requestId" ? value : requestId });
  else expect(result).toMatchObject(candidate);
  expect(readControlReceipt(dataDir, { requestId, deviceId })).toMatchObject({
    completionObserved: false,
    ack: accepted,
  });
});

it("preserves the accepted stop and records completion only on its own device, request and turn", () => {
  const { dataDir } = fixture();
  const requestId = randomUUID();
  const peerRequestId = randomUUID();
  const deviceId = "device-a";
  const sessionId = "session-a";
  const turnId = "turn-a";
  const evidence = {
    operation: "stop",
    workspaceId: "workspace-a",
    executionMode: "codex-managed",
    turnId,
  };
  const accepted = { accepted: true, completed: false, runtimeBootId: randomUUID() };
  for (const id of [requestId, peerRequestId]) {
    claimManagedCommand(dataDir, id, sessionId, "fingerprint", deviceId, evidence);
    dispatchManagedCommand(dataDir, id);
    finishManagedCommand(dataDir, id, accepted);
  }
  const params = { requestId, deviceId };
  const candidate = readControlReceipt(dataDir, params);
  if (!isAcceptedStopAwaitingCompletion(candidate)) throw new Error("expected an accepted stop");
  expect(completeAcceptedStopReceipt(dataDir, "device-b", candidate)).toEqual({
    found: false,
    requestId,
  });
  expect(
    completeAcceptedStopReceipt(dataDir, deviceId, { ...candidate, turnId: "turn-b" }),
  ).toEqual(candidate);
  expect(completeAcceptedStopReceipt(dataDir, deviceId, candidate)).toMatchObject({
    status: "accepted",
    completionObserved: true,
    ack: { ...accepted, completed: true, completionObserved: true, turnId },
  });
  expect(readControlReceipt(dataDir, { requestId: peerRequestId, deviceId })).toMatchObject({
    status: "accepted",
    completionObserved: false,
    ack: accepted,
  });
  const definite = {
    accepted: false,
    controlOutcome: "not-dispatched",
    reason: REMOTE_ERROR_CODES.workerStaleOrDisabledControl,
  };
  finishManagedCommand(dataDir, requestId, definite);
  expect(completeAcceptedStopReceipt(dataDir, deviceId, candidate)).toMatchObject({
    status: "not-dispatched",
    completionObserved: false,
    ack: definite,
  });
});
