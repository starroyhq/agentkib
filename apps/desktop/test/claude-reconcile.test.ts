// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RUNTIME_METHODS } from "@agentkib/runtime-protocol";
import { expect, it, vi } from "vitest";
import {
  claudeCommandFences,
  claudeCommandUnconfirmed,
} from "../../../packages/backend/src/agents/claude/claude-command-fences";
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
    expect(firstSettled).toHaveBeenCalledExactlyOnceWith({ status: "idle" }, null);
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
  "recovers a previously interrupted foreground result only with verified evidence ($name)",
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
        ).resolves.toBe(nativeError && sameTurn);
      }
      if (!nativeError || !sameTurn || !writerGone) {
        expect(record.snapshot).toMatchObject({ status: "outcome-unknown", reason });
        expect(onFailedTurn).not.toHaveBeenCalled();
        expect(lookup(turnId)).toMatchObject({ status: "unknown" });
      } else {
        expect(record.snapshot).toMatchObject({ status: "idle", turnId, lastOutcome: "failed" });
        expect(onFailedTurn).toHaveBeenCalledExactlyOnceWith(turnId, {
          kind: "five-hour",
          resetsAt: Date.parse("2026-11-29T09:00:00.000Z"),
          scope: null,
          message: text,
        });
        expect(lookup(turnId)).toMatchObject({ status: "accepted", completionObserved: true });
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
      runtimeBootId: "current-boot",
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
          status: "outcome-unknown",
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
          status: "outcome-unknown",
          runtimeBootId: expect.any(String),
          revision: expect.any(Number),
        },
      });
      expect(await host.http(livePath)).toMatchObject({
        status: 200,
        body: { status: "outcome-unknown" },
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
      host.outcomeFences.record(unrelatedFence);
      const result = await host.http("/managed/reconcile", request);
      expect(result).toMatchObject({ status: 200, body: { reconciled: true } });
      expect(await host.http("/managed/reconcile", request)).toEqual(result);
      expect(readFileSync(transcript, "utf8")).toBe(originalHistory);
      expect(host.outcomeFences.get(unrelatedFence.requestId)).toMatchObject(unrelatedFence);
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
        body: { status: "outcome-unknown" },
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
    expect(record.snapshot).toMatchObject({ status: "idle", lastOutcome: null, sendEnabled: true });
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

it.each([
  { workspaceId: "another-workspace" },
  { runtimeBootId: "current-boot" },
  { operation: "steer" },
  { operation: "release" },
])(
  "leaves the entire cold batch fenced if it contains an unresolved receipt with %j",
  async (scope) => {
    const dataDir = mkdtempSync(join(tmpdir(), "claude-orphan-unconfirmed-"));
    try {
      const { record, add, options } = createOrphanFixture(dataDir);
      const first = add("settings", {}, true);
      const second = add("settings", scope, true);
      await expect(reconcileColdClaudeSession(record, options)).resolves.toBe(false);
      expect(record.snapshot.status).toBe("outcome-unknown");
      expect(
        readPendingManagedCommands(dataDir, record.id).map(({ requestId }) => requestId),
      ).toEqual([first, second]);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  },
);

it("retirement during handback leaves the terminal and current release receipts alone", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "claude-handback-commands-"));
  try {
    const { record, add, lookup } = createOrphanFixture(dataDir);
    const settings = add("settings", {}, true);
    const terminal = add("queue-add", { executionMode: "claude-follower" }, true);
    const release = add("release", {}, false);
    expect(claudeCommandUnconfirmed(dataDir, record.id, "handback")).toBe(true);
    expect(retireClaudeManagedReceiptsForHandback(dataDir, record)).toBe(false);
    expect(
      readPendingManagedCommands(dataDir, record.id).map(({ requestId }) => requestId),
    ).toEqual([settings, terminal, release]);
    dispatchManagedCommand(dataDir, release);
    expect(retireClaudeManagedReceiptsForHandback(dataDir, record, release)).toBe(true);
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

it("applies independent fences for settings, controls, lease, and exact report identities", () => {
  const settings = claudeCommandFences([
    { requestId: "settings", evidence: { operation: "settings" } },
  ]);
  expect(settings("settings")).toBe(true);
  for (const control of [
    "send",
    "assign",
    "steer",
    "stop",
    "handback",
    "interaction",
    "takeover",
  ] as const)
    expect(settings(control)).toBe(false);
  const steer = claudeCommandFences([
    { requestId: "steer", evidence: { operation: "queue-add", executionMode: "claude-follower" } },
  ]);
  expect(steer("send")).toBe(true);
  expect(steer("send", { activeTurn: true })).toBe(false);
  expect(steer("assign")).toBe(true);
  expect(steer("stop")).toBe(false);
  const report = claudeCommandFences([
    { requestId: "report", evidence: { operation: "send", workKind: "report" } },
  ]);
  expect(report("report", { requestId: "report" })).toBe(true);
  expect(report("report", { requestId: "other" })).toBe(false);
  expect(report("send")).toBe(false);
  expect(report("takeover")).toBe(true);
  const legacyOrMissing = claudeCommandFences([{ requestId: "unknown", evidence: null }]);
  expect(legacyOrMissing("send")).toBe(true);
  expect(legacyOrMissing("handback")).toBe(true);
});
