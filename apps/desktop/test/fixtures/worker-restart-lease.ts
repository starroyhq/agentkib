import { randomUUID } from "node:crypto";
import {
  claimManagedCommand,
  dispatchManagedCommand,
} from "../../../../packages/backend/src/managed-ledger";
import {
  defaultLeadScope,
  LeadRegistry,
  type Lane,
} from "../../../../packages/backend/src/orchestration-registry";
import { pendingWorkerRestartLeases } from "../../../../packages/backend/src/orchestration-worker-restart-recovery";

const persistedRestart = {
  codex: { operation: "worker-restart", executionMode: "codex-managed" },
  devin: { operation: "stop", executionMode: "devin-print" },
} as const;

export function reserveColdWorkerRestart(
  dataDir: string,
  sessionId: string,
  agent: "codex" | "devin",
) {
  const requestId = randomUUID();
  const deviceId = "lease-owner";
  const workspaceId = "workspace";
  const runtimeBootId = "previous-boot";
  const lead = "lease-fixture-lead";
  const lane: Lane = {
    id: randomUUID(),
    name: "worker-1",
    agent,
    sessionId,
    workspaceId,
    policyId: null,
    title: null,
    createdAt: new Date().toISOString(),
    reportedTurns: [],
    lastReport: null,
  };
  const registry = new LeadRegistry(dataDir, runtimeBootId);
  registry.registerWorkers(
    lead,
    () => [lane],
    null,
    () => ({
      sessionId: lead,
      deviceId,
      createdAt: lane.createdAt,
      paused: false,
      reason: null,
      scope: defaultLeadScope([workspaceId]),
    }),
  );
  registry.reserveWorkerRestart(lead, lane, deviceId, requestId);
  claimManagedCommand(dataDir, requestId, sessionId, "restart", deviceId, {
    ...persistedRestart[agent],
    workspaceId,
    runtimeBootId,
    turnId: "old-turn",
  });
  dispatchManagedCommand(dataDir, requestId);
  const lease = pendingWorkerRestartLeases(dataDir).find((item) => item.requestId === requestId);
  if (!lease) throw new Error("missing Worker restart lease fixture");
  return { lease, registry };
}
