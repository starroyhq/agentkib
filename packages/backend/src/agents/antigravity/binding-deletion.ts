import { z } from "zod";
import {
  beginManagedLedgerWrite,
  claimManagedCommand,
  finishManagedCommand,
  notifyManagedCommandResolution,
  openManagedLedger,
  readPendingManagedCommands,
  replayManagedCommand,
  resolvePreparedManagedCommand,
  type PendingManagedCommand,
  withManagedLedgerReader,
} from "../../managed-ledger";
import { controlReceiptFingerprint, stableJson } from "../../sessions/control-receipts";
import {
  managedBindingHostId,
  readManagedBinding,
  retireManagedBinding,
  type ManagedBinding,
} from "../../sessions/managed-bindings";
import { hasWorkerTasksTable, pendingWorkerTaskRequestIds } from "../../orchestration-turn-sources";
import { readUnreportedStartedTasks } from "../../orchestration-worker-task-recovery";
import { lexicalPathIdentity } from "../../paths";
import type { BackendStore } from "../../store";
import { AcpUndispatchedError } from "./antigravity-acp";
import type { AntigravityTrajectoryVersion } from "./antigravity-local-store";
import { bindingWorkspace, eligibleAntigravityBinding } from "./binding-catalog";
import { hasPendingAntigravityMaintenance } from "./recovery-progress";
import { acquireAntigravitySessionLease, waitForAntigravityExit } from "./session-lease";
import type { AntigravityRunnerRecord } from "./session-target";

const schema = z.strictObject({
  operation: z.literal("delete"),
  requestId: z.uuid(),
  sessionId: z.string().min(1).max(256),
  deviceId: z
    .string()
    .min(1)
    .max(256)
    .regex(/^[A-Za-z0-9_:-]+$/),
  runtimeBootId: z.string().min(1).max(256),
  expectedRevision: z.number().int().nonnegative(),
  experimentalEnabled: z.boolean(),
});

function workerHasUnsettledWork(dataDir: string, sessionId: string): boolean {
  return (
    withManagedLedgerReader(
      dataDir,
      (database) => {
        if (!hasWorkerTasksTable(database)) return false;
        const workers = database
          .prepare(`
      SELECT lead.session_id AS leadId, json_extract(lane.value,'$.id') AS laneId
      FROM orchestration_leads lead, json_each(lead.record,'$.lanes') lane
      WHERE json_extract(lane.value,'$.sessionId')=?`)
          .all(sessionId);
        return workers.some(
          ({ leadId, laneId }) =>
            typeof leadId === "string" &&
            typeof laneId === "string" &&
            (pendingWorkerTaskRequestIds(database, leadId, laneId).length > 0 ||
              readUnreportedStartedTasks(database, leadId, laneId).length > 0),
        );
      },
      "no-wait",
    ) === true
  );
}

function interruptedDelete(command: PendingManagedCommand, binding: ManagedBinding, boot: string) {
  const evidence = command.evidence;
  return (
    command.phase === "prepared" &&
    evidence?.operation === "delete" &&
    evidence.executionMode === "antigravity-acp-managed" &&
    evidence.workspaceId === binding.workspaceId &&
    typeof evidence.runtimeBootId === "string" &&
    evidence.runtimeBootId.length > 0 &&
    evidence.runtimeBootId !== boot
  );
}

export class AntigravityBindingDeletion {
  readonly #active = new Set<string>();

  constructor(
    private readonly host: {
      dataDir: string;
      environment: NodeJS.ProcessEnv;
      store: BackendStore;
      runtimeBootId: string;
      forgetSession(id: string): void;
      queueHasWork(id: string): boolean;
    },
    private readonly state: {
      enabled(): boolean;
      revision(id: string): number;
      busy(id: string): boolean;
      trajectory(nativeId: string, binding?: ManagedBinding): AntigravityTrajectoryVersion;
      withSlotCustody?<T>(slotId: string, nativeId: string, run: () => T): T | undefined;
      runner(id: string): AntigravityRunnerRecord | undefined;
      forgetUsageLimit(sessionId: string): void;
      forgetRunner(id: string, record: AntigravityRunnerRecord): void;
    },
  ) {}

  active(id: string): boolean {
    return this.#active.has(id);
  }

  blocksQueueAdd(id: string): boolean {
    if (this.active(id)) return true;
    try {
      const state = this.#readBinding(id);
      return state.status !== "missing" && !this.#binding(id, state);
    } catch {
      return true;
    }
  }

  #readBinding(id: string) {
    const { dataDir, store } = this.host;
    return readManagedBinding(dataDir, {
      provider: "antigravity",
      hostId: managedBindingHostId(store.sessions.identitySalt()),
      sessionId: id,
    });
  }

  #binding(id: string, current = this.#readBinding(id)): ManagedBinding | undefined {
    if (current.status !== "active") return;
    const { binding } = current;
    const { store } = this.host;
    const summary = store.sessions.get(id);
    const cwd = store.sessions.directories([id]).get(id)?.cwd;
    if (
      summary?.agent === "antigravity" &&
      !summary.sidechain &&
      summary.workspace_id === binding.workspaceId &&
      cwd &&
      lexicalPathIdentity(cwd) === lexicalPathIdentity(binding.verifiedCwd) &&
      store.sessions.id(binding.provider, binding.nativeId) === id &&
      eligibleAntigravityBinding(binding) &&
      bindingWorkspace(store.workspaces, binding)
    )
      return binding;
  }

  #hasUnconfirmedOperation(binding: ManagedBinding, except?: string) {
    // The runner reference may already be gone while its original close or resume is unresolved.
    return (
      hasPendingAntigravityMaintenance(this.host, binding) ||
      readPendingManagedCommands(this.host.dataDir, binding.sessionId).some(
        (command) =>
          command.requestId !== except &&
          !interruptedDelete(command, binding, this.host.runtimeBootId),
      )
    );
  }

  #settleInterruptedDeletes(binding: ManagedBinding, requestId?: string) {
    const { dataDir, runtimeBootId } = this.host;
    const pending = readPendingManagedCommands(dataDir, binding.sessionId).filter(
      (command) =>
        (!requestId || command.requestId === requestId) &&
        interruptedDelete(command, binding, runtimeBootId),
    );
    if (!pending.length) return;
    const database = openManagedLedger(dataDir);
    if (!database) throw new AcpUndispatchedError("session-unavailable");
    try {
      beginManagedLedgerWrite(database);
      // A delete commits the retirement and its receipt together. Under the same lease,
      // an earlier boot's prepared delete could only have been interrupted before commit.
      for (const { requestId } of pending) {
        resolvePreparedManagedCommand(database, binding.sessionId, {
          requestId,
          result: {
            sessionId: binding.sessionId,
            requestId,
            runtimeBootId,
            accepted: false,
            completed: false,
            controlOutcome: "not-dispatched",
            reason: "request-interrupted",
          },
        });
      }
      database.exec("COMMIT");
    } finally {
      database.close();
    }
    for (const { requestId } of pending) notifyManagedCommandResolution(dataDir, requestId);
  }

  #recoverInterruptedReplay(
    request: z.infer<typeof schema>,
    fingerprint: string,
    replay: Record<string, unknown>,
  ) {
    if (
      replay.reason !== "request-interrupted" ||
      request.runtimeBootId === this.host.runtimeBootId
    )
      return replay;
    try {
      const binding = this.#binding(request.sessionId);
      if (!binding || this.active(binding.sessionId)) return replay;
      const release = acquireAntigravitySessionLease(this.host.dataDir, binding.sessionId);
      try {
        this.#settleInterruptedDeletes(binding, request.requestId);
        return replayManagedCommand(this.host.dataDir, request.requestId, fingerprint) ?? replay;
      } finally {
        release();
      }
    } catch {
      return replay;
    }
  }

  feature(id: string, enabled: boolean) {
    try {
      const binding = this.#binding(id);
      if (!binding) return;
      if (!enabled || !this.state.enabled())
        return { available: false, reason: "control-disabled" };
      if (
        this.host.queueHasWork(id) ||
        this.state.busy(id) ||
        this.active(id) ||
        workerHasUnsettledWork(this.host.dataDir, id)
      )
        return { available: false, reason: "session-busy" };
      if (this.#hasUnconfirmedOperation(binding))
        return { available: false, reason: "control-outcome-unconfirmed" };
      return { available: true };
    } catch {
      return { available: false, reason: "session-unavailable" };
    }
  }

  async delete(value: unknown) {
    const request = schema.parse(value);
    const { sessionId, requestId, deviceId } = request;
    const { dataDir, store, runtimeBootId } = this.host;
    const workspaceId = store.sessions.get(sessionId)?.workspace_id ?? null;
    const result = { sessionId, requestId, runtimeBootId };
    const refused = (reason: string) => {
      const answer = {
        ...result,
        accepted: false,
        completed: false,
        controlOutcome: "not-dispatched",
        reason,
      };
      try {
        finishManagedCommand(dataDir, requestId, answer);
      } catch {
        // The refusal is known before deletion. Receipt lookup still reads the unsettled claim.
        console.warn("Antigravity bound session deletion: refusal receipt settlement failed");
      }
      return answer;
    };
    const fingerprint = controlReceiptFingerprint(stableJson(value));
    const replay = claimManagedCommand(dataDir, requestId, sessionId, fingerprint, deviceId, {
      operation: request.operation,
      workspaceId,
      runtimeBootId,
      expectedRevision: request.expectedRevision,
      executionMode: "antigravity-acp-managed",
    });
    if (replay) return this.#recoverInterruptedReplay(request, fingerprint, replay);
    if (this.active(sessionId)) return refused("session-busy");
    this.#active.add(sessionId);
    let release: (() => void) | undefined;
    try {
      const current = () => {
        if (
          !request.experimentalEnabled ||
          !this.state.enabled() ||
          request.runtimeBootId !== runtimeBootId
        )
          throw new AcpUndispatchedError("stale-or-disabled-control");
        if (
          this.host.queueHasWork(sessionId) ||
          this.state.busy(sessionId) ||
          workerHasUnsettledWork(dataDir, sessionId)
        )
          throw new AcpUndispatchedError("session-busy");
        const binding = this.#binding(sessionId);
        if (!binding || binding.workspaceId !== workspaceId)
          throw new AcpUndispatchedError("session-unavailable");
        if (this.#hasUnconfirmedOperation(binding, requestId))
          throw new AcpUndispatchedError("control-outcome-unconfirmed");
        return binding;
      };
      const binding = current();
      if (request.expectedRevision !== this.state.revision(sessionId))
        return refused("stale-or-disabled-control");
      const record = this.state.runner(sessionId);
      const expectedNative = this.state.trajectory(binding.nativeId, binding).cliDatabaseIdentity;
      if (
        !expectedNative ||
        (record && record.idleCliVersion.cliDatabaseIdentity !== expectedNative)
      )
        return refused("session-unavailable");
      const held = record?.lease?.holdForExit();
      release = held?.release ?? acquireAntigravitySessionLease(dataDir, sessionId);
      if (record) {
        if (!record.lease) return refused("session-unavailable");
        if (binding.storageScope === "shared-slot") {
          await record.runner.closeShared(() => {
            if (current().createdAt !== binding.createdAt)
              throw new AcpUndispatchedError("session-unavailable");
          });
        } else record.runner.close();
        if (
          binding.storageScope !== "shared-slot" &&
          held &&
          !(await waitForAntigravityExit(held.exited))
        ) {
          console.warn("Antigravity bound session deletion: runner exit unconfirmed");
          return refused("session-unavailable");
        }
        this.state.forgetRunner(sessionId, record);
      }
      if (
        current().createdAt !== binding.createdAt ||
        this.state.trajectory(binding.nativeId, binding).cliDatabaseIdentity !== expectedNative
      )
        return refused("session-unavailable");
      const accepted = {
        ...result,
        accepted: true,
        completed: true,
        completionObserved: true,
        controlOutcome: "accepted",
        deleted: true,
      };
      const retire = () => {
        this.#settleInterruptedDeletes(binding);
        return retireManagedBinding(dataDir, binding, Date.now(), { requestId, result: accepted });
      };
      const retired = binding.slotId
        ? this.state.withSlotCustody?.(binding.slotId, binding.nativeId, retire)
        : retire();
      if (retired?.status !== "retired") return refused("session-unavailable");
      this.state.forgetUsageLimit(sessionId);
      try {
        this.host.forgetSession(sessionId);
      } catch {
        // The committed tombstone already prevents further access. Startup can remove the projection.
        console.warn("Antigravity bound session deletion: catalog cleanup pending");
      }
      notifyManagedCommandResolution(dataDir, requestId);
      return accepted;
    } catch (error) {
      return refused(error instanceof AcpUndispatchedError ? error.message : "session-unavailable");
    } finally {
      try {
        release?.();
      } finally {
        this.#active.delete(sessionId);
      }
    }
  }
}
