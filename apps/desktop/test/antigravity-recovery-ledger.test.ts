// @vitest-environment node
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vitest";
import { build } from "vite";
import {
  AntigravityRecoveryLedger,
  readAntigravityUpgradeHandoff,
  recordAntigravityUpgradeHandoff,
  removeAntigravityUpgradeHandoff,
} from "../../../packages/backend/src/agents/antigravity/recovery-ledger";
import { openManagedLedger } from "../../../packages/backend/src/managed-ledger";
import { workerRestartBudget } from "../../../packages/backend/src/sessions/worker-restart-budget";
import {
  LeadRegistry,
  defaultLeadScope,
  type Lane,
} from "../../../packages/backend/src/orchestration-registry";

const startedAt = 1_800_000_000_000;
const hour = 60 * 60 * 1000;
const fault = {
  rootId: "a".repeat(64),
  faultId: "event-a",
  slotId: "slot-a",
  leaseEpoch: 11,
  bindingHostId: "binding-host",
  target: {
    sessionId: "session-a",
    nativeId: "native-a",
    bindingCreatedAt: 501,
    workspaceId: "workspace-a",
  },
  association: {
    leadId: "lead-a",
    leadCreatedAt: "2026-12-14T00:00:00.000Z",
    laneId: "lane-a",
    deviceId: "device-a",
    requestId: "dispatch-a",
  },
};
const owner = {
  runtimeBootId: "runtime-a",
  hostInstanceId: "owner-a",
  slotId: fault.slotId,
  leaseEpoch: fault.leaseEpoch,
};
const newOwner = { ...owner, runtimeBootId: "runtime-b", hostInstanceId: "owner-b" };

function fixture() {
  const dataDir = mkdtempSync(path.join(tmpdir(), "ak-agy-recovery-records-"));
  onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
  return { dataDir, ledger: new AntigravityRecoveryLedger(dataDir) };
}

function attempt(
  ledger: AntigravityRecoveryLedger,
  identity = fault,
  actor = owner,
  at = startedAt,
) {
  const reservation = ledger.reserve(identity, "same-attachment", actor, at);
  if (reservation.status !== "reserved") throw new Error("test reservation rejected");
  return reservation.attempt;
}

function assignedRegistry(dataDir: string) {
  const source = fault.association;
  const agy: Lane = {
    id: source.laneId,
    name: "worker-1",
    sessionId: fault.target.sessionId,
    workspaceId: fault.target.workspaceId,
    agent: "antigravity",
    policyId: null,
    title: null,
    createdAt: source.leadCreatedAt,
    reportedTurns: [],
    lastReport: null,
  };
  const codex: Lane = {
    ...agy,
    id: "codex-lane",
    name: "worker-2",
    sessionId: "codex-session",
    agent: "codex",
  };
  const registry = new LeadRegistry(dataDir, owner.runtimeBootId);
  registry.registerWorkers(
    source.leadId,
    () => [agy, codex],
    null,
    () => ({
      sessionId: source.leadId,
      deviceId: source.deviceId,
      createdAt: source.leadCreatedAt,
      paused: false,
      reason: null,
      scope: defaultLeadScope([fault.target.workspaceId]),
    }),
  );
  return {
    registry,
    agy,
    codex,
    reserve: (lane: Lane, requestId: string, at = startedAt) =>
      registry.reserveWorkerRestart(source.leadId, lane, source.deviceId, requestId, at),
    finish: (lane: Lane, requestId: string, outcome: "unknown" | "accepted" | "not-dispatched") =>
      registry.finishWorkerRestart(source.leadId, lane, requestId, outcome),
  };
}

it("mutually excludes recovery and explicit restart without inventing a manual receipt", () => {
  const { dataDir, ledger } = fixture();
  const { registry, agy, reserve, finish } = assignedRegistry(dataDir);
  const automatic = attempt(ledger);
  expect(() => reserve(agy, "manual-blocked")).toThrow("worker-restart-in-progress");
  expect(registry.workerRestartWindow(agy.sessionId, startedAt).pending).toBeNull();
  expect(
    registry.get(fault.association.leadId)?.records.some(({ kind }) => kind === "restart"),
  ).toBe(false);
  expect(ledger.settle(automatic, "not-started")).toBe(true);
  expect(reserve(agy, "manual-pending")).toEqual({ pending: null, retryAt: null });
  finish(agy, "manual-pending", "unknown");
  expect(registry.workerRestartWindow(agy.sessionId, startedAt).pending).toEqual({
    requestId: "manual-pending",
    deviceId: fault.association.deviceId,
  });
  expect(
    ledger.reserve({ ...fault, faultId: "new-fault" }, "same-attachment", owner, startedAt),
  ).toEqual({ status: "pending" });
  finish(agy, "manual-pending", "not-dispatched");
  expect(registry.workerRestartWindow(agy.sessionId, startedAt).pending).toBeNull();
  expect(
    ledger.reserve({ ...fault, faultId: "new-fault" }, "same-attachment", owner, startedAt),
  ).toMatchObject({ status: "reserved" });
});

it("limits manual restarts using the three combined attempts and leaves another Provider alone", () => {
  const { dataDir, ledger } = fixture();
  const { registry, agy, codex, reserve, finish } = assignedRegistry(dataDir);
  expect(reserve(agy, "manual-first")).toEqual({ pending: null, retryAt: null });
  finish(agy, "manual-first", "accepted");
  for (const i of [1, 2])
    expect(
      ledger.settle(
        attempt(ledger, { ...fault, faultId: `auto-${i}` }, owner, startedAt + i),
        "confirmed",
      ),
    ).toBe(true);
  expect(registry.workerRestartWindow(agy.sessionId, startedAt + 3)).toEqual({
    pending: null,
    retryAt: startedAt + hour,
  });
  expect(reserve(agy, "manual-limited", startedAt + 3)).toEqual({
    pending: null,
    retryAt: startedAt + hour,
  });
  expect(
    registry
      .get(fault.association.leadId)
      ?.records.some(({ requestId }) => requestId === "manual-limited"),
  ).toBe(false);
  expect(registry.workerRestartWindow(codex.sessionId, startedAt + 3)).toEqual({
    pending: null,
    retryAt: null,
  });
  expect(reserve(codex, "codex-manual", startedAt + 3)).toEqual({ pending: null, retryAt: null });
  expect(registry.workerRestartWindow(codex.sessionId, startedAt + 3).pending?.requestId).toBe(
    "codex-manual",
  );
  expect(reserve(agy, "manual-after-window", startedAt + hour)).toEqual({
    pending: null,
    retryAt: null,
  });
});

it("fences an unresolved intent only for the same original binding across lease replacements", () => {
  const { dataDir, ledger } = fixture();
  const scope = {
    rootId: fault.rootId,
    bindingHostId: fault.bindingHostId,
    slotId: fault.slotId,
    target: fault.target,
  };
  expect(ledger.pendingForBinding(scope)).toBe(false);
  const reserved = attempt(ledger);
  const restored = new AntigravityRecoveryLedger(dataDir);
  expect(restored.pendingForBinding(scope)).toBe(true);
  expect(
    restored.pendingForBinding({ ...scope, target: { ...scope.target, bindingCreatedAt: 502 } }),
  ).toBe(false);
  expect(restored.pendingForBinding({ ...scope, slotId: "otro-slot" })).toBe(false);
  expect(ledger.settle(reserved, "unknown")).toBe(true);
  expect(restored.pendingForBinding(scope)).toBe(true);
  expect(ledger.settle(reserved, "not-started")).toBe(true);
  expect(restored.pendingForBinding(scope)).toBe(false);
});

it("only reads missing recovery and handoff records without migrating an old ledger", () => {
  const { dataDir, ledger } = fixture();
  expect(ledger.read(fault)).toBeNull();
  expect(readAntigravityUpgradeHandoff(dataDir, handoff)).toBeNull();
  expect(existsSync(path.join(dataDir, "codex-managed"))).toBe(false);
  openManagedLedger(dataDir, true)!.close();
  expect(ledger.read(fault)).toBeNull();
  expect(readAntigravityUpgradeHandoff(dataDir, handoff)).toBeNull();
  const db = openManagedLedger(dataDir)!;
  try {
    expect(
      db.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'antigravity_%'").all(),
    ).toEqual([]);
  } finally {
    db.close();
  }
});

it("holds an interrupted attempt across host replacements and distinct fault IDs", () => {
  const { dataDir, ledger } = fixture();
  const ticket = attempt(ledger);
  const second = new AntigravityRecoveryLedger(dataDir);
  expect(second.read(fault)?.attempts).toMatchObject([{ ...ticket, status: "reserved" }]);
  for (const identity of [fault, { ...fault, faultId: "another-trigger" }])
    expect(second.reserve(identity, "same-attachment", newOwner, startedAt + 2 * hour)).toEqual({
      status: "pending",
    });
  expect(second.settle({ ...ticket, runtimeBootId: newOwner.runtimeBootId }, "confirmed")).toBe(
    false,
  );
  expect(second.settle(ticket, "unknown")).toBe(true);
  expect(second.reserve(fault, "same-attachment", newOwner, startedAt + 3 * hour)).toEqual({
    status: "pending",
  });
  expect(second.settle(ticket, "confirmed")).toBe(true);
  expect(second.reserve(fault, "same-attachment", newOwner, startedAt + 4 * hour)).toEqual({
    status: "already-attempted",
  });
  expect(second.settle(ticket, "not-started")).toBe(false);
});

it("limits each session to three attempts across faults, owners and wall-clock rollback", () => {
  const { dataDir, ledger } = fixture();
  for (let n = 0; n < 3; n++) {
    const ticket = attempt(ledger, { ...fault, faultId: `fault-${n}` }, owner, startedAt + n);
    expect(ledger.settle(ticket, "confirmed")).toBe(true);
  }
  const next = { ...fault, faultId: "fault-four" };
  const fresh = new AntigravityRecoveryLedger(dataDir);
  for (const clock of [startedAt - hour, startedAt + hour - 1])
    expect(fresh.reserve(next, "same-attachment", newOwner, clock)).toEqual({
      status: "budget",
      retryAt: startedAt + hour,
    });
  expect(fresh.reserve(next, "same-attachment", newOwner, startedAt + hour)).toMatchObject({
    status: "reserved",
  });
});

it("shares the session window with explicit restarts and releases proven unused attempts", () => {
  const { dataDir, ledger } = fixture();
  const db = openManagedLedger(dataDir, true)!;
  try {
    db.exec(
      "CREATE TABLE orchestration_worker_restarts(request_id TEXT PRIMARY KEY,session_id TEXT,device_id TEXT,attempted_at INTEGER,pending INTEGER)",
    );
    db.prepare("INSERT INTO orchestration_worker_restarts VALUES(?,?,?,?,1)").run(
      "manual-id",
      fault.target.sessionId,
      fault.association.deviceId,
      startedAt,
    );
    expect(ledger.reserve(fault, "same-attachment", owner, startedAt + 1)).toEqual({
      status: "pending",
    });
    db.exec("UPDATE orchestration_worker_restarts SET pending=0");
    const ticket = attempt(ledger, fault, owner, startedAt + 2);
    expect(workerRestartBudget(db, fault.target.sessionId, startedAt + 3)).toMatchObject({
      maintenancePending: true,
      pending: null,
      retryAt: null,
    });
    expect(ledger.settle(ticket, "not-started")).toBe(true);
    expect(workerRestartBudget(db, fault.target.sessionId, startedAt + 3)).toMatchObject({
      maintenancePending: false,
      pending: null,
      retryAt: null,
    });
    expect(ledger.reserve(fault, "same-attachment", owner, startedAt + 4)).toEqual({
      status: "already-attempted",
    });
  } finally {
    db.close();
  }
});

it("replaces a zero-write close ticket only for the same original owner", () => {
  const { ledger } = fixture();
  const ticket = attempt(ledger);
  const reserveClose = (actor = owner) =>
    ledger.reserve(fault, "same-attachment", actor, startedAt + 1, () => true, {
      retryUnwrittenClose: true,
    });
  expect(reserveClose()).toEqual({ status: "pending" });
  expect(ledger.settle(ticket, "not-started")).toBe(true);
  expect(reserveClose(newOwner)).toEqual({ status: "already-attempted" });
  expect(reserveClose({ ...owner, leaseEpoch: owner.leaseEpoch + 1 })).toEqual({ status: "stale" });
  expect(
    ledger.reserve(fault, "same-attachment", owner, startedAt + 1, () => false, {
      retryUnwrittenClose: true,
    }),
  ).toEqual({ status: "stale" });
  const result = reserveClose();
  expect(result.status).toBe("reserved");
  if (result.status !== "reserved") throw new Error("Expected a fresh close ticket");
  expect(result.attempt.attemptId).not.toBe(ticket.attemptId);
  expect(ledger.settle(ticket, "confirmed")).toBe(false);
  expect(ledger.settle(result.attempt, "closed")).toBe(true);
  expect(reserveClose()).toEqual({ status: "already-attempted" });
  expect(ledger.read(fault)?.attempts).toMatchObject([{ ...result.attempt, status: "closed" }]);
});

it("keeps roots and neighboring sessions independent except during a shared restart", () => {
  const { ledger } = fixture();
  const { target, ...rootFault } = fault;
  const first = attempt(ledger);
  const neighbor = {
    ...fault,
    target: { ...target, sessionId: "session-b", nativeId: "native-b" },
  };
  const concurrent = attempt(ledger, neighbor);
  expect(ledger.reserve(rootFault, "restart-root", owner, startedAt)).toEqual({
    status: "pending",
  });
  expect(ledger.settle(first, "confirmed")).toBe(true);
  expect(ledger.settle(concurrent, "confirmed")).toBe(true);
  const root = ledger.reserve(rootFault, "restart-root", owner, startedAt);
  expect(root).toMatchObject({ status: "reserved" });
  expect(
    ledger.reserve({ ...fault, faultId: "after-root" }, "same-attachment", owner, startedAt),
  ).toEqual({ status: "pending" });
  expect(
    ledger.reserve({ ...rootFault, rootId: "b".repeat(64) }, "restart-root", owner, startedAt),
  ).toMatchObject({ status: "reserved" });
});

it("allows the new-attachment step only under a newer epoch on the original slot", () => {
  const { ledger } = fixture();
  expect(ledger.reserve(fault, "new-attachment", owner, startedAt)).toEqual({ status: "stale" });
  expect(
    ledger.reserve(
      fault,
      "new-attachment",
      { ...newOwner, slotId: "other", leaseEpoch: 12 },
      startedAt,
    ),
  ).toEqual({ status: "stale" });
  expect(
    ledger.reserve(fault, "new-attachment", { ...newOwner, leaseEpoch: 12 }, startedAt),
  ).toMatchObject({ status: "reserved" });
});

it("writes no recovery intent or settlement when a separate writer holds the ledger", () => {
  const { dataDir, ledger } = fixture();
  const db = openManagedLedger(dataDir, true)!;
  db.exec("BEGIN IMMEDIATE");
  try {
    expect(() => ledger.reserve(fault, "same-attachment", owner, startedAt)).toThrow();
    expect(ledger.read(fault)).toBeNull();
  } finally {
    db.exec("ROLLBACK");
    db.close();
  }
  expect(attempt(ledger).runtimeBootId).toBe(owner.runtimeBootId);
});

it("keeps a stable notice ID and blocks cleanup until evidence and budget have cleared", () => {
  const { dataDir, ledger } = fixture();
  const ticket = attempt(ledger);
  const fresh = new AntigravityRecoveryLedger(dataDir);
  const complete = { dependenciesClear: true, faultClosed: true };
  expect(ledger.reserveNotice(fault, "recovered")).toBeNull();
  expect(ledger.settle(ticket, "confirmed")).toBe(true);
  const notice = ledger.reserveNotice(fault, "recovered");
  expect(notice).toMatchObject({ status: "reserved", id: expect.any(String) });
  expect(fresh.reserveNotice(fault, "recovered")).toEqual({ status: "pending", id: notice?.id });
  expect(fresh.prune(fault, complete, startedAt + hour)).toBe(false);
  expect(fresh.recordNoticeDelivered(fault, "recovered", "wrong-id")).toBe(false);
  expect(fresh.recordNoticeDelivered(fault, "recovered", notice!.id)).toBe(true);
  expect(fresh.prune(fault, complete, startedAt + hour - 1)).toBe(false);
  expect(fresh.prune(fault, { ...complete, dependenciesClear: false }, startedAt + hour)).toBe(
    false,
  );
  expect(fresh.prune(fault, complete, startedAt + hour)).toBe(true);
  expect(fresh.read(fault)).toBeNull();
});

const handoff = {
  upgradeId: "upgrade-a",
  ...owner,
  bindingHostId: fault.bindingHostId,
  ...fault.target,
  ...fault.association,
  turnId: "turn-a",
  queueOriginRequestId: "queue-origin",
  attemptRequestId: "queue-attempt",
};
const drained = {
  kind: "drained" as const,
  admissionFrozen: true,
  originalWorkVerified: true,
  terminalConfirmed: true,
  descendantsVerified: true,
};
const interrupted = {
  ...drained,
  kind: "authorized-interruption" as const,
  authorizationVerified: true,
};

it("adopts upgrade handoff only with the exact old identity and preserves a partial handoff", () => {
  const { dataDir } = fixture();
  expect(recordAntigravityUpgradeHandoff(dataDir, handoff, drained)).toBe(true);
  expect(recordAntigravityUpgradeHandoff(dataDir, handoff, drained)).toBe(true);
  expect(readAntigravityUpgradeHandoff(dataDir, handoff)).toBe("drained");
  for (const mismatch of [
    { upgradeId: "another-upgrade" },
    { runtimeBootId: newOwner.runtimeBootId },
    { hostInstanceId: newOwner.hostInstanceId },
    { leaseEpoch: owner.leaseEpoch + 1 },
    { laneId: "another-lane" },
    { requestId: "another-request" },
    { turnId: "another-turn" },
    { attemptRequestId: "queue-retry" },
    { bindingCreatedAt: 502 },
  ])
    expect(readAntigravityUpgradeHandoff(dataDir, { ...handoff, ...mismatch })).toBeNull();
  const other = { ...handoff, requestId: "dispatch-b", turnId: null };
  expect(readAntigravityUpgradeHandoff(dataDir, other)).toBeNull();
  expect(recordAntigravityUpgradeHandoff(dataDir, other, interrupted)).toBe(true);
  expect(readAntigravityUpgradeHandoff(dataDir, other)).toBe("authorized-interruption");
  expect(recordAntigravityUpgradeHandoff(dataDir, handoff, interrupted)).toBe(false);
  expect(removeAntigravityUpgradeHandoff(dataDir, handoff, false)).toBe(false);
  expect(removeAntigravityUpgradeHandoff(dataDir, handoff, true)).toBe(true);
  expect(readAntigravityUpgradeHandoff(dataDir, handoff)).toBeNull();
  expect(readAntigravityUpgradeHandoff(dataDir, other)).toBe("authorized-interruption");
});

it("refuses a quit flag, active descendants, and unconfirmed or unauthorized stops as handoff proof", () => {
  const { dataDir } = fixture();
  for (const proof of [
    { ...drained, admissionFrozen: false },
    { ...drained, originalWorkVerified: false },
    { ...drained, descendantsVerified: false },
    { ...interrupted, authorizationVerified: false },
    { ...interrupted, terminalConfirmed: false },
  ])
    expect(recordAntigravityUpgradeHandoff(dataDir, handoff, proof)).toBe(false);
  expect(readAntigravityUpgradeHandoff(dataDir, handoff)).toBeNull();
  expect(existsSync(path.join(dataDir, "codex-managed"))).toBe(false);
});

it("pages only the current binding salt and keeps an alias from taking a second ticket", () => {
  const { ledger } = fixture();
  const first = attempt(ledger);
  expect(ledger.settle(first, "confirmed")).toBe(true);
  const alias = { ...fault, target: { ...fault.target, sessionId: "alias-id" } };
  expect(ledger.reserve(alias, "same-attachment", owner, startedAt)).toEqual({ status: "stale" });
  const second = attempt(ledger, { ...fault, faultId: "another-event" });
  expect(ledger.settle(second, "confirmed")).toBe(true);
  const old = { ...fault, bindingHostId: "old-salt", rootId: "b".repeat(64) };
  expect(attempt(ledger, old).faultKey).toEqual(expect.any(String));

  const scope = { bindingHostId: fault.bindingHostId, rootId: fault.rootId };
  const pageOne = ledger.list(scope, null, 1);
  expect(pageOne.entries).toHaveLength(1);
  expect(pageOne.nextCursor).toEqual(pageOne.entries[0]?.faultKey);
  const pageTwo = ledger.list(scope, pageOne.nextCursor, 1);
  expect(pageTwo.entries).toHaveLength(1);
  expect(pageTwo.nextCursor).toBeNull();
  expect(new Set([...pageOne.entries, ...pageTwo.entries].map(({ faultKey }) => faultKey))).toEqual(
    new Set([first.faultKey, second.faultKey]),
  );
});

it("rechecks ownership under the write transaction before reserving", () => {
  const { dataDir, ledger } = fixture();
  const db = openManagedLedger(dataDir, true)!;
  try {
    db.exec("CREATE TABLE owner (epoch INTEGER)");
    db.prepare("INSERT INTO owner VALUES(?)").run(owner.leaseEpoch + 1);
    const result = ledger.reserve(fault, "same-attachment", owner, startedAt, (database) => {
      expect(database.isTransaction).toBe(true);
      return database.prepare("SELECT epoch FROM owner").get()?.epoch === owner.leaseEpoch;
    });
    expect(result).toEqual({ status: "stale" });
    expect(ledger.read(fault)).toBeNull();
  } finally {
    db.close();
  }
});

it("gives neither a fresh budget nor an empty startup page on damaged records", () => {
  const { dataDir, ledger } = fixture();
  const first = attempt(ledger);
  const db = openManagedLedger(dataDir)!;
  try {
    db.prepare("UPDATE antigravity_recovery_v1 SET record=? WHERE fault_key=?").run(
      "broken",
      first.faultKey,
    );
    expect(() => ledger.read(fault)).toThrow();
    expect(() => ledger.list({ bindingHostId: fault.bindingHostId })).toThrow();
    expect(() =>
      ledger.reserve({ ...fault, faultId: "other" }, "same-attachment", owner, startedAt),
    ).toThrow();
    expect(db.prepare("SELECT count(*) AS total FROM antigravity_recovery_v1").get()?.total).toBe(
      1,
    );
  } finally {
    db.close();
  }
});

it("keeps a failed recovery settlement invisible and leaves the prior reservation retryable", () => {
  const { dataDir, ledger } = fixture();
  const first = attempt(ledger);
  const db = openManagedLedger(dataDir)!;
  try {
    db.exec(`CREATE TRIGGER fixture_abort BEFORE UPDATE ON antigravity_recovery_v1
      BEGIN SELECT RAISE(ABORT, 'fixture interrupted settlement'); END`);
    expect(() => ledger.settle(first, "confirmed")).toThrow("fixture interrupted settlement");
    expect(ledger.read(fault)?.attempts).toMatchObject([{ status: "reserved" }]);
    expect(ledger.reserve(fault, "same-attachment", owner, startedAt)).toEqual({
      status: "pending",
    });
    db.exec("DROP TRIGGER fixture_abort");
  } finally {
    db.close();
  }
  expect(ledger.settle(first, "confirmed")).toBe(true);
});

it("keeps a confirmed handoff unchanged if another row cannot commit", () => {
  const { dataDir } = fixture();
  expect(recordAntigravityUpgradeHandoff(dataDir, handoff, drained)).toBe(true);
  const later = { ...handoff, requestId: "dispatch-later" };
  const db = openManagedLedger(dataDir)!;
  try {
    db.exec(`CREATE TRIGGER fixture_abort BEFORE INSERT ON antigravity_upgrade_handoffs_v1
      BEGIN SELECT RAISE(ABORT, 'fixture interrupted handoff'); END`);
    expect(() => recordAntigravityUpgradeHandoff(dataDir, later, drained)).toThrow(
      "fixture interrupted handoff",
    );
    expect(readAntigravityUpgradeHandoff(dataDir, handoff)).toBe("drained");
    expect(readAntigravityUpgradeHandoff(dataDir, later)).toBeNull();
  } finally {
    db.close();
  }
});

it.each(["automatic", "manual"])(
  "allows one durable reservation against a concurrent %s restart",
  async (peer) => {
    const { dataDir, ledger } = fixture();
    const { registry, agy } = assignedRegistry(dataDir);
    const entry = path.join(dataDir, "recovery-race.mjs");
    const bundle = path.join(dataDir, "recovery-race.cjs");
    const modulePath = (file: string) =>
      JSON.stringify(
        fileURLToPath(new URL("../../../packages/backend/src/" + file, import.meta.url)),
      );
    writeFileSync(
      entry,
      `export { AntigravityRecoveryLedger } from ${modulePath("agents/antigravity/recovery-ledger.ts")};
` + `export { LeadRegistry } from ${modulePath("orchestration-registry.ts")};`,
    );
    await build({
      configFile: false,
      logLevel: "silent",
      build: {
        target: "node22",
        outDir: dataDir,
        emptyOutDir: false,
        lib: {
          entry,
          formats: ["cjs"],
          fileName: () => path.basename(bundle),
        },
        rolldownOptions: { external: (id) => id.startsWith("node:") || id === "koffi" },
      },
    });

    let ready = 0;
    const release = Promise.withResolvers<void>();
    const children = [owner, newOwner].map((actor, index) =>
      spawn(
        process.execPath,
        [
          "-e",
          `
        const { AntigravityRecoveryLedger, LeadRegistry } = require(process.argv[1]);
        const [dataDir, fault, actor, at, lane, manual] = JSON.parse(process.argv[2]);
        process.stdin.once("data", () => {
          try {
            if (manual) {
              const registry = new LeadRegistry(dataDir, actor.runtimeBootId);
              const { leadId, deviceId } = fault.association;
              const result = registry.reserveWorkerRestart(leadId, lane, deviceId, "concurrent-manual", at);
              process.stdout.write((result.pending ? "pending" : "reserved") + "\\n");
            } else {
              const result = new AntigravityRecoveryLedger(dataDir).reserve(fault, "same-attachment", actor, at);
              process.stdout.write(result.status + "\\n");
            }
          } catch (error) {
            if ((error.errcode & 0xff) === 5) process.stdout.write("ledger-busy\\n");
            else if (error.message === "worker-restart-in-progress") process.stdout.write("pending\\n");
            else throw error;
          }
        });
        process.stdout.write("ready\\n");`,
          bundle,
          JSON.stringify([dataDir, fault, actor, startedAt, agy, peer === "manual" && index === 1]),
        ],
        { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
      ),
    );
    onTestFinished(() => {
      for (const child of children)
        if (child.exitCode === null && child.signalCode === null) child.kill();
    });
    const results = await Promise.all(
      children.map(
        (child) =>
          new Promise<string>((resolve, reject) => {
            let stdout = "";
            let stderr = "";
            child.stdout.setEncoding("utf8").on("data", (data: string) => {
              const first = !stdout.includes("\n");
              stdout += data;
              if (first && stdout.startsWith("ready\n") && ++ready === children.length)
                release.resolve();
            });
            child.stderr.setEncoding("utf8").on("data", (data: string) => {
              stderr += data;
            });
            child.once("error", reject);
            child.stdin.once("error", reject);
            child.once("close", (code) => {
              if (code === 0) resolve(stdout.trim().split("\n").at(-1)!);
              else reject(new Error(stderr));
            });
            void release.promise.then(() => child.stdin.end("go"));
          }),
      ),
    );
    expect(results.filter((status) => status === "reserved")).toHaveLength(1);
    expect(
      results.filter((status) => status === "pending" || status === "ledger-busy"),
    ).toHaveLength(1);
    const persisted = ledger.read(fault)?.attempts ?? [];
    const manual = registry.workerRestartWindow(agy.sessionId, startedAt).pending;
    expect(persisted.length + Number(manual !== null)).toBe(1);
    if (manual) expect(manual.requestId).toBe("concurrent-manual");
    else expect(persisted).toMatchObject([{ status: "reserved" }]);
    expect(ledger.reserve(fault, "same-attachment", newOwner, startedAt)).toEqual({
      status: "pending",
    });
  },
  15_000,
);
