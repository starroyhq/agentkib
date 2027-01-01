import { DatabaseSync } from "node:sqlite";
import { performance } from "node:perf_hooks";
import { expect, vi } from "vitest";
import { AntigravityAcp } from "../../../../packages/backend/src/agents/antigravity/antigravity-acp";
import { AntigravitySessionProvider } from "../../../../packages/backend/src/agents/antigravity/session-provider";
import { claudeProjectAgentBridge } from "../../../../packages/backend/src/agents/claude/claude-project-agent-bridge";
import { DevinSessionProvider } from "../../../../packages/backend/src/agents/devin/session-provider";
import { readControlReceipt } from "../../../../packages/backend/src/control-receipt";
import { withManagedLedgerReader } from "../../../../packages/backend/src/managed-ledger";
import type { OrchestrationService } from "../../../../packages/backend/src/orchestration-service";
import type { WebReadRequests } from "../../../../packages/backend/src/web-read";
import { createClaudeBridgeFixture } from "./claude-bridge";

export const acpWorkerLifetimeCases = [
  { boundary: "provider entry", age: 35_001 },
  { boundary: "dispatch write lock", age: 35_000 },
  { boundary: "dispatch write lock", age: 35_001 },
  { boundary: "dispatch mark update", age: 35_000 },
  { boundary: "dispatch mark update", age: 35_001 },
  { boundary: "dispatch commit", age: 35_000 },
  { boundary: "dispatch commit", age: 35_001 },
  { boundary: "unconfirmed dispatch commit", age: 35_000 },
  { boundary: "unconfirmed dispatch rollback", age: 35_001 },
  { boundary: "queue ID lookup", age: 35_000 },
  { boundary: "queue ID lookup", age: 35_001 },
] as const;
export const agyNativeDeadlineCases = [
  { boundary: "native frame before deadline", age: 35_000 },
  { boundary: "native frame at deadline", age: 35_000 },
] as const;
type LifetimeCase = (typeof acpWorkerLifetimeCases | typeof agyNativeDeadlineCases)[number];

type AcpFixtureLead = {
  dataDir: string;
  workspace: string;
  workspaceId: string;
  service: OrchestrationService;
};

export function connectAcpFixtureLead(
  cleanups: Array<() => Promise<void>>,
  { dataDir, workspace, workspaceId, service }: AcpFixtureLead,
) {
  const lead = claudeProjectAgentBridge(
    { ownedTerminalReportIds: () => new Set(), drainReturnedReports: () => false },
    () => service,
  );
  return createClaudeBridgeFixture(cleanups, {
    dataDir,
    workspace,
    workspaceId,
    sessionId: "fixture-lead",
    bootId: "fixture-boot",
  })(10_000, lead);
}

export async function expectAcpWorkerLifetime(
  { boundary, age }: LifetimeCase,
  context: AcpFixtureLead & {
    workerSessionId: string;
    deviceId: string;
    web: WebReadRequests;
    requiresNativeCompletion?: true;
    delivered(text: string): number;
  },
) {
  const { dataDir, workerSessionId, deviceId, web, delivered } = context;
  const cleanups: Array<() => Promise<void>> = [];
  const terminal = await connectAcpFixtureLead(cleanups, context);
  const connectedAt = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(connectedAt);
  const nativeExpired = boundary === "native frame at deadline";
  const nativeDeadline = nativeExpired || boundary === "native frame before deadline";
  const previousStackDepth = Error.stackTraceLimit;
  if (nativeDeadline) Error.stackTraceLimit = Math.max(previousStackDepth, 32);
  const startedAt = performance.now();
  let monotonic = startedAt;
  const nativeClock = nativeDeadline
    ? vi.spyOn(performance, "now").mockImplementation(() => monotonic)
    : undefined;
  try {
    const poll = await terminal.post("/v1/commands", {
      afterCommandId: null,
      waitMs: 0,
      leadTools: true,
    });
    expect(poll.status).toBe(200);
    const worker = async (text: string) => {
      const response = await terminal.post("/v1/lead-call", {
        name: "worker_send",
        input: { worker: "worker-1", mode: "queue", text },
      });
      expect(response.status).toBe(200);
      return JSON.parse(response.body.text) as {
        requestId: string;
        accepted: boolean;
        operation: string;
        controlOutcome: string;
        reason?: string;
      };
    };
    const queue = boundary === "queue ID lookup";
    if (queue)
      expect(await worker("Start the Worker before adding follow-up work")).toMatchObject({
        accepted: true,
        operation: "send",
      });
    const ageNow = () => clock.mockReturnValue(connectedAt + age);
    const providerType = context.requiresNativeCompletion
      ? AntigravitySessionProvider.prototype
      : DevinSessionProvider.prototype;
    const actualProvider = vi.spyOn(providerType, "control");
    let providerEntries: unknown[] = [];
    let authorityChecks = 0;
    const control = web.managedControl;
    const provider = vi.spyOn(web, "managedControl").mockImplementation(function (
      this: WebReadRequests,
      ...args
    ) {
      if (args[2]?.delegated && args[2].beforeWorkerDispatch) {
        authorityChecks++;
        if (boundary === "provider entry") ageNow();
      }
      return control.apply(this, args);
    });
    let dispatch: DatabaseSync | undefined;
    let commits = 0;
    let rollbacks = 0;
    let marks = 0;
    const unconfirmedCommit = boundary === "unconfirmed dispatch commit";
    const unconfirmedRollback = boundary === "unconfirmed dispatch rollback";
    const unconfirmed = unconfirmedCommit || unconfirmedRollback;
    const afterMark = boundary === "dispatch mark update" || unconfirmedRollback;
    const afterCommit = boundary === "dispatch commit" || unconfirmedCommit;
    const exec = DatabaseSync.prototype.exec;
    const dispatchObserver = vi
      .spyOn(DatabaseSync.prototype, "exec")
      .mockImplementation(function (this: DatabaseSync, sql) {
        if (
          sql === "BEGIN IMMEDIATE" &&
          !dispatch &&
          new Error().stack?.includes("dispatchManagedCommand")
        )
          dispatch = this;
        exec.call(this, sql);
        if (this !== dispatch) return;
        if (sql === "BEGIN IMMEDIATE" && boundary === "dispatch write lock") ageNow();
        if (sql === "ROLLBACK") {
          rollbacks++;
          if (unconfirmedRollback) throw new Error("Dispatch ROLLBACK acknowledgement was lost");
        }
        if (sql === "COMMIT") {
          commits++;
          if (afterCommit) ageNow();
          if (unconfirmedCommit) throw new Error("Dispatch COMMIT acknowledgement was lost");
        }
      });
    let lookups = 0;
    let finalAssignmentReads = 0;
    const prepare = DatabaseSync.prototype.prepare;
    const queueObserver = vi
      .spyOn(DatabaseSync.prototype, "prepare")
      .mockImplementation(function (this: DatabaseSync, sql) {
        const statement = prepare.call(this, sql);
        if (this === dispatch && sql.startsWith("UPDATE managed_commands SET phase='dispatched'")) {
          const run = statement.run.bind(statement);
          statement.run = (...args: Parameters<typeof run>) => {
            const result = run(...args);
            marks += Number(result.changes);
            if (afterMark) ageNow();
            return result;
          };
        }
        if (
          queue &&
          sql === "SELECT 1 FROM managed_commands WHERE request_id=?" &&
          new Error().stack?.includes("authorizeQueueInsertion")
        ) {
          const get = statement.get.bind(statement);
          statement.get = (...args: Parameters<typeof get>) => {
            const result = get(...args);
            if (!lookups) {
              lookups++;
              ageNow();
            }
            return result;
          };
        }
        if (
          nativeDeadline &&
          commits === 1 &&
          sql === "SELECT record FROM orchestration_leads WHERE session_id=?"
        ) {
          const get = statement.get.bind(statement);
          statement.get = (...args: Parameters<typeof get>) => {
            const result = get(...args);
            if (new Error().stack?.includes("assertEffectSources")) {
              finalAssignmentReads++;
              monotonic = startedAt + (nativeExpired ? 10_000 : 9_999);
              ageNow();
            }
            return result;
          };
        }
        return statement;
      });

    const text = "First offer from the terminal Lead at the ACP lifetime boundary";
    const result = await worker(text).finally(() => {
      providerEntries = actualProvider.mock.calls.map(([value]) => value.requestId);
      actualProvider.mockRestore();
      queueObserver.mockRestore();
      dispatchObserver.mockRestore();
      provider.mockRestore();
    });
    const active = age === 35_000;
    const accepted = active && !unconfirmed && !nativeExpired;
    const outcome = unconfirmed ? "unknown" : accepted ? "accepted" : "not-dispatched";
    const awaitingCompletion = accepted && !queue && context.requiresNativeCompletion;
    const beforeProvider = boundary === "provider entry";
    const checksDispatch =
      afterCommit || afterMark || nativeDeadline || boundary === "dispatch write lock";
    const reason = unconfirmed
      ? "control-outcome-unconfirmed"
      : nativeExpired
        ? "operation_busy"
        : "lead-unavailable";
    expect(authorityChecks).toBe(1);
    if (!queue)
      expect(providerEntries.filter((id) => id === result.requestId)).toHaveLength(
        beforeProvider ? 0 : 1,
      );
    expect.soft(!!dispatch).toBe(checksDispatch);
    expect
      .soft(marks)
      .toBe(checksDispatch && (active || boundary !== "dispatch write lock") ? 1 : 0);
    expect.soft(commits).toBe(afterCommit || (checksDispatch && active) ? 1 : 0);
    if (boundary !== "dispatch write lock" || active)
      expect.soft(rollbacks).toBe(!active && afterMark ? 1 : 0);
    if (queue) expect(lookups).toBe(1);
    if (nativeDeadline) expect(finalAssignmentReads).toBe(1);
    expect.soft(result).toMatchObject({
      operation: queue ? "queue-add" : "send",
      accepted,
      controlOutcome: outcome,
      ...(!accepted && { reason }),
    });
    expect.soft((await terminal.manage("bridge-status")).connected).toBe(active);
    const receipt = readControlReceipt(dataDir, { requestId: result.requestId, deviceId });
    expect.soft(receipt).toMatchObject(
      beforeProvider
        ? { requestId: result.requestId, found: false }
        : {
            requestId: result.requestId,
            sessionId: workerSessionId,
            status: awaitingCompletion ? "unknown" : outcome,
            ...(!accepted && !unconfirmed && { ack: { reason } }),
          },
    );
    if (!beforeProvider && !queue && (context.requiresNativeCompletion || unconfirmed)) {
      const evidence = unconfirmed
        ? {
            phase: unconfirmedCommit ? "resolved" : "prepared",
            ledger_row_state: "resolved",
            preservation_state: "unknown-unproven",
            settlement_state: "withheld",
          }
        : accepted
          ? { phase: "resolved", settlement_state: "withheld", accepted: 1, completed: 0 }
          : { phase: "resolved", settlement_state: "rejected", accepted: 0, completed: 0 };
      expect
        .soft(
          withManagedLedgerReader(dataDir, (db) =>
            db
              .prepare(
                `SELECT phase,ledger_row_state,preservation_state,settlement_state,
             json_extract(result,'$.accepted') AS accepted,
             json_extract(result,'$.completed') AS completed
             FROM managed_commands WHERE request_id=?`,
              )
              .get(result.requestId),
          ),
        )
        .toMatchObject(evidence);
    }
    expect
      .soft(
        withManagedLedgerReader(dataDir, (db) =>
          db
            .prepare("SELECT status,reason FROM worker_dispatches WHERE request_id=?")
            .get(result.requestId),
        ),
      )
      .toMatchObject(
        accepted
          ? { status: queue ? "queued" : "sent", reason: null }
          : { status: outcome, reason },
      );
    if (queue) {
      const queued = withManagedLedgerReader(dataDir, (db) =>
        db
          .prepare("SELECT record FROM claude_host_states WHERE instr(record,?)>0")
          .all(result.requestId)
          .flatMap(
            ({ record }) =>
              JSON.parse(String(record)).work as Array<{
                originRequestId?: string;
                input?: unknown;
              }>,
          )
          .filter(
            (item) =>
              item.originRequestId === result.requestId && String(item.input).includes(text),
          ),
      );
      expect(queued).toHaveLength(active ? 1 : 0);
    }
    expect(delivered(text)).toBe(accepted && !queue ? 1 : 0);
    if (!accepted && !queue && !unconfirmed && context.requiresNativeCompletion)
      expect(await web.projectAgentWorkerSendLive(workerSessionId)).toMatchObject({
        status: "idle",
      });
  } finally {
    if (nativeDeadline) Error.stackTraceLimit = previousStackDepth;
    nativeClock?.mockRestore();
    clock.mockRestore();
    for (const cleanup of cleanups.reverse()) await cleanup();
  }
}

export const acpWorkerStopCases = [
  { boundary: "valid at commit", accepted: true },
  { boundary: "expires after commit", accepted: false },
  { boundary: "pause restored after commit", accepted: false },
  { boundary: "expires after native handoff", accepted: true },
] as const;

type AcpWorkerStopCase = (typeof acpWorkerStopCases)[number];

export async function expectAcpWorkerStop(
  { boundary, accepted }: AcpWorkerStopCase,
  context: AcpFixtureLead & {
    workerSessionId: string;
    nativeId: string;
    deviceId: string;
    live(): Promise<unknown>;
    ended?(): Promise<unknown>;
  },
) {
  const { dataDir, service, workerSessionId, nativeId, deviceId, live } = context;
  const running = (await live()) as { turnId: string; status: string };
  expect(running).toMatchObject({ turnId: expect.any(String), status: "running" });
  const cleanups: Array<() => Promise<void>> = [];
  const terminal = await connectAcpFixtureLead(cleanups, context);
  const started = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(started);
  const originalCancel = AntigravityAcp.prototype.cancel;
  const frames: Array<{ sessionId: string }> = [];
  const encountered = Promise.withResolvers<void>();
  const cancel = vi.spyOn(AntigravityAcp.prototype, "cancel").mockImplementation(function (
    this: AntigravityAcp,
    ...args
  ) {
    const write = this.writer.write;
    const physical = vi.spyOn(this.writer, "write").mockImplementation(function (
      this: AntigravityAcp["writer"],
      ...writeArgs: Parameters<typeof write>
    ) {
      const frame = JSON.parse(String(writeArgs[0]));
      if (frame.method === "session/cancel") {
        frames.push(frame.params);
        if (boundary === "expires after native handoff") clock.mockReturnValue(started + 35_001);
        encountered.resolve();
      }
      return Reflect.apply(write, this, writeArgs);
    });
    return originalCancel.apply(this, args).finally(() => physical.mockRestore());
  });
  const exec = DatabaseSync.prototype.exec;
  let dispatch: DatabaseSync | undefined;
  let committed = 0;
  const observer = vi
    .spyOn(DatabaseSync.prototype, "exec")
    .mockImplementation(function (this: DatabaseSync, sql) {
      if (
        sql === "BEGIN IMMEDIATE" &&
        !dispatch &&
        new Error().stack?.includes("dispatchManagedCommand")
      )
        dispatch = this;
      exec.call(this, sql);
      if (this !== dispatch || sql !== "COMMIT") return;
      committed++;
      if (boundary === "expires after commit") clock.mockReturnValue(started + 35_001);
      if (boundary === "valid at commit") clock.mockReturnValue(started + 35_000);
      if (boundary === "pause restored after commit") {
        expect(service.pause("fixture-lead").paused).toBe(true);
        expect(service.resume("fixture-lead", deviceId).paused).toBe(false);
      }
    });
  try {
    const initial = await terminal.post("/v1/commands", {
      afterCommandId: null,
      waitMs: 0,
      leadTools: true,
    });
    expect(initial.status).toBe(200);
    const response = await terminal.post("/v1/lead-call", {
      name: "worker_stop",
      input: { worker: "worker-1" },
    });
    expect(response.status).toBe(200);
    const result = JSON.parse(response.body.text) as { requestId: string };
    const outcome = accepted ? "accepted" : "not-dispatched";
    const reason =
      boundary === "pause restored after commit" ? "delegation-paused" : "lead-unavailable";
    expect.soft(result).toMatchObject({
      requestId: expect.any(String),
      accepted,
      controlOutcome: outcome,
      ...(!accepted && { reason }),
    });
    expect(committed).toBe(1);
    if (accepted) await encountered.promise;
    expect.soft(frames).toEqual(accepted ? [{ sessionId: nativeId }] : []);
    expect
      .soft(readControlReceipt(dataDir, { requestId: result.requestId, deviceId }))
      .toMatchObject({
        requestId: result.requestId,
        sessionId: workerSessionId,
        operation: "stop",
        status: outcome,
        ...(!accepted && { ack: { reason } }),
      });
    if (!accepted && frames.length === 0) {
      expect(await live()).toMatchObject({
        turnId: running.turnId,
        status: "running",
        stopEnabled: true,
      });
      expect(service.pause("fixture-lead").paused).toBe(true);
      const person = await service.stopWorker("fixture-lead", workerSessionId, deviceId);
      expect(person).toMatchObject({ accepted: true, requestId: expect.any(String) });
      expect(person.requestId).not.toBe(result.requestId);
      await encountered.promise;
      expect(frames).toEqual([{ sessionId: nativeId }]);
      expect(readControlReceipt(dataDir, { requestId: person.requestId!, deviceId })).toMatchObject(
        {
          requestId: person.requestId,
          operation: "stop",
          status: "accepted",
        },
      );
    }
    await context.ended?.();
  } finally {
    observer.mockRestore();
    cancel.mockRestore();
    clock.mockRestore();
    for (const cleanup of cleanups.reverse()) await cleanup();
  }
}
