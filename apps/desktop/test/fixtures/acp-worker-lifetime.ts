import { DatabaseSync } from "node:sqlite";
import { expect, vi } from "vitest";
import { claudeProjectAgentBridge } from "../../../../packages/backend/src/agents/claude/claude-project-agent-bridge";
import { readControlReceipt } from "../../../../packages/backend/src/control-receipt";
import { withManagedLedgerReader } from "../../../../packages/backend/src/managed-ledger";
import type { OrchestrationService } from "../../../../packages/backend/src/orchestration-service";
import type { WebReadRequests } from "../../../../packages/backend/src/web-read";
import { createClaudeBridgeFixture } from "./claude-bridge";

export const acpWorkerLifetimeCases = [
  { boundary: "provider entry", age: 35_001 },
  { boundary: "dispatch commit", age: 35_000 },
  { boundary: "dispatch commit", age: 35_001 },
  { boundary: "queue ID lookup", age: 35_000 },
  { boundary: "queue ID lookup", age: 35_001 },
] as const;
type LifetimeCase = (typeof acpWorkerLifetimeCases)[number];

export async function expectAcpWorkerLifetime(
  { boundary, age }: LifetimeCase,
  context: {
    dataDir: string;
    workspace: string;
    workspaceId: string;
    workerSessionId: string;
    deviceId: string;
    service: OrchestrationService;
    web: WebReadRequests;
    requiresNativeCompletion?: true;
    delivered(text: string): number;
  },
) {
  const { dataDir, workspace, workspaceId, workerSessionId, deviceId, service, web, delivered } =
    context;
  const cleanups: Array<() => Promise<void>> = [];
  const lead = claudeProjectAgentBridge(
    { ownedTerminalReportIds: () => new Set(), drainReturnedReports: () => false },
    () => service,
  );
  const terminal = await createClaudeBridgeFixture(cleanups, {
    dataDir,
    workspace,
    workspaceId,
    sessionId: "fixture-lead",
    bootId: "fixture-boot",
  })(10_000, lead);
  const connectedAt = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(connectedAt);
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
        if (this === dispatch && sql === "COMMIT") {
          commits++;
          if (boundary === "dispatch commit") ageNow();
        }
      });
    let lookups = 0;
    const prepare = DatabaseSync.prototype.prepare;
    const queueObserver = vi
      .spyOn(DatabaseSync.prototype, "prepare")
      .mockImplementation(function (this: DatabaseSync, sql) {
        const statement = prepare.call(this, sql);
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
        return statement;
      });

    const text = "First offer from the terminal Lead at the ACP lifetime boundary";
    const result = await worker(text).finally(() => {
      queueObserver.mockRestore();
      dispatchObserver.mockRestore();
      provider.mockRestore();
    });
    const active = age === 35_000;
    const awaitingCompletion = active && !queue && context.requiresNativeCompletion;
    expect(authorityChecks).toBe(1);
    expect(commits).toBe(boundary === "dispatch commit" ? 1 : 0);
    if (queue) expect(lookups).toBe(1);
    expect.soft(result).toMatchObject({
      operation: queue ? "queue-add" : "send",
      accepted: active,
      controlOutcome: active ? "accepted" : "not-dispatched",
      ...(!active && { reason: "lead-unavailable" }),
    });
    expect.soft((await terminal.manage("bridge-status")).connected).toBe(active);
    expect
      .soft(readControlReceipt(dataDir, { requestId: result.requestId, deviceId }))
      .toMatchObject({
        requestId: result.requestId,
        sessionId: workerSessionId,
        status: awaitingCompletion ? "unknown" : active ? "accepted" : "not-dispatched",
        ...(!active && { ack: { reason: "lead-unavailable" } }),
      });
    if (awaitingCompletion)
      expect(
        withManagedLedgerReader(dataDir, (db) =>
          db
            .prepare(
              "SELECT phase,settlement_state,json_extract(result,'$.accepted') AS accepted,json_extract(result,'$.completed') AS completed FROM managed_commands WHERE request_id=?",
            )
            .get(result.requestId),
        ),
      ).toMatchObject({
        phase: "resolved",
        settlement_state: "withheld",
        accepted: 1,
        completed: 0,
      });
    expect
      .soft(
        withManagedLedgerReader(dataDir, (db) =>
          db
            .prepare("SELECT status,reason FROM worker_dispatches WHERE request_id=?")
            .get(result.requestId),
        ),
      )
      .toMatchObject(
        active
          ? { status: queue ? "queued" : "sent", reason: null }
          : { status: "not-dispatched", reason: "lead-unavailable" },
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
    expect(delivered(text)).toBe(active && !queue ? 1 : 0);
  } finally {
    clock.mockRestore();
    for (const cleanup of cleanups.reverse()) await cleanup();
  }
}
