import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ClaudeHostStateStore,
  type ClaudeHostWork,
} from "../../../packages/backend/src/agents/claude/claude-host-state";
import { claudePersonalSendQueuePolicy } from "../../../packages/backend/src/agents/claude/claude-personal-send-queue-policy";
import type { PersonalSendAdmission } from "../../../packages/backend/src/sessions/queue-personal-send";

const directories: string[] = [];

afterEach(async () => {
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

async function createHostFixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agentkib-send-matrix-host-"));
  directories.push(directory);
  const sessionId = randomUUID();
  const store = new ClaudeHostStateStore(directory, randomUUID());
  return { sessionId, store };
}

function makePendingWork(input: string): ClaudeHostWork {
  const id = randomUUID();
  return {
    id,
    requestId: id,
    originRequestId: id,
    deviceId: "device-a",
    originDeviceId: "device-a",
    kind: "queue",
    status: "pending",
    input,
    createdAt: new Date().toISOString(),
    requiresAttachments: false,
    report: null,
    usage: null,
  };
}

function makeAdmission(store: ClaudeHostStateStore, sessionId: string): PersonalSendAdmission {
  const requestId = randomUUID();
  return {
    sessionId,
    deviceId: "device-a",
    requestId,
    fingerprint: requestId,
    runtimeBootId: store.bootId,
    expectedRevision: store.read(sessionId).revision,
    workspaceId: "workspace",
    receiptEvidence: { executionMode: "claude-managed" },
  };
}

describe("send behavior matrix · real Claude host personal-send contrast (C-04 / C-06 / S2)", () => {
  const policy = claudePersonalSendQueuePolicy();

  it("enqueues idle personal send behind unpaused backlog (status: queued) while bypassing user-paused and stop-cancelled queues for direct dispatch", async () => {
    // 1. Unpaused backlog -> personal send with allowQueue:true is queued behind existing item
    const unpaused = await createHostFixture();
    const oldUnpaused = makePendingWork("Old unpaused item");
    unpaused.store.update(unpaused.sessionId, (state) => {
      state.paused = false;
      state.reason = null;
      state.work.push(oldUnpaused);
    });
    const unpausedAdmission = makeAdmission(unpaused.store, unpaused.sessionId);
    const queuedResult = unpaused.store.tryQueuePersonalSend(
      unpaused.sessionId,
      unpausedAdmission,
      () => ({ input: "New personal send", requiresAttachments: false }),
      policy,
    );
    expect(queuedResult).toMatchObject({
      appended: true,
      ack: {
        accepted: true,
        completed: false,
        status: "queued",
        sessionId: unpaused.sessionId,
        requestId: unpausedAdmission.requestId,
      },
    });
    const afterUnpaused = unpaused.store.read(unpaused.sessionId);
    expect(afterUnpaused.paused).toBe(false);
    expect(afterUnpaused.work.map((item) => [item.input, item.status])).toEqual([
      ["Old unpaused item", "pending"],
      ["New personal send", "pending"],
    ]);

    // 2. Manually paused backlog (user-paused) -> personal send bypasses queue (direct send), old item & pause preserved
    const userPaused = await createHostFixture();
    const oldUserPaused = makePendingWork("Old user-paused item");
    userPaused.store.update(userPaused.sessionId, (state) => {
      state.paused = true;
      state.reason = "user-paused";
      state.work.push(oldUserPaused);
    });
    const userPausedResult = userPaused.store.tryQueuePersonalSend(
      userPaused.sessionId,
      makeAdmission(userPaused.store, userPaused.sessionId),
      () => ({ input: "Direct send over user-paused", requiresAttachments: false }),
      policy,
    );
    expect(userPausedResult).toBeUndefined();
    const afterUserPaused = userPaused.store.read(userPaused.sessionId);
    expect(afterUserPaused.paused).toBe(true);
    expect(afterUserPaused.reason).toBe("user-paused");
    expect(afterUserPaused.work.map((item) => [item.input, item.status])).toEqual([
      ["Old user-paused item", "pending"],
    ]);

    // 3. Stop-cancelled backlog (cancelled / stopUserSchedule) -> personal send bypasses queue (direct send), old item & pause preserved
    const stopCancelled = await createHostFixture();
    const oldCancelled = makePendingWork("Old cancelled item");
    stopCancelled.store.update(stopCancelled.sessionId, (state) => {
      state.paused = true;
      state.reason = "cancelled";
      state.userScheduleStopped = true;
      state.work.push(oldCancelled);
    });
    const cancelledResult = stopCancelled.store.tryQueuePersonalSend(
      stopCancelled.sessionId,
      makeAdmission(stopCancelled.store, stopCancelled.sessionId),
      () => ({ input: "Direct send over stop-cancelled", requiresAttachments: false }),
      policy,
    );
    expect(cancelledResult).toBeUndefined();
    const afterCancelled = stopCancelled.store.read(stopCancelled.sessionId);
    expect(afterCancelled.paused).toBe(true);
    expect(afterCancelled.reason).toBe("cancelled");
    expect(afterCancelled.userScheduleStopped).toBe(true);
    expect(afterCancelled.work.map((item) => [item.input, item.status])).toEqual([
      ["Old cancelled item", "pending"],
    ]);
  });
});
