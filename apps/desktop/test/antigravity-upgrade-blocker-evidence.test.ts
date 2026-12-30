// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { managedLedgerPath } from "../../../packages/backend/src/sessions/read-delivery-database";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  antigravityResumeBlocker,
  antigravityUpgradeBlocker,
} from "../../../packages/backend/src/agents/antigravity/upgrade-work";
import { recheckColdAntigravityWorker } from "../../../packages/backend/src/agents/antigravity/cold-worker-recovery";
import { AGY_REPAIR_TABLE } from "../../../packages/backend/src/sessions/worker-restart-budget";
import { readAntigravityUpgradeBlockers } from "../../../packages/backend/src/agents/antigravity/upgrade-blocker-evidence";
import { antigravityQueueEvidenceKey } from "../../../packages/backend/src/agents/antigravity/upgrade-derived-work";
import {
  claimManagedCommand,
  openManagedLedger,
  dispatchManagedCommand,
  finishManagedCommand,
  withManagedLedgerReader,
} from "../../../packages/backend/src/managed-ledger";
import {
  registerSharedManagedBinding,
  retireManagedBinding,
} from "../../../packages/backend/src/sessions/managed-bindings";
import {
  activateSharedSlotLease,
  beginSharedSlotLease,
} from "../../../packages/backend/src/sessions/shared-slot-leases";

const oldBoot = "old-boot";
const device = "original-device";
const allGaps = [
  "execution-identity",
  "parent-terminal",
  "descendant-write-rights",
  "startup-no-revival",
  "resume-no-revival",
];

function fixture() {
  const dataDir = realpathSync(mkdtempSync(path.join(tmpdir(), "ak-agy-blocker-evidence-")));
  onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
  const host = { dataDir, runtimeBootId: "current-boot" };
  const reservation = beginSharedSlotLease(
    dataDir,
    {
      authBase: dataDir,
      slotId: "fixture-slot",
      bindingHostId: "binding-host",
      hostInstanceId: "fixture-instance",
    },
    1,
  );
  if (reservation.status !== "reserved") throw Error("fixture lease unavailable");
  const lease = reservation.lease;
  expect(
    activateSharedSlotLease(dataDir, lease, { pid: 100, pgid: 100, startTime: "synthetic" }, 2),
  ).toBe(true);
  const recorded = registerSharedManagedBinding(
    dataDir,
    {
      sessionId: "worker-session",
      nativeId: "native-session",
      workspaceId: "workspace",
      slotId: lease.slotId,
      provider: "antigravity",
      storageScope: "shared-slot",
      ownershipMode: "agentkib-managed",
      hostId: lease.bindingHostId,
      verifiedCwd: dataDir,
      workspaceRoot: dataDir,
    },
    lease,
    3,
  );
  if (recorded.status !== "created") throw Error("fixture binding unavailable");
  const binding = recorded.binding;
  const agyLease = {
    bindingHostId: binding.hostId,
    bindingCreatedAt: binding.createdAt,
    hostInstanceId: lease.hostInstanceId,
    leaseEpoch: lease.leaseEpoch,
    slotId: binding.slotId,
  };

  function insert(
    evidence: Record<string, unknown> = {},
    receipt: Record<string, unknown> | null = {},
    target: "binding" | "create" | "other" = "binding",
  ) {
    const requestId = randomUUID();
    const rowSessionId = {
      binding: binding.sessionId,
      create: `antigravity-create:${requestId}`,
      other: "another-session",
    }[target];
    claimManagedCommand(dataDir, requestId, rowSessionId, requestId, device, {
      operation: "send",
      executionMode: "antigravity-acp-managed",
      workspaceId: binding.workspaceId,
      runtimeBootId: oldBoot,
      ...evidence,
    });
    if (receipt === null) dispatchManagedCommand(dataDir, requestId);
    else
      finishManagedCommand(dataDir, requestId, {
        requestId,
        sessionId: target === "create" ? undefined : rowSessionId,
        runtimeBootId: oldBoot,
        accepted: true,
        completed: false,
        ...receipt,
      });
    return requestId;
  }

  return { host, binding, agyLease, insert };
}

function residentRecheck({ host, binding }: ReturnType<typeof fixture>) {
  const native = { cliDatabaseIdentity: "fixture-database" };
  const target = { binding, nativeId: binding.nativeId, workspace: host.dataDir };
  const fromParts = <Position extends 0 | 1 | 2 | 3>(
    _position: Position,
    parts: object,
  ): Parameters<typeof recheckColdAntigravityWorker>[Position] =>
    parts as Parameters<typeof recheckColdAntigravityWorker>[Position];
  const verifyTransport = vi.fn((_slotId: string, _database: DatabaseSync) => true);
  const assigned = vi.fn(() => true);
  const connection = vi.fn(() => ({
    owner: {
      hasProcess: true,
      hasVerifiedTransport: verifyTransport,
      observeVerifiedTransport: verifyTransport,
    },
  }));
  const recheck = (summary?: true) =>
    recheckColdAntigravityWorker(
      fromParts(0, { ...host, sessions: { antigravityControlExecutable: () => "fixture-agy" } }),
      fromParts(1, { boundRecoveryTarget: () => target, verifyBinding: () => {} }),
      fromParts(2, {
        source: () => ({ proveSharedWorkspace: () => native }),
        connection,
      }),
      fromParts(3, {
        get: () => ({
          idleCliVersion: native,
          runner: { connected: true, snapshot: () => ({ status: "idle" }) },
        }),
        pending: () => false,
      }),
      true,
      binding.sessionId,
      binding.workspaceId,
      assigned,
      { summary, receiptDeviceId: device },
    );
  return { recheck, connection, verifyTransport, assigned };
}

it.each([undefined, true] as const)(
  "reports the same old acceptance in the refusal and details even if another acceptance is inserted while reading (summary=%s)",
  (summary) => {
    const f = fixture();
    const oldRequest = f.insert();
    const check = residentRecheck(f);
    const writer = new DatabaseSync(managedLedgerPath(f.host.dataDir));
    onTestFinished(() => writer.close());
    const exec = DatabaseSync.prototype.exec;
    let replacement: string | undefined;
    const rollback = vi
      .spyOn(DatabaseSync.prototype, "exec")
      .mockImplementation(function (this: DatabaseSync, sql) {
        exec.call(this, sql);
        if (sql !== "ROLLBACK") return;
        rollback.mockRestore();
        writer.prepare("DELETE FROM managed_commands WHERE request_id=?").run(oldRequest);
        replacement = f.insert();
      });
    onTestFinished(() => rollback.mockRestore());
    expect(check.recheck(summary)).toMatchObject({
      status: "blocked",
      blocker: { reason: "old-binding-unverified", blockingRequestId: oldRequest },
      evidence: { status: "readable", blockers: [{ receiptRequestId: oldRequest }] },
    });
    expect(replacement).toBeDefined();
    expect(check.recheck(summary)).toMatchObject({
      status: "blocked",
      blocker: { reason: "old-binding-unverified", blockingRequestId: replacement },
      evidence: { status: "readable", blockers: [{ receiptRequestId: replacement }] },
    });
    expect(check.connection).not.toHaveBeenCalled();
    expect(writer.prepare("SELECT request_id FROM managed_commands").all()).toEqual([
      { request_id: replacement },
    ]);
  },
);

it("checks the same physical target's pending repair without attributing a neighbor's repair", () => {
  const f = fixture();
  const { host, binding, agyLease } = f;
  const check = residentRecheck(f);
  const writer = new DatabaseSync(managedLedgerPath(host.dataDir));
  onTestFinished(() => writer.close());
  writer.exec(AGY_REPAIR_TABLE);
  const insert = writer.prepare(
    "INSERT INTO managed_antigravity_repairs_v1 VALUES (?,?,?,?,?,?,?,?,?,'closing')",
  );
  const add = (id: string, nativeId: string) =>
    insert.run(
      id,
      "former-session",
      nativeId,
      binding.hostId,
      binding.createdAt,
      agyLease.slotId,
      agyLease.leaseEpoch,
      agyLease.hostInstanceId,
      100,
    );
  add("neighbor", "neighbor-native");
  const before = DatabaseSync.prototype.prepare;
  let repairSnapshot: DatabaseSync | undefined;
  const prepare = vi
    .spyOn(DatabaseSync.prototype, "prepare")
    .mockImplementation(function (this: DatabaseSync, sql) {
      if (sql.includes("FROM managed_antigravity_repairs_v1 WHERE state IS NOT 'settled'")) {
        repairSnapshot = this;
        prepare.mockRestore();
      }
      return before.call(this, sql);
    });
  onTestFinished(() => prepare.mockRestore());
  check.verifyTransport.mockImplementationOnce((_slotId, db) => {
    expect(db).toBe(repairSnapshot);
    expect(db.isTransaction).toBe(true);
    return true;
  });
  expect(check.recheck()).toEqual({ status: "verified", attachment: "resident" });
  expect(check.connection).toHaveBeenCalledWith("fixture-agy", binding, "existing");
  expect(check.verifyTransport).toHaveBeenCalledOnce();
  add("target", binding.nativeId.toUpperCase());
  const rows = () =>
    writer.prepare("SELECT * FROM managed_antigravity_repairs_v1 ORDER BY id").all();
  const original = rows();
  expect(check.recheck()).toEqual({
    status: "blocked",
    blocker: { reason: "repair-unconfirmed" },
  });
  expect(check.recheck(true)).toEqual({
    status: "blocked",
    blocker: { reason: "repair-unconfirmed" },
  });
  expect(check.verifyTransport).toHaveBeenCalledOnce();
  expect(rows()).toEqual(original);
});

it("does not deliver receipt evidence after the assignment changes during a recheck", () => {
  const f = fixture();
  f.insert();
  const check = residentRecheck(f);
  check.assigned.mockReturnValueOnce(true).mockReturnValueOnce(false);
  expect(check.recheck()).toEqual({
    status: "blocked",
    blocker: { reason: "binding-unverified" },
  });
  expect(check.connection).not.toHaveBeenCalled();
});

it("reports missing ledger coverage for a damaged repair table", () => {
  const f = fixture();
  const check = residentRecheck(f);
  const writer = new DatabaseSync(managedLedgerPath(f.host.dataDir));
  onTestFinished(() => writer.close());
  writer.exec("CREATE TABLE managed_antigravity_repairs_v1(id TEXT NOT NULL)");
  expect(check.recheck()).toEqual({
    status: "blocked",
    blocker: { reason: "ledger-unavailable" },
  });
  expect(check.connection).not.toHaveBeenCalled();
});

it("lists each old acceptance and exposes its original receipt only to that device", () => {
  const { host, binding, insert } = fixture();
  const first = insert({ internalTrace: "private evidence" });
  const second = insert(
    { nativeId: binding.nativeId },
    { completed: true, reply: "private reply" },
  );
  const read = () =>
    withManagedLedgerReader(host.dataDir, (database) =>
      database.prepare("SELECT * FROM managed_commands ORDER BY rowid").all(),
    );
  const before = read();
  const exact = readAntigravityUpgradeBlockers(host, binding, { receiptDeviceId: device });
  expect(exact.status).toBe("readable");
  expect(exact.waitFor).toEqual(allGaps);
  expect(exact.blockers).toEqual(
    [first, second].map((receiptRequestId, index) => ({
      ordinal: index + 1,
      receiptRequestId,
      operation: "send",
      attribution: "binding",
      // The second row self-reports completed without a submitted-intent
      // binding. The completion gate now conservatively classifies it as
      // possibly dispatched while preserving the blocker evidence.
      acceptance: index === 1 ? "possibly-dispatched" : "accepted",
      source: "unattributed",
      hostTerminal: "missing",
      missing: allGaps,
    })),
  );
  const other = JSON.stringify(
    readAntigravityUpgradeBlockers(host, binding, { receiptDeviceId: "unrelated-device" }),
  );
  for (const privateValue of [first, second, "private evidence", "private reply", binding.nativeId])
    expect(other).not.toContain(privateValue);
  expect(read()).toEqual(before);
});

it.each([
  ["verified", ["descendant-write-rights", "startup-no-revival", "resume-no-revival"]],
  ["wrong lease", allGaps],
  ["stale timestamp", allGaps],
  ["remote error", allGaps.slice(1)],
] as const)("only a scoped native terminal can close the parent gap (%s)", (shape, expected) => {
  const { host, binding, agyLease, insert } = fixture();
  insert({
    nativeId: binding.nativeId,
    agyLease: shape === "wrong lease" ? { ...agyLease, bindingCreatedAt: 1 } : agyLease,
    agyPromptTerminal: {
      rpcId: "42",
      outcome: shape === "remote error" ? "failed" : "completed",
      at: shape === "stale timestamp" ? 2 : 100,
    },
  });
  const report = readAntigravityUpgradeBlockers(host, binding);
  expect(report.blockers).toHaveLength(1);
  expect(report.blockers[0]?.missing).toEqual(expected);
  expect(report.waitFor).toEqual(expected);
});

it("distinguishes resolved queue bookkeeping and exact zero-write from possible dispatch", () => {
  const { host, binding, insert } = fixture();
  insert({ operation: "queue-add" }, { completed: true });
  const noWrite = { accepted: false, completed: false, controlOutcome: "not-dispatched" };
  insert({}, noWrite);
  insert({ runtimeBootId: host.runtimeBootId }, null);
  insert({}, {}, "other");
  const contradiction = insert({ turnId: "possible-native-write" }, noWrite);
  const wrongReceipt = insert({}, { ...noWrite, requestId: "wrong-request" });
  const dispatched = insert({}, null);
  const report = readAntigravityUpgradeBlockers(host, binding, { receiptDeviceId: device });
  expect(
    report.blockers.map(({ receiptRequestId, acceptance }) => ({ receiptRequestId, acceptance })),
  ).toEqual([
    { receiptRequestId: undefined, acceptance: "possibly-dispatched" },
    { receiptRequestId: contradiction, acceptance: "possibly-dispatched" },
    { receiptRequestId: undefined, acceptance: "unverified" },
    { receiptRequestId: undefined, acceptance: "possibly-dispatched" },
  ]);
  expect(JSON.stringify(report)).not.toContain(wrongReceipt);
  expect(JSON.stringify(report)).not.toContain(dispatched);
});

it("keeps workspace-only creates unidentifiable and verifies current ownership in the snapshot", () => {
  const { host, binding, insert } = fixture();
  const unlocated = insert({ operation: "create" }, {}, "create");
  const report = readAntigravityUpgradeBlockers(host, binding, { receiptDeviceId: device });
  expect(report.blockers).toMatchObject([{ ordinal: 1, operation: "create", missing: allGaps }]);
  expect(JSON.stringify(report)).not.toContain(unlocated);
  expect(
    readAntigravityUpgradeBlockers(host, binding, {
      assignment: { leadId: "missing-lead", laneId: "missing-lane" },
    }),
  ).toMatchObject({ status: "unavailable", problem: "assignment-unverified" });
  expect(retireManagedBinding(host.dataDir, binding, 4).status).toBe("retired");
  expect(readAntigravityUpgradeBlockers(host, binding)).toEqual({
    status: "unavailable",
    problem: "binding-unverified",
    blockers: [],
    waitFor: [],
  });
});

it("keeps unscoped damage visible without disclosing putative receipt IDs", () => {
  const { host, binding, insert } = fixture();
  const damaged = insert();
  const database = openManagedLedger(host.dataDir, true)!;
  try {
    database.prepare("UPDATE managed_commands SET evidence='{' WHERE request_id=?").run(damaged);
  } finally {
    database.close();
  }
  const report = readAntigravityUpgradeBlockers(host, binding, { receiptDeviceId: device });
  expect(report.blockers).toMatchObject([{ acceptance: "unverified", missing: allGaps }]);
  expect(JSON.stringify(report)).not.toContain(damaged);
  expect(readAntigravityUpgradeBlockers(host, { ...binding, createdAt: 1 })).toMatchObject({
    status: "unavailable",
    problem: "binding-unverified",
  });
});

it("distinguishes a bounded report from an empty and complete command inspection", () => {
  const { host, binding, insert } = fixture();
  expect(readAntigravityUpgradeBlockers(host, binding)).toEqual({
    status: "readable",
    blockers: [],
    waitFor: [],
  });
  const template = insert();
  const database = openManagedLedger(host.dataDir, true)!;
  try {
    database
      .prepare(`INSERT INTO managed_commands(request_id,session_id,fingerprint,phase,result,
      claim_version,device_id,evidence)
      SELECT CAST(s.value AS TEXT),session_id,fingerprint,phase,result,claim_version,device_id,evidence
      FROM managed_commands, json_each(?) s WHERE request_id=?`)
      .run(JSON.stringify(Array.from({ length: 256 }, () => randomUUID())), template);
  } finally {
    database.close();
  }
  const report = readAntigravityUpgradeBlockers(host, binding);
  expect(report).toMatchObject({ status: "truncated", waitFor: allGaps });
  expect(report.blockers).toHaveLength(256);
});

it.each(["workspace", "mode", "same boot linked create"] as const)(
  "reports a guard candidate with conflicting scope without disclosing its original number (%s)",
  (kind) => {
    const { host, binding, agyLease, insert } = fixture();
    const id =
      kind === "same boot linked create"
        ? insert(
            {
              operation: "create",
              runtimeBootId: host.runtimeBootId,
              nativeId: binding.nativeId,
              agyCreateSessionId: "another-session",
              agyLease: { ...agyLease, leaseEpoch: undefined },
            },
            null,
            "create",
          )
        : insert(
            kind === "workspace"
              ? { workspaceId: "another-workspace" }
              : { executionMode: "other-mode" },
          );
    expect(antigravityUpgradeBlocker(host, binding)).not.toBeNull();
    const details = readAntigravityUpgradeBlockers(host, binding, { receiptDeviceId: device });
    expect(details.blockers).toMatchObject([{ attribution: "unverified", missing: allGaps }]);
    expect(JSON.stringify(details)).not.toContain(id);
  },
);

it.each(["leaseEpoch", "hostInstanceId", "duplicate"] as const)(
  "keeps a second bound create fenced in the same boot (%s)",
  (missing) => {
    const { host, binding, agyLease, insert } = fixture();
    const evidence = {
      operation: "create",
      runtimeBootId: host.runtimeBootId,
      nativeId: binding.nativeId,
      agyCreateSessionId: binding.sessionId,
    };
    insert({ ...evidence, agyLease }, {}, "create");
    const second = insert(
      {
        ...evidence,
        agyLease: missing === "duplicate" ? agyLease : { ...agyLease, [missing]: undefined },
      },
      null,
      "create",
    );
    expect(antigravityUpgradeBlocker(host, binding)).toMatchObject({
      reason: "first-write-unverified",
    });
    const report = readAntigravityUpgradeBlockers(host, binding, { receiptDeviceId: device });
    expect(report.blockers).toHaveLength(2);
    expect(report.blockers.every(({ attribution }) => attribution === "unverified")).toBe(true);
    expect(JSON.stringify(report)).not.toContain(second);
    expect(antigravityUpgradeBlocker(host, { ...binding, nativeId: "unregistered" })).toEqual({
      reason: "old-binding-unverified",
    });
  },
);

it("keeps a conflicting create fenced beyond the report limit without exposing either original number", () => {
  const { host, binding, agyLease, insert } = fixture();
  const origin = {
    operation: "create",
    runtimeBootId: host.runtimeBootId,
    agyCreateSessionId: binding.sessionId,
    nativeId: binding.nativeId,
    agyLease,
  };
  const accepted = {
    sessionId: binding.sessionId,
    runtimeBootId: host.runtimeBootId,
    completed: true,
  };
  const original = insert(origin, accepted, "create");
  for (let n = 0; n < 256; n++) insert();
  const conflict = insert(origin, null, "create");
  expect(antigravityUpgradeBlocker(host, binding)).not.toBeNull();
  const scope = { receiptDeviceId: device };
  expect(readAntigravityUpgradeBlockers(host, binding)).toMatchObject({
    status: "truncated",
    waitFor: allGaps,
  });
  for (const requestId of [original, conflict]) {
    const report = readAntigravityUpgradeBlockers(host, binding, scope, { requestId });
    expect(report.blockers).toMatchObject([{ attribution: "unverified", missing: allGaps }]);
    expect(JSON.stringify(report)).not.toContain(requestId);
  }
});

it.each(["admission", "diagnosis", "ordinary resume", "strict resume"] as const)(
  "uses one ledger snapshot if a queue attempt changes between reads (%s)",
  (consumer) => {
    const { host, binding, insert } = fixture();
    const refused = { accepted: false, completed: false, controlOutcome: "not-dispatched" };
    const old = insert({}, refused);
    const replacement = insert({}, refused);
    const attempt = (requestId: string, status: string) =>
      JSON.stringify({
        version: 1,
        work: [
          { kind: "queue", requestId, originRequestId: "queue-origin", deviceId: device, status },
        ],
      });
    const writer = new DatabaseSync(managedLedgerPath(host.dataDir));
    onTestFinished(() => writer.close());
    writer.exec(
      "CREATE TABLE claude_host_states(session_id TEXT PRIMARY KEY, record TEXT NOT NULL)",
    );
    writer
      .prepare("INSERT INTO claude_host_states VALUES (?,?)")
      .run(antigravityQueueEvidenceKey(binding), attempt(old, "succeeded"));
    const before = DatabaseSync.prototype.prepare;
    const change = vi.fn(() => {
      writer.exec("BEGIN IMMEDIATE");
      try {
        writer.prepare("DELETE FROM managed_commands WHERE request_id=?").run(old);
        writer
          .prepare("UPDATE claude_host_states SET record=? WHERE session_id=?")
          .run(attempt(replacement, "pending"), antigravityQueueEvidenceKey(binding));
        writer.exec("COMMIT");
      } finally {
        if (writer.isTransaction) writer.exec("ROLLBACK");
      }
    });
    let sawOpenSnapshot: boolean | undefined;
    const spy = vi
      .spyOn(DatabaseSync.prototype, "prepare")
      .mockImplementation(function (this: DatabaseSync, sql) {
        if (sql.includes("FROM managed_commands") && sql.includes("json_each($derived)")) {
          sawOpenSnapshot = this.isTransaction;
          spy.mockRestore();
          change();
        }
        return before.call(this, sql);
      });
    onTestFinished(() => spy.mockRestore());
    const read = () =>
      consumer === "diagnosis"
        ? readAntigravityUpgradeBlockers(host, binding)
        : consumer === "admission"
          ? antigravityUpgradeBlocker(host, binding)
          : antigravityResumeBlocker(
              host,
              binding,
              "fixture-db",
              consumer === "ordinary resume" ? "send" : undefined,
            );
    // Both a missing command and a conflicting present command block. Their diagnostic evidence differs.
    const initial = read();
    expect(change).toHaveBeenCalledOnce();
    expect(sawOpenSnapshot).toBe(true);
    if (consumer === "diagnosis")
      expect(initial).toMatchObject({
        status: "readable",
        blockers: [{ attribution: "unverified", acceptance: "possibly-dispatched" }],
      });
    else expect(initial).toMatchObject({ reason: "derived-work-unverified" });
    expect(read()).toEqual(
      consumer === "admission"
        ? null
        : consumer === "diagnosis"
          ? { status: "readable", blockers: [], waitFor: [] }
          : { reason: "first-write-unverified" },
    );
  },
);
