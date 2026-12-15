import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import {
  recordAntigravityUpgradeHandoff,
  type AntigravityUpgradeHandoff,
} from "../../../packages/backend/src/agents/antigravity/recovery-ledger";
import { hasUnaccountedAntigravityWork } from "../../../packages/backend/src/agents/antigravity/upgrade-work";
import {
  claimManagedCommand,
  dispatchManagedCommand,
  finishManagedCommand,
  openManagedLedger,
} from "../../../packages/backend/src/managed-ledger";
import {
  defaultLeadScope,
  LeadRegistry,
  type Lane,
} from "../../../packages/backend/src/orchestration-registry";
import type { ManagedBinding } from "../../../packages/backend/src/sessions/managed-binding-record";

const leadId = "lead-old";
const deviceId = "desktop-local";
const createdAt = "2026-12-14T00:00:00Z";
const runtimeBootId = "boot-old";
const requestId = "original-request";
const dispatchId = "queued-execution";

function fixture(queued: boolean, observed = true) {
  const dataDir = mkdtempSync(path.join(tmpdir(), "ak-agy-upgrade-work-"));
  onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
  const binding: ManagedBinding = {
    sessionId: "worker-session",
    nativeId: "native-session",
    workspaceId: "workspace",
    slotId: "private-slot",
    provider: "antigravity",
    hostId: "binding-host",
    createdAt: 12,
    retiredAt: null,
    verifiedCwd: dataDir,
    workspaceRoot: dataDir,
    storageScope: "shared-slot",
    ownershipMode: "agentkib-managed",
  };
  const { sessionId, workspaceId, slotId } = binding;
  const registry = new LeadRegistry(dataDir, runtimeBootId);
  const lane: Lane = {
    id: "old-lane",
    name: "worker-1",
    sessionId,
    agent: "antigravity",
    workspaceId,
    createdAt,
    policyId: null,
    title: null,
    reportedTurns: [],
    lastReport: null,
  };
  registry.registerWorkers(
    leadId,
    () => [lane],
    null,
    () => ({
      sessionId: leadId,
      deviceId,
      createdAt,
      paused: false,
      reason: null,
      scope: defaultLeadScope([workspaceId]),
    }),
  );
  const agySlot = {
    slotId: slotId!,
    hostInstanceId: "old-lease-host",
    leaseEpoch: 3,
    bindingHostId: binding.hostId,
    bindingCreatedAt: binding.createdAt,
  };
  const evidence = { runtimeBootId, workspaceId, executionMode: "antigravity-acp-managed" };
  registry.rememberWorkerTask(leadId, lane.id, requestId);
  const attempt = queued ? dispatchId : requestId;
  const turnId = attempt;
  if (queued) {
    const queuedEvidence = { ...evidence, operation: "queue-add" };
    claimManagedCommand(dataDir, requestId, sessionId, "origin", deviceId, queuedEvidence);
    finishManagedCommand(dataDir, requestId, {
      accepted: true,
      requestId,
      sessionId,
      runtimeBootId,
      controlOutcome: "accepted",
      queuedSubmission: { id: "work-item", requestId: dispatchId, clientUserMessageId: requestId },
    });
  }
  claimManagedCommand(dataDir, attempt, sessionId, "attempt", deviceId, {
    ...evidence,
    operation: "send",
    agySlot,
  });
  dispatchManagedCommand(dataDir, attempt);
  if (observed) expect(registry.taskStarted(sessionId, requestId, turnId)).toBe(true);
  const proof = {
    kind: "drained" as const,
    admissionFrozen: true,
    originalWorkVerified: true,
    terminalConfirmed: true,
    descendantsVerified: true,
  };
  const original: AntigravityUpgradeHandoff = {
    ...agySlot,
    runtimeBootId,
    upgradeId: runtimeBootId,
    requestId: attempt,
    turnId: observed ? turnId : null,
    deviceId,
    sessionId,
    nativeId: binding.nativeId,
    workspaceId,
    leadId,
    leadCreatedAt: createdAt,
    laneId: lane.id,
    ...(queued && { queueOriginRequestId: requestId, attemptRequestId: attempt }),
  };
  return {
    dataDir,
    registry,
    lane,
    original,
    blocked: () =>
      hasUnaccountedAntigravityWork({ dataDir, runtimeBootId: "boot-next" }, { binding }),
    prove: (overrides: Partial<AntigravityUpgradeHandoff> = {}) =>
      expect(recordAntigravityUpgradeHandoff(dataDir, { ...original, ...overrides }, proof)).toBe(
        true,
      ),
    release: () =>
      registry.update(leadId, (lead) => {
        lead.lanes = [];
      }),
  };
}

it("requires the linked execution handoff once when the retained queue origin remembers its turn", () => {
  const f = fixture(true);
  f.prove({ requestId, queueOriginRequestId: undefined, attemptRequestId: undefined });
  expect(f.blocked()).toBe(true);
  f.prove({ turnId: "unrelated-turn" });
  expect(f.blocked()).toBe(true);
  f.prove();
  expect(f.blocked()).toBe(false);
  f.release();
  expect(f.blocked()).toBe(false);
});

it.each([false, true])(
  "retains the original assignment after removing and replacing its lane (queued=%s)",
  (queued) => {
    const f = fixture(queued);
    f.release();
    f.registry.registerWorkers(leadId, () => [{ ...f.lane, id: "new-lane" }], null);
    f.prove({ laneId: "new-lane" });
    f.prove({ leadCreatedAt: "2026-12-14T00:02:00Z" });
    expect(f.blocked()).toBe(true);
    f.prove();
    expect(f.blocked()).toBe(false);
  },
);

it("rejects an otherwise linked queue execution for a different device", () => {
  const f = fixture(true);
  f.prove();
  const db = openManagedLedger(f.dataDir, true)!;
  try {
    db.prepare("UPDATE managed_commands SET device_id=? WHERE request_id=?").run(
      "other-device",
      dispatchId,
    );
  } finally {
    db.close();
  }
  expect(f.blocked()).toBe(true);
});

it.each([false, true])(
  "keeps exact release evidence after report retention removes the task row (queued=%s)",
  (queued) => {
    const f = fixture(queued);
    f.registry.updateReports(leadId, (lead, keys) => {
      keys.rememberDurable(lead.lanes[0]!, "task-terminal:" + requestId);
    });
    f.release();
    const db = openManagedLedger(f.dataDir, true)!;
    try {
      expect(
        db
          .prepare("SELECT 1 FROM orchestration_released_worker_tasks WHERE request_id=?")
          .get(requestId),
      ).toBeUndefined();
    } finally {
      db.close();
    }
    expect(f.blocked()).toBe(true);
    f.prove();
    expect(f.blocked()).toBe(false);
  },
);

it("does not manufacture an assignment for old releases that lost their metadata", () => {
  const f = fixture(false);
  f.release();
  f.prove();
  const db = openManagedLedger(f.dataDir, true)!;
  try {
    db.prepare(
      "UPDATE managed_commands SET evidence=json_remove(evidence,'$.releasedWorkerAssignment') WHERE request_id=?",
    ).run(requestId);
  } finally {
    db.close();
  }
  expect(f.blocked()).toBe(true);
});

it("keeps both claims protected when another queue origin points at the same attempt", () => {
  const f = fixture(true);
  f.prove();
  expect(f.blocked()).toBe(false);
  const db = openManagedLedger(f.dataDir, true)!;
  const other = "other-origin";
  try {
    const row = db
      .prepare(
        "SELECT session_id,device_id,evidence,result FROM managed_commands WHERE request_id=?",
      )
      .get(requestId)!;
    const result = JSON.parse(row.result as string);
    claimManagedCommand(
      f.dataDir,
      other,
      row.session_id as string,
      "second",
      row.device_id as string,
      JSON.parse(row.evidence as string),
    );
    finishManagedCommand(f.dataDir, other, {
      ...result,
      requestId: other,
      queuedSubmission: { ...result.queuedSubmission, clientUserMessageId: other },
    });
  } finally {
    db.close();
  }
  expect(f.blocked()).toBe(true);
});

it("refuses contradictory retained turn and receipt turn even if an exact old handoff exists", () => {
  const f = fixture(false);
  f.release();
  f.prove();
  expect(f.blocked()).toBe(false);
  finishManagedCommand(f.dataDir, requestId, {
    accepted: true,
    requestId,
    runtimeBootId,
    turnId: "different-turn",
  });
  expect(f.blocked()).toBe(true);
});

it("does not lock a queued item when the prior attempt is confirmed not-dispatched and never started", () => {
  const f = fixture(true, false);
  finishManagedCommand(f.dataDir, dispatchId, {
    accepted: false,
    completed: false,
    requestId: dispatchId,
    sessionId: f.original.sessionId,
    runtimeBootId,
    controlOutcome: "not-dispatched",
  });
  expect(f.blocked()).toBe(false);
  f.release();
  expect(f.blocked()).toBe(false);
});

it("keeps a queued origin protected when its observed turn contradicts a not-dispatched attempt", () => {
  const f = fixture(true);
  finishManagedCommand(f.dataDir, dispatchId, {
    accepted: false,
    completed: false,
    requestId: dispatchId,
    sessionId: f.original.sessionId,
    runtimeBootId,
    controlOutcome: "not-dispatched",
  });
  expect(f.blocked()).toBe(true);
  f.prove();
  expect(f.blocked()).toBe(true);
});
