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

it.each([false, true])(
  "rejects explicit execution receipt identity conflicts but accepts omitted legacy fields (queued=%s)",
  (queued) => {
    const f = fixture(queued);
    f.release();
    f.prove();
    const base = { accepted: true, controlOutcome: "accepted", turnId: f.original.turnId };
    finishManagedCommand(f.dataDir, f.original.requestId, base);
    expect(f.blocked()).toBe(false);
    const matching = {
      ...base,
      requestId: f.original.requestId,
      sessionId: f.original.sessionId,
      runtimeBootId,
    };
    finishManagedCommand(f.dataDir, f.original.requestId, matching);
    expect(f.blocked()).toBe(false);
    for (const key of ["requestId", "sessionId", "runtimeBootId"] as const) {
      for (const value of ["unrelated", null, true]) {
        finishManagedCommand(f.dataDir, f.original.requestId, { ...matching, [key]: value });
        expect(f.blocked(), `${key}=${String(value)}`).toBe(true);
      }
    }
  },
);

it.each([
  [false, false],
  [true, false],
  [false, true],
  [true, true],
])(
  "keeps late release evidence after real cache retention (queued=%s, conflict before trim=%s)",
  (queued, conflictBeforeTrim) => {
    const f = fixture(queued, false);
    f.release();
    const id = f.original.sessionId;
    const turnId = f.original.requestId;
    f.prove();
    expect(f.blocked()).toBe(false);
    f.registry.taskStarted(id, requestId, turnId);
    f.registry.taskStarted(id, requestId, turnId);
    expect(f.blocked()).toBe(true);
    if (conflictBeforeTrim) {
      f.prove({ turnId });
      expect(f.blocked()).toBe(false);
      expect(f.registry.taskStarted(id, requestId, "conflicting-turn")).toBe(false);
      expect(f.blocked()).toBe(true);
    }
    const laneId = "temporary-lane";
    f.registry.registerWorkers(leadId, () => [{ ...f.lane, id: laneId }], null);
    f.registry.updateReports(leadId, (_lead, _keys, db) => {
      const task = db.prepare(
        "INSERT INTO orchestration_worker_tasks(lead_id,lane_id,request_id,source) VALUES(?,?,?,'worker-send')",
      );
      const receipt = db.prepare(
        "INSERT INTO managed_commands(request_id,session_id,phase,device_id,fingerprint,evidence,result) VALUES(?,?,'resolved',?,?,?,?)",
      );
      for (let index = 0; index < 200; index++) {
        const nextRequest = `replacement-${index}`;
        task.run(leadId, laneId, nextRequest);
        receipt.run(
          nextRequest,
          id,
          deviceId,
          nextRequest,
          JSON.stringify({
            runtimeBootId,
            workspaceId: f.original.workspaceId,
            executionMode: "antigravity-acp-managed",
            operation: "queue-add",
          }),
          JSON.stringify({
            accepted: true,
            controlOutcome: "accepted",
            sessionId: id,
            requestId: nextRequest,
            runtimeBootId,
            queuedSubmission: {
              id: nextRequest,
              requestId: `later-${index}`,
              clientUserMessageId: nextRequest,
            },
          }),
        );
      }
      // Select the actual oldest cache row without relying on a timestamp difference.
      db.prepare(
        "UPDATE orchestration_released_worker_tasks SET released_at=0 WHERE session_id=? AND request_id=?",
      ).run(id, requestId);
    });
    f.release();
    const db = openManagedLedger(f.dataDir, true)!;
    try {
      const cache = db
        .prepare(
          "SELECT count(*) AS size, sum(request_id=?) AS old FROM orchestration_released_worker_tasks WHERE session_id=?",
        )
        .get(requestId, id);
      expect(cache).toEqual({ size: 200, old: 0 });
    } finally {
      db.close();
    }
    expect(f.blocked()).toBe(true);
    f.prove({ turnId });
    expect(f.blocked()).toBe(conflictBeforeTrim);
    // A duplicate start after eviction still targets the original released request.
    expect(f.registry.taskStarted(id, requestId, "conflicting-turn")).toBe(false);
    expect(f.blocked()).toBe(true);
    expect(f.registry.taskStarted(id, requestId, turnId)).toBe(false);
    expect(f.blocked()).toBe(true);
  },
);

it("honors the verified cached turn from a receipt written before durable late binding", () => {
  const f = fixture(true, false);
  f.release();
  const { sessionId, requestId: turnId } = f.original;
  const db = openManagedLedger(f.dataDir, true)!;
  try {
    db.prepare(
      "UPDATE orchestration_released_worker_tasks SET turn_id=? WHERE session_id=? AND request_id=?",
    ).run(turnId, sessionId, requestId);
  } finally {
    db.close();
  }
  f.prove({ turnId });
  expect(f.blocked()).toBe(false);
});
