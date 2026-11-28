// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  claudeCommandFences,
  claudeCommandUnconfirmed,
} from "../../../packages/backend/src/agents/claude/claude-command-fences";
import {
  claudeReconcileBlockReason,
  reconcileColdClaudeSession,
  retireClaudeManagedReceiptsForHandback,
  runClaudeReconcile,
} from "../../../packages/backend/src/agents/claude/claude-reconcile";
import type { ClaudeRecord } from "../../../packages/backend/src/agents/claude/claude-managed-record";
import { readControlReceipt } from "../../../packages/backend/src/control-receipt";
import {
  claimManagedCommand,
  dispatchManagedCommand,
  finishManagedCommand,
  readPendingManagedCommands,
  replayManagedCommand,
} from "../../../packages/backend/src/managed-ledger";
import { admitControlReceipt } from "../../../packages/backend/src/sessions/control-receipts";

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
