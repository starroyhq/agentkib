// @vitest-environment node
import { randomUUID } from "node:crypto";
import { ClaudeAutomaticReconciliation } from "../../../packages/backend/src/agents/claude/claude-automatic-reconciliation";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RUNTIME_METHODS } from "@agentkib/runtime-protocol";
import { expect, it, vi } from "vitest";
import {
  claudeHasPendingOwnership,
  claudeOwnershipPending,
} from "../../../packages/backend/src/agents/claude/claude-receipt-scope";
import {
  claudeHasColdRecovery,
  claudeReconcileBlockReason,
  completedClaudeRunnerTurn,
  reconcileColdClaudeSession,
  retireClaudeManagedReceiptsForHandback,
  runClaudeReconcile,
} from "../../../packages/backend/src/agents/claude/claude-reconcile";
import { ClaudeRunnerState } from "../../../packages/backend/src/agents/claude/claude-managed-runner";
import {
  writeClaudeRecord,
  type ClaudeRecord,
} from "../../../packages/backend/src/agents/claude/claude-managed-record";
import { ClaudeHostStateStore } from "../../../packages/backend/src/agents/claude/claude-host-state";
import { claudePendingReceiptSessions } from "../../../packages/backend/src/agents/claude/claude-pending-receipt-sessions";
import { readControlReceipt } from "../../../packages/backend/src/control-receipt";
import {
  claimManagedCommand,
  dispatchManagedCommand,
  finishManagedCommand,
  openManagedLedger,
  readPendingManagedCommands,
  replayManagedCommand,
} from "../../../packages/backend/src/managed-ledger";
import { canonicalize } from "../../../packages/backend/src/paths";
import { admitControlReceipt } from "../../../packages/backend/src/sessions/control-receipts";
import { startBackend, startHost } from "./session-baseline/harness";

it("credits an existing terminal result only to its own request", () => {
  const state = new ClaudeRunnerState(randomUUID());
  const old = randomUUID();
  state.turnId = randomUUID();
  state.terminalResult = {
    turnId: old,
    success: true,
    subtype: "success",
    terminalReason: null,
    usage: null,
    modelUsage: null,
    costUsd: null,
  };
  expect(completedClaudeRunnerTurn(state.snapshot())).toBe(false);
  state.turnId = old;
  state.status = "outcome-unknown";
  expect(completedClaudeRunnerTurn(state.snapshot())).toBe(true);
});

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
    const hasPending = () => false;
    const firstStarted = vi.fn();
    const firstSettled = vi.fn();
    const secondStarted = vi.fn();
    const secondSettled = vi.fn();
    const read = vi
      .fn()
      .mockResolvedValueOnce({ status: "outcome-unknown" })
      .mockResolvedValue({ status: "idle" });
    const original = runClaudeReconcile(
      first,
      { ...scope, sessionId: "first" },
      read,
      firstRecovery,
      hasPending,
      firstStarted,
      firstSettled,
    );
    try {
      await Promise.race([
        entered.promise,
        original.then(() => {
          throw new Error("reconcile ended before reaching the recovery fence");
        }),
      ]);
      expect(firstStarted).toHaveBeenCalledExactlyOnceWith({ status: "outcome-unknown" });
      expect(firstSettled).not.toHaveBeenCalled();
      await expect(
        runClaudeReconcile(
          second,
          { ...scope, sessionId: "second" },
          async () => ({ status: "outcome-unknown" }),
          secondRecovery,
          hasPending,
          secondStarted,
          secondSettled,
        ),
      ).rejects.toThrow("request-id-reused-with-different-input");
      expect(secondRecovery).not.toHaveBeenCalled();
      expect(secondStarted).not.toHaveBeenCalled();
      expect(secondSettled).not.toHaveBeenCalled();
    } finally {
      settled.resolve(true);
      await expect(original).resolves.toMatchObject({ sessionId: "first", reconciled: true });
    }
    expect(firstSettled).toHaveBeenCalledExactlyOnceWith({ status: "idle" }, null, true);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

it.each([
  { name: "the native five-hour error", nativeError: true, sameTurn: true, writerGone: true },
  { name: "ordinary assistant text", nativeError: false, sameTurn: true, writerGone: true },
  { name: "an error from another turn", nativeError: true, sameTurn: false, writerGone: true },
  { name: "a live writer", nativeError: true, sameTurn: true, writerGone: false },
])(
  "distinguishes confirmed failure, input delivery and writer exit ($name)",
  async ({ nativeError, sameTurn, writerGone }) => {
    const dataDir = mkdtempSync(join(tmpdir(), "claude-foreground-quota-"));
    try {
      const { record, add, lookup, file, options } = createOrphanFixture(dataDir);
      record.adopted = false;
      record.terminalHandover = false;
      const turnId = add("send", { runtimeBootId: "previous-boot" }, true);
      const reason =
        "claude-protocol-violation: Claude result with unresolved foreground tasks (Claude Code 2.1.332, newer than the 2.1.299 AgentKib verified)";
      record.snapshot = {
        ...record.snapshot,
        status: "outcome-unknown",
        turnId,
        turnOrigin: "host",
        reason,
      };
      const prompt = sameTurn ? turnId : randomUUID();
      const text = "You've hit your 5-hour limit · resets 5pm (Asia/Taipei)";
      const rows =
        [
          {
            type: "user",
            uuid: prompt,
            message: { role: "user", content: "Synthetic worker task" },
          },
          {
            type: "assistant",
            uuid: randomUUID(),
            parentUuid: prompt,
            isApiErrorMessage: nativeError,
            message: { role: "assistant", model: "<synthetic>", content: [{ type: "text", text }] },
          },
        ]
          .map((row) =>
            JSON.stringify({
              ...row,
              timestamp: "2026-11-29T08:19:45.000Z",
              sessionId: record.nativeId,
              entrypoint: "sdk-cli",
            }),
          )
          .join("\n") + "\n";
      writeFileSync(file, rows);
      const onFailedTurn = vi.fn();
      expect(claudeHasColdRecovery(dataDir, record, options.runtimeBootId)).toBe(true);
      if (!writerGone) {
        await expect(
          reconcileColdClaudeSession(record, {
            ...options,
            onFailedTurn,
            verifyNoOwner: async () => {
              throw new Error("claude-owner-busy");
            },
          }),
        ).rejects.toThrow("claude-owner-busy");
      } else {
        await expect(
          reconcileColdClaudeSession(record, { ...options, onFailedTurn }),
        ).resolves.toBe(true);
      }
      if (!writerGone) {
        expect(record.snapshot).toMatchObject({ status: "outcome-unknown", reason });
        expect(onFailedTurn).not.toHaveBeenCalled();
        expect(lookup(turnId)).toMatchObject({ status: "unknown", ack: null });
      } else if (nativeError && sameTurn) {
        expect(record.snapshot).toMatchObject({ status: "idle", turnId, lastOutcome: "failed" });
        expect(onFailedTurn).toHaveBeenCalledExactlyOnceWith(turnId, {
          kind: "five-hour",
          resetsAt: Date.parse("2026-11-29T09:00:00.000Z"),
          scope: null,
          message: text,
        });
        expect(lookup(turnId)).toMatchObject({ status: "accepted", completionObserved: true });
      } else {
        expect(record.snapshot).toMatchObject({ status: "idle", lastOutcome: "cancelled" });
        expect(onFailedTurn).not.toHaveBeenCalled();
        expect(record.completedRequests).not.toContain(turnId);
        expect(lookup(turnId)).toMatchObject(
          sameTurn
            ? {
                status: "accepted",
                completionObserved: false,
                ack: { accepted: true, completed: false, reconciled: true },
              }
            : {
                status: "unknown",
                completionObserved: false,
                ack: { recovery: "orphaned-claude-command" },
              },
        );
      }
      expect(readFileSync(file, "utf8")).toBe(rows);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  },
);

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
    expect(options.transcript).toHaveBeenCalled();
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
      runtimeBootId: "current-boot",
      steeringOnly: true,
      current: () => true,
      transcript: vi.fn(),
      verifyNoOwner: vi.fn(async () => {}),
    };
    expect(await reconcileColdClaudeSession(record, options)).toBe(true);
    expect(options.transcript).toHaveBeenCalled();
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
  const scope = {
    workspaceId: record.workspaceId,
    executionMode: "claude-managed",
    runtimeBootId: "previous-boot",
  };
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

function createOrphanFixture(dataDir: string) {
  const { record, original, owner, fingerprint } = interruptedSteering(dataDir, []);
  delete record.snapshot.pendingSteeringIds;
  delete record.snapshot.steeringRecovery;
  record.completedRequests = [];
  const file = join(dataDir, "transcript.jsonl");
  const response = randomUUID();
  const rows = [
    {
      type: "user",
      uuid: original,
      entrypoint: "sdk-cli",
      message: { role: "user", content: "Fixture input" },
    },
    {
      type: "assistant",
      uuid: response,
      parentUuid: original,
      entrypoint: "sdk-cli",
      message: {
        role: "assistant",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "Finished" }],
      },
    },
    { type: "system", subtype: "stop_hook_summary", parentUuid: response },
    { type: "api-request-blob" },
    { type: "custom-title", customTitle: "Fixture" },
    { type: "permission-mode", permissionMode: "auto" },
    { type: "session-owner" },
  ];
  const bytes = rows
    .map((row) => JSON.stringify({ sessionId: record.nativeId, ...row }) + "\n")
    .join("");
  writeFileSync(file, bytes);
  const add = (operation: string, scope: Record<string, unknown>, dispatched: boolean) => {
    const id = randomUUID();
    claimManagedCommand(dataDir, id, record.id, fingerprint, owner, {
      workspaceId: record.workspaceId,
      executionMode: "claude-managed",
      operation,
      runtimeBootId: "previous-boot",
      ...scope,
    });
    if (dispatched) dispatchManagedCommand(dataDir, id);
    return id;
  };
  const lookup = (requestId: string) => readControlReceipt(dataDir, { requestId, deviceId: owner });
  return {
    record,
    original,
    add,
    lookup,
    bytes,
    file,
    options: {
      dataDir,
      runtimeBootId: "current-boot",
      current: () => true,
      transcript: () => file,
      verifyNoOwner: vi.fn(async () => {}),
    },
  };
}

it("automatically retires old settings after verified owner exit without changing the transcript", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "claude-orphan-settings-"));
  try {
    const { record, original, add, lookup, bytes, file, options } = createOrphanFixture(dataDir);
    const settings = add("settings", {}, true);
    const prepared = add("settings", {}, false);
    const locked = structuredClone(record);
    await expect(
      reconcileColdClaudeSession(record, {
        ...options,
        verifyNoOwner: async () => {
          throw new Error("claude-owner-busy");
        },
      }),
    ).rejects.toThrow("claude-owner-busy");
    expect(record).toEqual(locked);
    expect(
      readPendingManagedCommands(dataDir, record.id).map(({ requestId }) => requestId),
    ).toEqual([settings, prepared]);

    await expect(reconcileColdClaudeSession(record, options)).resolves.toBe(true);
    expect(options.verifyNoOwner).toHaveBeenCalledTimes(1);
    expect(record.snapshot).toMatchObject({
      status: "idle",
      turnId: original,
      sendEnabled: true,
      lastOutcome: "succeeded",
    });
    expect(record.completedRequests).toEqual([original]);
    expect(lookup(settings)).toMatchObject({
      status: "unknown",
      ack: { recovery: "orphaned-claude-command", completed: false },
    });
    expect(lookup(prepared)).toMatchObject({
      status: "not-dispatched",
      ack: { recovery: "orphaned-claude-command", completed: false },
    });
    expect(readPendingManagedCommands(dataDir, record.id)).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe(bytes);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

it("retires an orphaned settings receipt without treating a pending lease as settled", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "claude-lease-sibling-"));
  try {
    const { record, owner, fingerprint } = interruptedSteering(dataDir, []);
    record.snapshot = { status: "idle", turnId: null };
    const lease = randomUUID(),
      settings = randomUUID();
    for (const [requestId, operation] of [
      [lease, "release"],
      [settings, "settings"],
    ]) {
      claimManagedCommand(dataDir, requestId!, record.id, fingerprint, owner, {
        operation,
        executionMode: "claude-managed",
        workspaceId: record.workspaceId,
        runtimeBootId: "previous-boot",
      });
      dispatchManagedCommand(dataDir, requestId!);
    }
    const verifyNoOwner = vi.fn(async () => {});
    await reconcileColdClaudeSession(record, {
      dataDir,
      runtimeBootId: "current-boot",
      holdUnproven: true,
      current: () => true,
      transcript: () => join(dataDir, "unused.jsonl"),
      verifyNoOwner,
    });
    expect(verifyNoOwner).toHaveBeenCalledOnce();
    expect(
      readPendingManagedCommands(dataDir, record.id).map(({ requestId }) => requestId),
    ).toEqual([lease]);
    expect(readControlReceipt(dataDir, { requestId: settings, deviceId: owner })).toMatchObject({
      status: "unknown",
      ack: { recovery: "orphaned-claude-command" },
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
      const project = join(config, "projects", workspace.replace(/[^a-zA-Z0-9]/g, "-"));
      mkdirSync(project, { recursive: true });
      const transcript = join(project, `${record.nativeId}.jsonl`);
      const originalHistory =
        [
          {
            type: "user",
            uuid: original,
            message: { role: "user", content: "Completed input" },
          },
          {
            type: "assistant",
            uuid: randomUUID(),
            parentUuid: original,
            message: { role: "assistant", stop_reason: "end_turn", content: "Completed reply" },
          },
        ]
          .map((row) =>
            JSON.stringify({ sessionId: record.nativeId, entrypoint: "sdk-cli", ...row }),
          )
          .join("\n") + "\n";
      writeFileSync(transcript, originalHistory);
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
      const steeringReceipt = () =>
        readControlReceipt(dataDir, { requestId: inputIds[0]!, deviceId: owner });
      const pendingSteer = steeringReceipt();
      expect(pendingSteer).toMatchObject({ status: "accepted", completionObserved: false });
      const available = {
        status: 200,
        body: {
          status: "idle",
          features: { reconcile: { available: true }, send: { available: false } },
        },
      };
      expect(await host.desktop(capabilities)).toMatchObject(available);
      expect(await host.http(capabilities)).toMatchObject(available);
      const livePath = `/live?sessionId=${record.id}`;
      const live = await host.desktop(livePath);
      expect(live).toMatchObject({
        status: 200,
        body: {
          status: "idle",
          runtimeBootId: expect.any(String),
          revision: expect.any(Number),
        },
      });
      expect(await host.http(livePath)).toMatchObject({
        status: 200,
        body: { status: "idle" },
      });

      const request = {
        agent: "claude-code",
        sessionId: record.id,
        bootId: host.bootId,
        requestId: randomUUID(),
      };
      const end = {
        requestId: randomUUID(),
        endOwnedProcess: true,
        expectedRevision: live.body.revision,
      };
      expect(await host.http("/managed/reconcile", { ...request, ...end })).toMatchObject({
        status: 409,
        body: { error: "unsupported_host", controlOutcome: "not-dispatched" },
      });
      await expect(
        backend.rpc(RUNTIME_METHODS.claudeManaged, {
          operation: "reconcile",
          sessionId: record.id,
          deviceId: owner,
          runtimeBootId: live.body.runtimeBootId,
          ...end,
        }),
      ).rejects.toThrow("platform-unsupported");
      expect(ledgerPhases(dataDir, [end.requestId])).toEqual([undefined]);
      expect(steeringReceipt()).toEqual(pendingSteer);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(record);
      expect(readFileSync(transcript, "utf8")).toBe(originalHistory);

      const unrelatedFence = {
        sessionId: record.id,
        requestId: randomUUID(),
        operation: "stop",
        deviceId: owner,
      };
      host.receiptObservation.observe(unrelatedFence, async () => false);
      const result = await host.http("/managed/reconcile", request);
      expect(result).toMatchObject({ status: 200, body: { reconciled: true } });
      expect(await host.http("/managed/reconcile", request)).toEqual(result);
      expect(readFileSync(transcript, "utf8")).toBe(originalHistory);
      expect(host.receiptObservation.get(unrelatedFence.requestId)).toMatchObject(unrelatedFence);
      expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
        completedRequests: [original],
        snapshot: { status: "idle" },
      });
      expect(readControlReceipt(dataDir, { requestId: original, deviceId: owner })).toMatchObject({
        status: "accepted",
        completionObserved: true,
      });
      expect(steeringReceipt()).toMatchObject({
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
      expect(await host.http(livePath)).toMatchObject({
        status: 200,
        body: { status: "idle" },
      });
      expect(schedule.peek(record.id)).toEqual(queueBefore);
      expect(ledgerPhases(dataDir, pending)).toEqual(["prepared", "dispatched"]);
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

it("checks one unresolved session at a time and allows retirement on the third check", async () => {
  const pending = new ClaudeAutomaticReconciliation();
  const check = vi.fn(async (id: string, finalize: boolean) => id === "settled" || finalize);
  pending.remember("old", 0);
  pending.remember("settled", 0);
  await pending.retry(check, 4_999);
  expect(check).not.toHaveBeenCalled();
  await pending.retry(check, 5_000);
  await pending.retry(check, 5_000);
  await pending.retry(check, 14_999);
  expect(check.mock.calls).toEqual([
    ["old", false],
    ["settled", false],
  ]);
  await pending.retry(check, 15_000);
  await pending.retry(check, 60_000);
  await pending.retry(check, 120_000);
  expect(check.mock.calls).toEqual([
    ["old", false],
    ["settled", false],
    ["old", false],
    ["old", true],
  ]);
});

it.each(["ledger", "startup writers"])(
  "keeps the first 64 %s candidates and discovers the overflow when slots free up",
  async (source) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const pending = new ClaudeAutomaticReconciliation();
    const durable = new Set(Array.from({ length: 80 }, (_, index) => `session-${index}`));
    const check = vi.fn(async (id: string) => durable.delete(id));
    try {
      if (source === "startup writers") {
        pending.start(check);
        pending.discoverStartupWriters([...durable]);
      } else {
        pending.start(check, () => durable);
      }
      await vi.advanceTimersByTimeAsync(5_000);
      expect(check).toHaveBeenCalledExactlyOnceWith("session-0", false);
      expect(pending.has("session-1")).toBe(true);
      expect(pending.has("session-63")).toBe(true);
      expect(pending.has("session-64")).toBe(false);
      expect(pending.has("session-79")).toBe(false);
      await vi.advanceTimersByTimeAsync(109_000);
      expect(check.mock.calls.map(([id]) => id)).toEqual(
        Array.from({ length: 80 }, (_, index) => `session-${index}`),
      );
      expect(durable.size).toBe(0);
    } finally {
      await pending.stop();
      vi.useRealTimers();
    }
  },
);

it("reaches a settled lease behind an overflow cursor without evicting any of the 64 held leases", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const pending = new ClaudeAutomaticReconciliation();
  const held = Array.from({ length: 64 }, (_, index) => `held-${index}`);
  const durable = new Set([...held, "overflow-held", "overflow-settled"]);
  const check = vi.fn(async (id: string, _finalize: boolean) =>
    id === "overflow-settled" ? durable.delete(id) : false,
  );
  const overflowCalls = () => check.mock.calls.filter(([id]) => id.startsWith("overflow-"));
  try {
    pending.start(check, () => durable);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(overflowCalls()).toEqual([
      ["overflow-held", false],
      ["overflow-held", false],
    ]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(overflowCalls()).toEqual([
      ["overflow-held", false],
      ["overflow-held", false],
      ["overflow-held", true],
      ["overflow-settled", false],
    ]);
    expect(durable).toEqual(new Set([...held, "overflow-held"]));
    expect(held.every((id) => pending.has(id))).toBe(true);
    expect(pending.has("overflow-held")).toBe(false);
    expect(pending.has("overflow-settled")).toBe(false);
  } finally {
    await pending.stop();
    vi.useRealTimers();
  }
});

it("reconciles overflow receipts on both sides of a broken discovery candidate", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "claude-receipt-overflow-"));
  const pending = new ClaudeAutomaticReconciliation();
  const held = Array.from({ length: 64 }, (_, index) => `held-${index}`);
  const broken = "overflow-broken";
  const receipts = new Map(["overflow-a", broken, "overflow-z"].map((id) => [id, randomUUID()]));
  const track = vi.fn((id: string) => {
    if (id === broken) throw new Error("control-outcome-unconfirmed");
    return !pending.has(id);
  });
  const check = vi.fn(async (id: string, _finalize: boolean) => {
    const requestId = receipts.get(id);
    if (!requestId) return false;
    finishManagedCommand(dataDir, requestId, { controlOutcome: "accepted" });
    return true;
  });
  vi.useFakeTimers();
  vi.setSystemTime(0);
  try {
    for (const [id, requestId] of receipts) {
      claimManagedCommand(dataDir, requestId, id, "e".repeat(64), "desktop-local", {
        operation: "send",
        executionMode: "claude-managed",
      });
      dispatchManagedCommand(dataDir, requestId);
    }
    for (const id of held) pending.remember(id);
    pending.start(check, () => claudePendingReceiptSessions(dataDir, track, "current-boot"));
    await vi.advanceTimersByTimeAsync(65_000);

    expect(track).toHaveBeenCalledWith(broken);
    expect(check.mock.calls.filter(([id]) => id.startsWith("overflow-"))).toEqual([
      ["overflow-a", false],
      ["overflow-z", false],
    ]);
    expect(ledgerPhases(dataDir, [...receipts.values()])).toEqual([
      "resolved",
      "dispatched",
      "resolved",
    ]);
    expect(held.every((id) => pending.has(id))).toBe(true);
  } finally {
    await pending.stop();
    vi.useRealTimers();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

it("backs off dense detail reads across all overflow sessions without delaying discovery", async () => {
  const pending = new ClaudeAutomaticReconciliation();
  const held = Array.from({ length: 64 }, (_, index) => `held-${index}`);
  const detail = vi.fn();
  const background = vi.fn(async (id: string) => id === "durable-overflow");
  const readDetail = (id: string) => {
    if (!pending.canProbeOnRead(id)) return;
    pending.begin(id);
    detail(id);
  };
  vi.useFakeTimers();
  vi.setSystemTime(0);
  try {
    for (const id of held) pending.remember(id);
    pending.start(background, () => ["durable-overflow"]);
    await vi.advanceTimersByTimeAsync(0);

    readDetail("overflow-a");
    for (let index = 0; index < 100; index++) {
      readDetail("overflow-a");
      readDetail(`overflow-${index}`);
    }
    await vi.advanceTimersByTimeAsync(4_999);
    readDetail("overflow-b");
    expect(detail.mock.calls).toEqual([["overflow-a"]]);
    await vi.advanceTimersByTimeAsync(1);
    readDetail("overflow-b");
    expect(detail.mock.calls).toEqual([["overflow-a"], ["overflow-b"]]);

    await vi.advanceTimersByTimeAsync(24_999);
    readDetail("overflow-a");
    expect(pending.canProbeOnRead("durable-overflow")).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    expect(background).toHaveBeenCalledWith("durable-overflow", false);
    expect(held.every((id) => pending.has(id))).toBe(true);
  } finally {
    await pending.stop();
    vi.useRealTimers();
  }
});

it("discovers unopened durable receipts, then keeps only the discovery timer", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const pending = new ClaudeAutomaticReconciliation();
  const durable = new Set(["unopened"]);
  const discover = vi.fn(() => durable);
  const check = vi.fn(async (id: string) => durable.delete(id));
  try {
    pending.start(check, discover);
    await vi.advanceTimersByTimeAsync(0);
    expect(discover).toHaveBeenCalledOnce();
    expect(pending.has("unopened")).toBe(true);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(check).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(check).toHaveBeenCalledExactlyOnceWith("unopened", false);
    expect(pending.has("unopened")).toBe(false);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(25_000);
    expect(discover).toHaveBeenCalledTimes(2);
    expect(check).toHaveBeenCalledOnce();
    await pending.stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(discover).toHaveBeenCalledTimes(2);
  } finally {
    await pending.stop();
    vi.useRealTimers();
  }
});

it("does not overlap proofs or start two at once even with several due receipts", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const pending = new ClaudeAutomaticReconciliation();
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const check = vi.fn(async (id: string) => {
    if (id === "first") await barrier;
    return true;
  });
  try {
    pending.start(check);
    expect(vi.getTimerCount()).toBe(0);
    pending.remember("first");
    pending.remember("second");
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(check).toHaveBeenCalledExactlyOnceWith("first", false);
    await vi.advanceTimersByTimeAsync(900);
    expect(check).toHaveBeenCalledOnce();
    release();
    await vi.advanceTimersByTimeAsync(99);
    expect(check).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(check.mock.calls).toEqual([
      ["first", false],
      ["second", false],
    ]);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    release();
    await pending.stop();
    vi.useRealTimers();
  }
});

it("drains an active proof on stop and leaves other due work untouched", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const pending = new ClaudeAutomaticReconciliation();
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const check = vi.fn(async () => {
    await barrier;
    return true;
  });
  try {
    pending.start(check, () => []);
    pending.remember("first");
    pending.remember("waiting");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(check).toHaveBeenCalledExactlyOnceWith("first", false);
    const stopped = vi.fn();
    const stopping = pending.stop().then(stopped);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(stopped).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    release();
    await stopping;
    pending.remember("after-stop");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(stopped).toHaveBeenCalledOnce();
    expect(check).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    release();
    await pending.stop();
    vi.useRealTimers();
  }
});

it.each(["released-result", "owned-process-exit"] as const)(
  "automatically recovers a foreground interruption without replay (%s)",
  async (evidence) => {
    const dataDir = mkdtempSync(join(tmpdir(), "claude-foreground-recovery-"));
    try {
      const { record, add, lookup, bytes, file, options } = createOrphanFixture(dataDir);
      const turnId = add("send", { runtimeBootId: "current-boot" }, true);
      const releasedResult = evidence === "released-result";
      record.snapshot = {
        ...record.snapshot,
        ...(releasedResult
          ? {
              status: "outcome-unknown",
              reason: "claude-protocol-violation: Claude result with unresolved foreground tasks",
              turnId,
            }
          : { status: "idle", reason: null, turnId: "", exitedForegroundTurnId: turnId }),
      };
      const occupied = vi.fn(async () => {
        throw new Error("claude-owner-busy");
      });
      await expect(
        reconcileColdClaudeSession(record, { ...options, verifyNoOwner: occupied }),
      ).rejects.toThrow("claude-owner-busy");
      expect(ledgerPhases(dataDir, [turnId])).toEqual(["dispatched"]);

      await expect(reconcileColdClaudeSession(record, options)).resolves.toBe(true);
      expect(record.snapshot).toMatchObject({
        status: "idle",
        lastOutcome: "cancelled",
        sendEnabled: true,
      });
      expect(record.snapshot).not.toHaveProperty("exitedForegroundTurnId");
      expect(record.completedRequests).not.toContain(turnId);
      expect(lookup(turnId)).toMatchObject({
        status: "unknown",
        ack: { recovery: "orphaned-claude-command", completed: false, requestId: turnId },
      });
      expect(readFileSync(file, "utf8")).toBe(bytes);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  },
);

it("accepts the original SDK input before a later turn even without a completed reply", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "claude-prior-delivery-"));
  try {
    const { record, add, lookup, bytes, file, options } = createOrphanFixture(dataDir);
    const before = add("send", {}, true);
    writeFileSync(
      file,
      bytes +
        [before, randomUUID()]
          .map((uuid) =>
            JSON.stringify({
              type: "user",
              sessionId: record.nativeId,
              uuid,
              entrypoint: "sdk-cli",
              message: { role: "user", content: "same fixture text" },
            }),
          )
          .join("\n") +
        "\n",
    );
    record.snapshot.turnId = before;
    await expect(
      reconcileColdClaudeSession(record, { ...options, holdUnproven: true }),
    ).resolves.toBe(true);
    expect(lookup(before)).toMatchObject({
      status: "accepted",
      completionObserved: false,
      ack: { accepted: true, reconciled: true },
    });
    expect(record.completedRequests).not.toContain(before);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

it("retires old settings without claiming completion when terminal history has superseded the SDK turn", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "claude-terminal-history-"));
  try {
    const { record, add, lookup, bytes, file, options } = createOrphanFixture(dataDir);
    const request = add("settings", {}, true);
    const terminalPrompt = randomUUID();
    const later = [
      { type: "api-request-blob", fixturePadding: "x".repeat(4 * 1024 * 1024) },
      {
        type: "user",
        entrypoint: "cli",
        uuid: terminalPrompt,
        message: { role: "user", content: "Continued in the terminal" },
      },
      {
        type: "assistant",
        entrypoint: "cli",
        uuid: randomUUID(),
        parentUuid: terminalPrompt,
        message: {
          role: "assistant",
          content: "Finished in the terminal",
          stop_reason: "end_turn",
        },
      },
      { type: "system", subtype: "compact_boundary", entrypoint: "cli" },
    ];
    const transcript =
      bytes +
      later.map((row) => JSON.stringify({ sessionId: record.nativeId, ...row }) + "\n").join("");
    writeFileSync(file, transcript);
    await expect(reconcileColdClaudeSession(record, options)).resolves.toBe(true);
    expect(options.verifyNoOwner).toHaveBeenCalledOnce();
    expect(record.snapshot).toMatchObject({
      status: "idle",
      lastOutcome: null,
      sendEnabled: true,
    });
    expect(record.completedRequests).toEqual([]);
    expect(lookup(request)).toMatchObject({
      status: "unknown",
      ack: { recovery: "orphaned-claude-command", completed: false },
    });
    expect(readFileSync(file, "utf8")).toBe(transcript);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

it("leaves the entire cold batch fenced if a receipt names another workspace", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "claude-orphan-unconfirmed-"));
  try {
    const { record, add, options } = createOrphanFixture(dataDir);
    const first = add("settings", {}, true);
    const second = add("settings", { workspaceId: "another-workspace" }, true);
    await expect(reconcileColdClaudeSession(record, options)).resolves.toBe(false);
    expect(record.snapshot.status).toBe("outcome-unknown");
    expect(
      readPendingManagedCommands(dataDir, record.id).map(({ requestId }) => requestId),
    ).toEqual([first, second]);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

it("handback confirms delivered input, withholds uncertain old input and preserves the other writer", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "claude-handback-commands-"));
  try {
    const { record, add, lookup, file, bytes } = createOrphanFixture(dataDir);
    const settings = add("settings", {}, true);
    const originalSend = add("send", {}, true);
    writeFileSync(
      file,
      bytes +
        JSON.stringify({
          type: "user",
          sessionId: record.nativeId,
          uuid: originalSend,
          entrypoint: "sdk-cli",
          message: { role: "user", content: "delivered before handback" },
        }) +
        "\n",
    );
    const terminal = add("queue-add", { executionMode: "claude-follower" }, true);
    const release = add("release", {}, false);
    expect(claudeHasPendingOwnership(dataDir, record.id, true)).toBe(true);
    const retire = (releaseId?: string) =>
      retireClaudeManagedReceiptsForHandback(
        dataDir,
        record,
        () => file,
        () => {},
        releaseId,
      );
    await expect(retire()).resolves.toBe(false);
    expect(
      readPendingManagedCommands(dataDir, record.id).map(({ requestId }) => requestId),
    ).toEqual([settings, originalSend, terminal, release]);
    dispatchManagedCommand(dataDir, release);
    await expect(retire(release)).resolves.toBe(true);
    expect(lookup(originalSend)).toMatchObject({ status: "accepted", completionObserved: false });
    expect(lookup(settings)).toMatchObject({
      status: "unknown",
      ack: { recovery: "orphaned-claude-command" },
    });
    expect(
      readPendingManagedCommands(dataDir, record.id).map(({ requestId }) => requestId),
    ).toEqual([terminal, release]);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

it("keeps ownership receipts separate from every kind of input result", () => {
  for (const operation of [
    "send",
    "stop",
    "settings",
    "steer",
    "queue-add",
    "approve",
    "answer",
    "report",
  ])
    expect(claudeOwnershipPending([{ requestId: operation, evidence: { operation } }], true)).toBe(
      false,
    );
  expect(
    claudeOwnershipPending([{ requestId: "takeover", evidence: { operation: "adopt-terminal" } }]),
  ).toBe(true);
  const legacyOrMissing = [{ requestId: "unknown", evidence: null }];
  expect(claudeOwnershipPending(legacyOrMissing)).toBe(false);
  expect(claudeOwnershipPending(legacyOrMissing, true)).toBe(true);
});
