// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  claudeReconcileBlockReason,
  reconcileColdClaudeSession,
  runClaudeReconcile,
} from "../../../packages/backend/src/agents/claude/claude-reconcile";
import {
  writeClaudeRecord,
  type ClaudeRecord,
} from "../../../packages/backend/src/agents/claude/claude-managed-record";
import { ClaudeHostStateStore } from "../../../packages/backend/src/agents/claude/claude-host-state";
import { readControlReceipt } from "../../../packages/backend/src/control-receipt";
import {
  claimManagedCommand,
  dispatchManagedCommand,
  finishManagedCommand,
  openManagedLedger,
  replayManagedCommand,
} from "../../../packages/backend/src/managed-ledger";
import { canonicalize } from "../../../packages/backend/src/paths";
import { admitControlReceipt } from "../../../packages/backend/src/sessions/control-receipts";
import { startBackend, startHost } from "./session-baseline/harness";

it("claims the reconcile request before releasing either session's fence", async () => {
  const data = mkdtempSync(join(tmpdir(), "claude-reconcile-"));
  try {
    const requestId = randomUUID();
    const first = admitControlReceipt(data, requestId, "first session");
    const second = admitControlReceipt(data, requestId, "second session");
    expect(first.previous).toBeNull();
    expect(second.previous).toBeNull();
    const scope = {
      requestId,
      deviceId: "desktop-local",
      workspaceId: "workspace",
      runtimeBootId: "boot",
    };
    const entered = Promise.withResolvers<void>();
    const settled = Promise.withResolvers<boolean>();
    const firstRecovery = vi.fn(() => {
      entered.resolve();
      return settled.promise;
    });
    const secondRecovery = vi.fn(async () => true);
    const read = vi
      .fn()
      .mockResolvedValueOnce({ status: "outcome-unknown" })
      .mockResolvedValue({ status: "idle" });
    const original = runClaudeReconcile(
      first,
      { ...scope, sessionId: "first" },
      read,
      firstRecovery,
    );
    await entered.promise;
    try {
      await expect(
        runClaudeReconcile(
          second,
          { ...scope, sessionId: "second" },
          async () => ({ status: "outcome-unknown" }),
          secondRecovery,
        ),
      ).rejects.toThrow("request-id-reused-with-different-input");
      expect(secondRecovery).not.toHaveBeenCalled();
    } finally {
      settled.resolve(true);
      await expect(original).resolves.toMatchObject({ sessionId: "first", reconciled: true });
    }
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

function interruptedSteering(dataDir: string, operations: string[]) {
  const inputIds = operations.map(() => randomUUID());
  const original = randomUUID();
  const record: ClaudeRecord = {
    version: 1,
    id: "adopted-session",
    workspaceId: "workspace",
    workspace: dataDir,
    registeredWorkspace: dataDir,
    home: dataDir,
    nativeId: randomUUID(),
    title: "Fixture",
    createdAt: "2026-11-28T00:00:00Z",
    adopted: true,
    terminalHandover: true,
    released: false,
    fresh: false,
    fingerprint: null,
    snapshot: {
      status: "outcome-unknown",
      turnId: original,
      turnOrigin: "host",
      reason: "claude-unrequested-turn: interrupted native input",
      pendingSteeringIds: inputIds,
      steeringRecovery: { version: 1, inputIds },
    },
    completedRequests: [original],
  };
  const owner = "desktop-local";
  const fingerprint = "e".repeat(64);
  const store = (requestId: string, operation: string, complete: boolean) => {
    claimManagedCommand(dataDir, requestId, record.id, fingerprint, owner, {
      workspaceId: record.workspaceId,
      executionMode: "claude-managed",
      operation,
      turnId: original,
    });
    dispatchManagedCommand(dataDir, requestId);
    finishManagedCommand(dataDir, requestId, {
      accepted: true,
      completed: complete,
      completionObserved: complete,
      requestId,
      sessionId: record.id,
    });
  };
  store(original, "send", true);
  operations.forEach((operation, index) => store(inputIds[index]!, operation, false));
  return { record, inputIds, original, owner, fingerprint };
}

it("explicitly retires only interrupted steering receipts and leaves the original result complete", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "claude-steering-reconcile-"));
  try {
    const { record, inputIds, owner, original, fingerprint } = interruptedSteering(dataDir, [
      "steer",
      "queue-steer",
    ]);
    const before = structuredClone(record);
    const lookup = (requestId: string) =>
      readControlReceipt(dataDir, { requestId, deviceId: owner });
    const verifyNoOwner = vi.fn(async () => {});
    const options = { dataDir, current: () => true, transcript: vi.fn(), verifyNoOwner };
    expect(claudeReconcileBlockReason(record)).toBeNull();
    expect(await reconcileColdClaudeSession(record, options)).toBe(false);
    expect(verifyNoOwner).not.toHaveBeenCalled();
    expect(record).toEqual(before);

    const explicit = { ...options, reconcileId: randomUUID() };
    const occupied = async () => {
      throw new Error("claude-owner-busy");
    };
    await expect(
      reconcileColdClaudeSession(record, { ...explicit, verifyNoOwner: occupied }),
    ).rejects.toThrow("claude-owner-busy");
    expect(lookup(inputIds[0]!)).toMatchObject({ status: "accepted", completionObserved: false });
    expect(await reconcileColdClaudeSession(record, explicit)).toBe(true);
    expect(options.transcript).not.toHaveBeenCalled();
    expect(record.snapshot).toMatchObject({ status: "idle", lastOutcome: null, sendEnabled: true });
    expect(record.snapshot).not.toHaveProperty("steeringRecovery");
    expect(record.snapshot).not.toHaveProperty("pendingSteeringIds");
    expect(record.completedRequests).toEqual([original]);
    expect(lookup(original)).toMatchObject({ status: "accepted", completionObserved: true });
    for (const id of inputIds) {
      const receipt = {
        recovery: "orphaned-claude-command",
        controlOutcome: "unknown",
        completed: false,
      };
      expect(lookup(id)).toMatchObject({
        status: "unknown",
        completionObserved: false,
        ack: receipt,
      });
      expect(replayManagedCommand(dataDir, id, fingerprint)).toMatchObject(receipt);
    }
    // A crash after the ledger commit but before the snapshot write can finish the same recovery.
    expect(await reconcileColdClaudeSession(before, explicit)).toBe(true);
    expect(before).toEqual(record);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

it("keeps a protocol stop or a mis-scoped receipt from retiring any of the batch", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "claude-steering-unproved-"));
  try {
    const { record, inputIds, owner } = interruptedSteering(dataDir, ["steer", "settings"]);
    const verifyNoOwner = vi.fn(async () => {});
    const options = {
      dataDir,
      reconcileId: randomUUID(),
      current: () => true,
      transcript: vi.fn(),
      verifyNoOwner,
    };
    const unconfirmed = structuredClone(record);
    delete unconfirmed.snapshot.steeringRecovery;
    expect(claudeReconcileBlockReason(unconfirmed)).toBe("claude-unrequested-turn");
    expect(await reconcileColdClaudeSession(unconfirmed, options)).toBe(false);
    expect(verifyNoOwner).not.toHaveBeenCalled();
    expect(await reconcileColdClaudeSession(record, options)).toBe(false);
    expect(record.snapshot.status).toBe("outcome-unknown");
    for (const requestId of inputIds)
      expect(readControlReceipt(dataDir, { requestId, deviceId: owner })).toMatchObject({
        status: "accepted",
      });
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

it("Windows reconciles proven steering without settling unrelated ledger entries", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "claude-scoped-reconcile-"));
  try {
    const { record, inputIds, original, owner, fingerprint } = interruptedSteering(dataDir, [
      "steer",
      "queue-steer",
    ]);
    const pending = addUnrelatedReceipts(dataDir, record, owner, fingerprint);
    const database = openManagedLedger(dataDir)!;
    try {
      database
        .prepare("UPDATE managed_commands SET phase='dispatched',result=NULL WHERE request_id=?")
        .run(inputIds[1]!);
    } finally {
      database.close();
    }
    const before = structuredClone(record);
    const options = {
      dataDir,
      reconcileId: randomUUID(),
      steeringOnly: true,
      current: () => true,
      transcript: vi.fn(),
      verifyNoOwner: vi.fn(async () => {}),
    };
    expect(await reconcileColdClaudeSession(record, options)).toBe(true);
    expect(options.transcript).not.toHaveBeenCalled();
    expect(await reconcileColdClaudeSession(before, options)).toBe(true);
    expect(before).toEqual(record);
    const lookup = (requestId: string) =>
      readControlReceipt(dataDir, { requestId, deviceId: owner });
    expect(lookup(original)).toMatchObject({ status: "accepted", completionObserved: true });
    for (const requestId of inputIds) {
      expect(lookup(requestId)).toMatchObject({
        status: "unknown",
        ack: { recovery: "orphaned-claude-command" },
      });
    }
    for (const requestId of pending) expect(lookup(requestId)).toMatchObject({ ack: null });
    expect(ledgerPhases(dataDir, pending)).toEqual(["prepared", "dispatched"]);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

function addUnrelatedReceipts(
  dataDir: string,
  record: ClaudeRecord,
  owner: string,
  fingerprint: string,
) {
  const prepared = randomUUID();
  const dispatched = randomUUID();
  const scope = { workspaceId: record.workspaceId, executionMode: "claude-managed" };
  claimManagedCommand(dataDir, prepared, record.id, fingerprint, owner, {
    ...scope,
    operation: "send",
  });
  claimManagedCommand(dataDir, dispatched, record.id, fingerprint, owner, {
    ...scope,
    operation: "settings",
  });
  dispatchManagedCommand(dataDir, dispatched);
  return [prepared, dispatched];
}

function ledgerPhases(dataDir: string, requestIds: string[]) {
  const database = openManagedLedger(dataDir)!;
  try {
    const phase = database.prepare("SELECT phase FROM managed_commands WHERE request_id=?");
    return requestIds.map((requestId) => phase.get(requestId)?.phase);
  } finally {
    database.close();
  }
}

it("Windows reconciles proven steering only if all receipts still match after the owner check", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "claude-reconcile-evidence-change-"));
  try {
    const { record, inputIds, owner } = interruptedSteering(dataDir, ["steer", "queue-steer"]);
    const before = structuredClone(record);
    const verifyNoOwner = vi.fn(async () => {
      const database = openManagedLedger(dataDir)!;
      try {
        database
          .prepare(
            "UPDATE managed_commands SET evidence=json_set(evidence,'$.workspaceId','elsewhere') WHERE request_id=?",
          )
          .run(inputIds[1]!);
      } finally {
        database.close();
      }
    });
    expect(
      await reconcileColdClaudeSession(record, {
        dataDir,
        reconcileId: randomUUID(),
        steeringOnly: true,
        current: () => true,
        transcript: vi.fn(),
        verifyNoOwner,
      }),
    ).toBe(false);
    expect(verifyNoOwner).toHaveBeenCalledOnce();
    expect(record).toEqual(before);
    for (const requestId of inputIds)
      expect(readControlReceipt(dataDir, { requestId, deviceId: owner })).toMatchObject({
        status: "accepted",
        completionObserved: false,
      });
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== "win32")(
  "Windows reconciles proven steering through desktop and paired Web without enabling sends",
  async () => {
    const root = canonicalize(mkdtempSync(join(tmpdir(), "ak-windows-steer-recovery-")));
    const dataDir = join(root, "data");
    const workspace = join(root, "workspace");
    const home = join(root, "home");
    const config = join(home, ".claude");
    let backend: Awaited<ReturnType<typeof startBackend>> | undefined;
    let host: Awaited<ReturnType<typeof startHost>> | undefined;
    try {
      mkdirSync(workspace);
      mkdirSync(config, { recursive: true });
      backend = await startBackend({
        data: dataDir,
        workspace,
        environment: { HOME: home, CLAUDE_CONFIG_DIR: config, PATH: join(root, "bin") },
      });
      const { record, inputIds, original, owner } = interruptedSteering(dataDir, ["steer"]);
      record.workspace = record.registeredWorkspace = workspace;
      record.home = canonicalize(config);
      const stateDir = join(dataDir, "claude-managed");
      mkdirSync(stateDir, { recursive: true });
      const file = join(stateDir, `${record.id}.json`);
      const withoutProof = structuredClone(record);
      delete withoutProof.snapshot.steeringRecovery;
      const onReplaced = vi.fn(() => {
        expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(withoutProof);
      });
      writeClaudeRecord(file, withoutProof, onReplaced);
      expect(onReplaced).toHaveBeenCalledOnce();
      expect(
        await backend.rpc("session.request", {
          host: { request: { operation: "catalog-scope", sessionId: record.id } },
        }),
      ).toMatchObject({
        handled: true,
        session: { id: record.id, agent: "claude-code", workspace_id: record.workspaceId },
      });
      host = await startHost({ root, workspace, rpc: backend.rpc, verifiedClaudeManaged: false });
      const capabilities = `/managed/capabilities?agent=claude-code&sessionId=${record.id}`;
      expect(await host.desktop(capabilities)).toMatchObject({
        status: 200,
        body: { features: { reconcile: { available: false } } },
      });
      writeFileSync(file, JSON.stringify(record));
      const available = {
        status: 200,
        body: {
          status: "outcome-unknown",
          features: { reconcile: { available: true }, send: { available: false } },
        },
      };
      expect(await host.desktop(capabilities)).toMatchObject(available);
      expect(await host.http(capabilities)).toMatchObject(available);

      const request = {
        agent: "claude-code",
        sessionId: record.id,
        bootId: host.bootId,
        requestId: randomUUID(),
      };
      const unrelatedFence = {
        sessionId: record.id,
        requestId: randomUUID(),
        operation: "stop",
        deviceId: owner,
      };
      host.outcomeFences.record(unrelatedFence);
      const result = await host.http("/managed/reconcile", request);
      expect(result).toMatchObject({ status: 200, body: { reconciled: true } });
      expect(await host.http("/managed/reconcile", request)).toEqual(result);
      expect(host.outcomeFences.get(unrelatedFence.requestId)).toMatchObject(unrelatedFence);
      expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
        completedRequests: [original],
        snapshot: { status: "idle" },
      });
      expect(readControlReceipt(dataDir, { requestId: original, deviceId: owner })).toMatchObject({
        status: "accepted",
        completionObserved: true,
      });
      expect(
        readControlReceipt(dataDir, { requestId: inputIds[0]!, deviceId: owner }),
      ).toMatchObject({
        status: "unknown",
        completionObserved: false,
        ack: { recovery: "orphaned-claude-command" },
      });
      expect(await host.desktop(capabilities)).toMatchObject({
        status: 200,
        body: {
          status: "idle",
          features: { reconcile: { available: false }, send: { available: false } },
        },
      });

      // On Windows the same positive steering proof does not admit any other pending receipt.
      const mixed = interruptedSteering(dataDir, ["queue-steer"]);
      mixed.record.workspace = mixed.record.registeredWorkspace = workspace;
      mixed.record.home = canonicalize(config);
      const pending = addUnrelatedReceipts(dataDir, mixed.record, mixed.owner, mixed.fingerprint);
      writeFileSync(file, JSON.stringify(mixed.record));
      const schedule = new ClaudeHostStateStore(dataDir, "prior-boot");
      schedule.update(record.id, (state) => {
        state.paused = true;
        state.reason = "scheduled-outcome-unknown";
        state.work.push({
          id: "queued-work",
          requestId: randomUUID(),
          deviceId: owner,
          originDeviceId: owner,
          kind: "queue",
          status: "unknown",
          input: "Keep this queued work",
          requiresAttachments: false,
          createdAt: mixed.record.createdAt,
          report: null,
          usage: null,
        });
      });
      const queueBefore = schedule.peek(record.id);
      expect(await host.desktop(capabilities)).toMatchObject(available);
      const mixedRequest = { ...request, requestId: randomUUID() };
      const mixedResult = await host.http("/managed/reconcile", mixedRequest);
      expect(mixedResult).toMatchObject({ status: 200, body: { reconciled: false } });
      expect(await host.http("/managed/reconcile", mixedRequest)).toEqual(mixedResult);
      expect(ledgerPhases(dataDir, pending)).toEqual(["prepared", "dispatched"]);
      expect(
        readControlReceipt(dataDir, { requestId: mixed.inputIds[0]!, deviceId: mixed.owner }),
      ).toMatchObject({ status: "unknown", ack: { recovery: "orphaned-claude-command" } });
      expect(schedule.peek(record.id)).toEqual(queueBefore);

      const startupId = "startup-recovery-fixture";
      const startupRequestId = randomUUID();
      const startup = {
        ...record,
        id: startupId,
        nativeId: randomUUID(),
        completedRequests: [],
        snapshot: { status: "outcome-unknown", turnId: startupRequestId, revision: 3 },
      };
      claimManagedCommand(dataDir, startupRequestId, startupId, mixed.fingerprint, owner, {
        operation: "send",
        executionMode: "claude-managed",
        workspaceId: startup.workspaceId,
        startupCleanup: {
          version: 2,
          cleanupKind: "not-started",
          cleanupConfirmed: true,
          userDispatched: false,
          nativeId: startup.nativeId,
          recordCreatedAt: startup.createdAt,
          workspace: startup.workspace,
          home: startup.home,
          failedRevision: 3,
          checkpoint: { revision: 2, turnId: "" },
          code: "process-start-failed",
        },
      });
      const startupFile = join(stateDir, `${startupId}.json`);
      writeFileSync(startupFile, JSON.stringify(startup));
      expect(
        await host.desktop(`/managed/capabilities?agent=claude-code&sessionId=${startupId}`),
      ).toMatchObject({
        status: 200,
        body: { status: "outcome-unknown", features: { reconcile: { available: false } } },
      });
      expect(JSON.parse(readFileSync(startupFile, "utf8"))).toEqual(startup);
      expect(ledgerPhases(dataDir, [startupRequestId])).toEqual(["prepared"]);
    } finally {
      await host?.dispose();
      await backend?.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
