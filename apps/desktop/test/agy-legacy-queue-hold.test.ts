// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  beginManagedLedgerWrite,
  openManagedLedger,
} from "../../../packages/backend/src/managed-ledger";
import { sessionResultProjectors } from "../../../packages/backend/src/session-provider";
import { managedLedgerPath } from "../../../packages/backend/src/sessions/read-delivery-database";
import { initializeProviderWork } from "../../../packages/backend/src/sessions/provider-policy-work";
import { SerialSessionQueue } from "../../../packages/backend/src/sessions/serial-session-queue";
import { archivedQueueDiscardProof } from "../../../packages/backend/src/sessions/agy-legacy-queue-discard";
import {
  claudeCommandFingerprintInput,
  controlReceiptFingerprint,
} from "../../../packages/backend/src/sessions/control-fingerprint";
import {
  bindLocalControlReceiptInTransaction,
  finishControlReceiptInTransaction,
} from "../../../packages/backend/src/sessions/control-receipts";
import { readQueuePrivateEvidence } from "../../../packages/backend/src/sessions/queue-private-evidence";
import type { HostQueueCommand } from "../../../packages/backend/src/agents/claude/claude-host-queue-command";
import { managedActionInputHash } from "../electron/main/web/conversation-transport";
import { seedSerialQueueFixture } from "./fixtures/seed-serial-queue-fixture";
import { acceptScheduledFixture } from "./fixtures/persist-scheduled-claim";

const sessionId = "indexed-session";
const workspaceId = "workspace";
const agent = "antigravity";
const mode = "antigravity-acp-managed";

async function fixture(
  kind: "ordinary" | "members" | "nomembers" | "mixed" | "edited" | "edited-twice",
) {
  const directory = await mkdtemp(join(tmpdir(), "ak-agy-legacy-hold-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const ledger = managedLedgerPath(directory);
  mkdirSync(join(directory, "codex-managed"), { mode: 0o700 });
  const database = new DatabaseSync(ledger);
  try {
    database.exec(
      readFileSync(new URL(`./fixtures/agy-v0405-queue/${kind}.sql`, import.meta.url), "utf8"),
    );
  } finally {
    database.close();
  }
  const boot = () =>
    initializeProviderWork(
      directory,
      {
        sessions: {
          get: (id) =>
            id === sessionId ? { agent, title: null, workspace_id: workspaceId } : null,
        },
        close: vi.fn(),
      },
      { AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "1" },
    );
  const frames: string[] = [];
  const open = (bootId: string) =>
    new SerialSessionQueue(
      directory,
      bootId,
      () => ({ agent, workspaceId, nativeId: "native" }),
      async () => ({
        sessionId,
        workspaceId,
        revision: 7,
        status: "idle",
        sendEnabled: true,
        runtimeBootId: bootId,
      }),
      async (request, before) =>
        acceptScheduledFixture(directory, request, workspaceId, mode, before, () => {
          frames.push(String(request.text));
        }),
    );
  const control = (owner: SerialSessionQueue, operation: string, fields: object = {}) =>
    owner.control({
      operation,
      sessionId,
      requestId: randomUUID(),
      deviceId: "device-a",
      expectedRevision: 7,
      runtimeBootId: owner.bootId,
      experimentalEnabled: true,
      ...fields,
    });
  const readDb = <T>(read: (db: DatabaseSync) => T): T => {
    const db = new DatabaseSync(ledger, { readOnly: true });
    try {
      return read(db);
    } finally {
      db.close();
    }
  };
  return { boot, open, control, directory, frames, readDb };
}

it.each(["ordinary", "members", "nomembers"] as const)(
  "preserves the released %s draft while a new item runs, and allows local withdrawal",
  async (kind) => {
    const f = await fixture(kind);
    f.boot();
    let queue = f.open("new-boot");
    const scope = queue.scope(sessionId)!;
    const work = () => queue.stateStore.peek(scope.key)!.work;
    const heldDraft = work()[0]!;
    const originalReceipt = () =>
      f.readDb((db) =>
        db
          .prepare("SELECT * FROM managed_commands WHERE request_id=?")
          .get(heldDraft.originRequestId!),
      );
    const before = originalReceipt();
    expect(JSON.parse(String(before?.evidence))).not.toHaveProperty("expectedRevision");
    expect(
      f.readDb(
        (db) => readQueuePrivateEvidence(db, heldDraft, { ...scope, executionMode: mode }).status,
      ),
    ).toBe("invalid");
    expect(
      sessionResultProjectors["queue-list"](agent, queue.listForDevice(sessionId, 100, "device-a"))
        .data,
    ).toEqual([
      expect.objectContaining({
        id: heldDraft.id,
        requestId: heldDraft.requestId,
        text: heldDraft.input,
        status: "unknown",
        archived: true,
        reason: "control-outcome-unconfirmed",
        actions: {
          update: { available: false, reason: "control-outcome-unconfirmed" },
          delete: { available: true },
        },
      }),
    ]);
    expect(await queue.scheduleList()).toEqual([]);
    expect(work()[0]).toEqual(heldDraft);
    expect(queue.stateStore.peek(scope.key)?.bootId).toBe("boot");
    expect(
      await queue.schedule({
        operation: "schedule-pause",
        sessionId,
        deviceId: heldDraft.deviceId,
        itemId: heldDraft.id,
        scheduledRequestId: heldDraft.requestId,
        requestId: randomUUID(),
        runtimeBootId: queue.bootId,
        reason: "authorization-ended",
      }),
    ).toMatchObject({ accepted: true, schedulePaused: false });
    expect(queue.list(sessionId).paused).toBe(false);
    // Physical session deletion must still protect the sole original.
    expect(queue.hasWork(sessionId)).toBe(true);
    expect(await f.control(queue, "queue-resume")).toMatchObject({ accepted: true });
    expect(
      await f.control(queue, "queue-update", {
        queuedSubmissionId: heldDraft.id,
        text: "Replacement",
      }),
    ).toMatchObject({ accepted: false });
    expect(
      await f.control(queue, "queue-delete", {
        queuedSubmissionId: heldDraft.id,
        deviceId: "device-b",
      }),
    ).toMatchObject({ accepted: false });
    const first = await f.control(queue, "queue-add", { text: "Next A" });
    const second = await f.control(queue, "queue-add", { text: "Next B" });
    expect(first).toMatchObject({ accepted: true });
    expect(second).toMatchObject({ accepted: true });
    const firstId = (first.queuedSubmission as { id: string }).id;
    const secondId = (second.queuedSubmission as { id: string }).id;
    expect(
      await f.control(queue, "queue-reorder", { queuedSubmissionIds: [secondId, firstId] }),
    ).toMatchObject({ accepted: true });
    expect(work().map(({ id }) => id)).toEqual([heldDraft.id, secondId, firstId]);
    const [{ next, revision }] = await queue.scheduleList();
    expect(next?.itemId).toBe(secondId);
    const preparation = {
      sessionId,
      requestId: next!.requestId,
      itemId: next!.itemId,
      deviceId: next!.deviceId,
      expectedRevision: revision,
      runtimeBootId: queue.bootId,
    };
    await expect(
      queue.schedule({
        ...preparation,
        operation: "schedule-prepare",
        itemId: heldDraft.id,
        requestId: heldDraft.requestId,
      }),
    ).rejects.toThrow("stale-queue-order");
    const permit = await queue.schedule({ ...preparation, operation: "schedule-prepare" });
    expect(permit).toMatchObject({ accepted: true });
    expect(
      await queue.schedule({
        ...preparation,
        operation: "schedule-dispatch",
        permitId: permit.permitId,
      }),
    ).toMatchObject({ accepted: true });
    expect(f.frames).toEqual(["Next B"]);
    expect(work()[0]).toEqual(heldDraft);
    expect(originalReceipt()).toEqual(before);
    f.boot();
    queue = f.open("later-boot");
    const archiveRevision = queue.stateStore.peek(scope.key)!.revision;
    const requestId = randomUUID();
    const withdrawal = {
      queuedSubmissionId: heldDraft.id,
      requestId,
      publicInputHash: managedActionInputHash("queue-delete", {
        sessionId,
        expectedRevision: 7,
        queuedSubmissionId: heldDraft.id,
      }),
    };
    for (const invalid of [
      { ...withdrawal, requestId: randomUUID(), publicInputHash: "a".repeat(64) },
      { ...withdrawal, requestId: randomUUID(), deviceId: "device-b" },
    ]) {
      expect(await f.control(queue, "queue-delete", invalid)).toMatchObject({ accepted: false });
      expect(work()[0]).toEqual(heldDraft);
    }
    for (const stale of [{ expectedRevision: 6 }, { runtimeBootId: "other-boot" }]) {
      await expect(
        f.control(queue, "queue-delete", {
          ...withdrawal,
          ...stale,
          requestId: randomUUID(),
        }),
      ).rejects.toThrow("stale-or-disabled-control");
    }
    const removed = await f.control(queue, "queue-delete", withdrawal);
    expect(removed).toMatchObject({ accepted: true, completed: true });
    expect(await f.control(queue, "queue-delete", withdrawal)).toEqual(removed);
    expect(queue.stateStore.peek(scope.key)!.revision).toBeGreaterThanOrEqual(archiveRevision + 1);
    expect(
      await f.control(queue, "queue-delete", {
        ...withdrawal,
        requestId: randomUUID(),
      }),
    ).toMatchObject({ accepted: false });
    expect(queue.list(sessionId).data.map(({ id }) => id)).toEqual([firstId]);
    expect(
      f.readDb((db) => {
        const row = db
          .prepare("SELECT evidence FROM managed_commands WHERE request_id=?")
          .get(requestId);
        return JSON.parse(String(row?.evidence)).archivedQueueDiscard;
      }),
    ).toEqual(archivedQueueDiscardProof(heldDraft));
    expect(work()[0]).toEqual({ ...heldDraft, status: "cancelled", outcomeUnconfirmed: true });
    expect(queue.stateStore.peek(scope.key)!.settledRequests).not.toContain(
      heldDraft.originRequestId,
    );
    expect(originalReceipt()).toEqual(before);
    expect(f.frames).toEqual(["Next B"]);
  },
);

it.each(["revision", "unregistered", "other owner", "claimed"] as const)(
  "keeps an old draft with %s evidence fenced even for local withdrawal",
  async (change) => {
    const f = await fixture("ordinary");
    f.boot();
    const queue = f.open("new-boot");
    const scope = queue.scope(sessionId)!;
    queue.list(sessionId);
    const heldDraft = queue.stateStore.peek(scope.key)!.work[0]!;
    seedSerialQueueFixture(queue.stateStore, scope.key, (state, db) => {
      if (change === "revision")
        db.prepare(
          "UPDATE managed_commands SET evidence=json_set(evidence,'$.expectedRevision',5) WHERE request_id=?",
        ).run(heldDraft.originRequestId!);
      else if (change === "unregistered")
        db.prepare("DELETE FROM provider_activation_work WHERE kind='queue' AND owner=?").run(
          scope.key,
        );
      else if (change === "other owner")
        db.prepare("UPDATE managed_commands SET device_id='device-b' WHERE request_id=?").run(
          heldDraft.originRequestId!,
        );
      else {
        db.prepare(
          "INSERT INTO managed_commands (request_id,session_id,fingerprint,phase,evidence,device_id,claim_version) VALUES(?,?,?,'prepared',?,'device-a',1)",
        ).run(
          heldDraft.requestId,
          sessionId,
          "a".repeat(64),
          JSON.stringify({ operation: "send", workspaceId, executionMode: mode }),
        );
      }
      expect(state.work[0]).toEqual(heldDraft);
    });
    expect(await f.control(queue, "queue-resume")).toMatchObject({
      accepted: false,
      reason: "control-outcome-unconfirmed",
    });
    expect(
      await f.control(queue, "queue-delete", { queuedSubmissionId: heldDraft.id }),
    ).toMatchObject({ accepted: false, reason: "control-outcome-unconfirmed" });
    expect(queue.stateStore.peek(scope.key)!.work[0]).toEqual(heldDraft);
    expect(f.frames).toHaveLength(0);
  },
);

it.each([
  "omit the state change",
  "remove",
  "replace text",
  "change attempt",
  "settle origin",
] as const)(
  "rejects a local withdrawal callback that would %s instead of preserving the held draft",
  async (change) => {
    const f = await fixture("ordinary");
    f.boot();
    const queue = f.open("new-boot");
    const scope = queue.scope(sessionId)!;
    queue.list(sessionId);
    const before = queue.stateStore.peek(scope.key)!;
    const [item] = before.work;
    const requestId = randomUUID();
    const mutate: HostQueueCommand[2] = (state) => {
      if (change === "omit the state change") return {};
      const draft = state.work[0]!;
      draft.status = "cancelled";
      draft.outcomeUnconfirmed = true;
      if (change === "remove") state.work = [];
      if (change === "replace text") draft.input = "Replacement";
      if (change === "change attempt") draft.requestId = randomUUID();
      if (change === "settle origin") state.settledRequests.push(draft.originRequestId!);
      return {};
    };
    expect(() =>
      queue.stateStore.serialCommand(
        scope,
        {
          operation: "queue-delete",
          sessionId,
          requestId,
          deviceId: "device-a",
          runtimeBootId: queue.bootId,
          expectedRevision: 7,
          experimentalEnabled: true,
          queuedSubmissionId: item!.id,
          serialQueueTarget: scope.key,
        },
        workspaceId,
        mutate,
        false,
        { sessionId, executionMode: mode, runtimeBootId: queue.bootId, expectedRevision: 7 },
      ),
    ).toThrow("control-outcome-unconfirmed");
    expect(queue.stateStore.peek(scope.key)).toEqual(before);
    expect(
      f.readDb((db) =>
        db.prepare("SELECT request_id FROM managed_commands WHERE request_id=?").get(requestId),
      ),
    ).toBeUndefined();
    expect(f.frames).toHaveLength(0);
  },
);

it.each(["ordinary", "edited", "nomembers"] as const)(
  "commits exactly one archived discard and its receipt, or neither: %s",
  async (source) => {
    const f = await fixture(source);
    f.boot();
    const queue = f.open("boot");
    const scope = queue.scope(sessionId)!;
    const before = queue.stateStore.peek(scope.key)!;
    const item = before.work[0]!;
    const requestId = randomUUID();
    const request = {
      operation: "queue-delete",
      sessionId,
      requestId,
      deviceId: item.deviceId,
      runtimeBootId: queue.bootId,
      expectedRevision: 7,
      experimentalEnabled: true,
      queuedSubmissionId: item.id,
      serialQueueTarget: scope.key,
    };
    const stored = () =>
      f.readDb((db) =>
        db
          .prepare("SELECT result, evidence FROM managed_commands WHERE request_id=?")
          .get(requestId),
      );
    const write = (change: HostQueueCommand[2]) =>
      queue.stateStore.serialCommand(
        scope,
        { ...request, publicInputHash: managedActionInputHash("queue-delete", request) },
        workspaceId,
        change,
        false,
        { sessionId, executionMode: mode, runtimeBootId: queue.bootId, expectedRevision: 7 },
      );
    const cancel = (state: Parameters<HostQueueCommand[2]>[0]) => {
      state.work[0]!.status = "cancelled";
      state.work[0]!.outcomeUnconfirmed = true;
    };
    for (const omitted of [
      () => ({}),
      (state: Parameters<HostQueueCommand[2]>[0]) => {
        state.work[0]!.status = "cancelled";
        return {};
      },
      (state: Parameters<HostQueueCommand[2]>[0]) => {
        cancel(state);
        state.paused = !state.paused;
        return {};
      },
    ]) {
      expect(() => write(omitted)).toThrow("control-outcome-unconfirmed");
      expect(stored()).toBeUndefined();
      expect(f.open("boot").stateStore.peek(scope.key)).toEqual(before);
    }
    const success = write((state) => {
      cancel(state);
      return {};
    });
    expect(success).toMatchObject({ accepted: true, completed: true });
    const committed = f.open("boot").stateStore.peek(scope.key)!;
    expect(committed.work).toEqual([{ ...item, status: "cancelled", outcomeUnconfirmed: true }]);
    expect(committed.settledRequests).toEqual(before.settledRequests);
    expect(JSON.parse(String(stored()?.evidence)).archivedQueueDiscard).toEqual(
      archivedQueueDiscardProof(item),
    );
    expect(
      write(() => {
        throw new Error("replayed discard reentered callback");
      }),
    ).toEqual(success);
    expect(queue.stateStore.peek(scope.key)).toEqual(committed);
    expect(f.frames).toEqual([]);
  },
);

const incompleteDiscardRequests = [
  { envelope: "receipt boot and hash", receiptBoot: true, publicHash: true },
  { envelope: "host boot and hash", receiptBoot: false, publicHash: true },
  { envelope: "receipt boot without hash", receiptBoot: true, publicHash: false },
] as const;

it.each(["bound", "direct"] as const)(
  "rejects an exact archive discard receipt from the generic writer without a queue effect (%s)",
  async (entry) => {
    const f = await fixture("ordinary");
    f.boot();
    const bootId = "boot";
    const queue = f.open(bootId);
    const scope = queue.scope(sessionId)!;
    const before = queue.stateStore.peek(scope.key)!;
    const target = before.work[0]!;
    const requestId = randomUUID();
    const fields = { sessionId, expectedRevision: 7, queuedSubmissionId: target.id };
    const command = {
      ...fields,
      operation: "queue-delete",
      requestId,
      deviceId: target.deviceId,
      experimentalEnabled: true,
      runtimeBootId: bootId,
      serialQueueTarget: scope.key,
      publicInputHash: managedActionInputHash("queue-delete", fields),
    };
    const database = openManagedLedger(f.directory)!;
    try {
      beginManagedLedgerWrite(database);
      const owner = {
        requestId,
        sessionId,
        deviceId: target.deviceId,
        fingerprint: controlReceiptFingerprint(claudeCommandFingerprintInput(command)),
      };
      const facts = {
        result: {
          requestId,
          sessionId,
          runtimeBootId: bootId,
          publicInputHash: command.publicInputHash,
          accepted: true,
          completed: true,
          controlOutcome: "accepted",
        },
        evidence: {
          operation: command.operation,
          workspaceId,
          executionMode: mode,
          runtimeBootId: bootId,
          expectedRevision: command.expectedRevision,
          publicInputHash: command.publicInputHash,
          archivedQueueDiscard: archivedQueueDiscardProof(target),
        },
      };
      const finish =
        entry === "bound"
          ? bindLocalControlReceiptInTransaction(database, owner, bootId).finish
          : () => finishControlReceiptInTransaction(database, { ...owner, ...facts });
      expect(finish).toBeTypeOf("function");
      expect(() => finish!(facts)).toThrow("control-outcome-unconfirmed");
      expect(
        database.prepare("SELECT 1 FROM managed_commands WHERE request_id=?").get(requestId),
      ).toBeUndefined();
    } finally {
      if (database.isTransaction) database.exec("ROLLBACK");
      database.close();
    }
    expect(queue.stateStore.peek(scope.key)).toEqual(before);
    expect(f.frames).toEqual([]);
  },
);

it.each(
  (["ordinary", "edited", "edited-twice", "nomembers", "mixed"] as const).flatMap((source) =>
    incompleteDiscardRequests.map((request) => ({ source, ...request })),
  ),
)(
  "rolls back a discard without a request boot or target effect before same-number retry ($source, $envelope)",
  async ({ source, receiptBoot, publicHash }) => {
    const f = await fixture(source);
    f.boot();
    const bootId = "boot";
    const queue = f.open(bootId);
    const scope = queue.scope(sessionId)!;
    const target = queue.stateStore.peek(scope.key)!.work[0]!;
    const list = () => f.open(bootId).listForDevice(sessionId, 100, target.deviceId);
    const visible = list();
    expect(visible.data).toContainEqual(
      expect.objectContaining({
        id: target.id,
        archived: true,
        actions: expect.objectContaining({ delete: { available: true } }),
      }),
    );
    const readState = () => f.open(bootId).stateStore.peek(scope.key)!;
    const before = readState();
    const commands = () =>
      f.readDb((db) => db.prepare("SELECT * FROM managed_commands ORDER BY request_id").all());
    const originalReceipts = commands();
    const requestId = randomUUID();
    const fields = { sessionId, expectedRevision: 7, queuedSubmissionId: target.id };
    const incomplete = {
      ...fields,
      operation: "queue-delete",
      requestId,
      deviceId: target.deviceId,
      experimentalEnabled: true,
      serialQueueTarget: scope.key,
      ...(publicHash && { publicInputHash: managedActionInputHash("queue-delete", fields) }),
    };
    const receipt = { sessionId, executionMode: mode, expectedRevision: 7 };

    expect(() =>
      queue.stateStore.serialCommand(scope, incomplete, workspaceId, () => ({}), false, {
        ...receipt,
        ...(receiptBoot && { runtimeBootId: bootId }),
      }),
    ).toThrow("control-outcome-unconfirmed");
    expect(readState()).toEqual(before);
    expect(commands()).toEqual(originalReceipts);
    expect(list()).toEqual(visible);

    const complete = { ...incomplete, runtimeBootId: bootId };
    const completeReceipt = { ...receipt, runtimeBootId: bootId };
    const cancelDraft: HostQueueCommand[2] = (state) => {
      const draft = state.work.find(({ id }) => id === target.id)!;
      draft.status = "cancelled";
      draft.outcomeUnconfirmed = true;
      return {};
    };
    const cancel = vi.fn(cancelDraft);
    const apply = (change: HostQueueCommand[2] = cancel) =>
      f
        .open(bootId)
        .stateStore.serialCommand(scope, complete, workspaceId, change, false, completeReceipt);
    if (source === "mixed" && receiptBoot && publicHash) {
      for (const [write, rejection, failure] of [
        [
          "AFTER INSERT ON main.managed_commands WHEN json_type(NEW.evidence, '$.archivedQueueDiscard') = 'object'",
          "ABORT, 'archive-receipt-write-failed'",
          "archive-receipt-write-failed",
        ],
        [
          "AFTER UPDATE ON main.claude_host_states WHEN NEW.record IS NOT OLD.record",
          "ABORT, 'archive-state-write-failed'",
          "archive-state-write-failed",
        ],
        [
          "BEFORE INSERT ON main.managed_commands WHEN json_type(NEW.evidence, '$.archivedQueueDiscard') = 'object'",
          "IGNORE",
          "control-outcome-unconfirmed",
        ],
      ]) {
        expect(() =>
          apply((state, database) => {
            const result = cancelDraft(state, database);
            database.exec(`CREATE TEMP TRIGGER reject_archive_write ${write}
              BEGIN SELECT RAISE(${rejection}); END`);
            return result;
          }),
        ).toThrow(failure);
        expect(readState()).toEqual(before);
        expect(commands()).toEqual(originalReceipts);
        expect(list()).toEqual(visible);
      }
    }
    const result = apply();
    expect(result).toMatchObject({ requestId, accepted: true, completed: true });
    expect(cancel).toHaveBeenCalledTimes(1);
    const committed = {
      ...before,
      revision: before.revision + 1,
      work: before.work.map((item) =>
        item.id === target.id ? { ...item, status: "cancelled", outcomeUnconfirmed: true } : item,
      ),
    };
    expect(readState()).toEqual(committed);
    const withReceipt = commands();
    const discard = withReceipt.find(({ request_id }) => request_id === requestId)!;
    expect(discard.phase).toBe("resolved");
    expect(JSON.parse(String(discard.result))).toEqual(result);
    expect(JSON.parse(String(discard.evidence)).archivedQueueDiscard).toEqual(
      archivedQueueDiscardProof(target),
    );
    expect(withReceipt.filter(({ request_id }) => request_id !== requestId)).toEqual(
      originalReceipts,
    );
    expect(list().data).toEqual(visible.data.filter(({ id }) => id !== target.id));

    expect(apply()).toEqual(result);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(readState()).toEqual(committed);
    expect(commands()).toEqual(withReceipt);
    expect(f.frames).toEqual([]);
  },
);

it.each(["retain", "discard before restart", "discard after restart"] as const)(
  "keeps the separate released personal send eligible when an archive is %s",
  async (disposal) => {
    const f = await fixture("mixed");
    f.boot();
    let queue = f.open("first");
    const { key } = queue.scope(sessionId)!;
    const work = () => queue.stateStore.peek(key)!.work;
    const [archive, healthy] = work();
    const scope = { ...queue.scope(sessionId)!, executionMode: mode };
    const privateProof = () =>
      f.readDb((db) => readQueuePrivateEvidence(db, healthy!, scope).status);
    expect(privateProof()).toBe("verified");
    const discard = async () => {
      const request = { sessionId, expectedRevision: 7, queuedSubmissionId: archive!.id };
      expect(
        await f.control(queue, "queue-delete", {
          ...request,
          publicInputHash: managedActionInputHash("queue-delete", request),
        }),
      ).toMatchObject({ accepted: true, completed: true });
    };
    if (disposal === "discard before restart") await discard();
    f.boot();
    queue = f.open("second");
    if (disposal === "discard after restart") await discard();
    expect(privateProof()).toBe("verified");
    expect(await f.control(queue, "queue-resume")).toMatchObject({ accepted: true });
    const [schedule] = await queue.scheduleList();
    expect(schedule?.next?.itemId).toBe(healthy!.id);
    const fields = {
      sessionId,
      requestId: healthy!.requestId,
      deviceId: healthy!.deviceId,
      itemId: healthy!.id,
      expectedRevision: schedule!.revision,
      runtimeBootId: queue.bootId,
    };
    const prepare = await queue.schedule({ ...fields, operation: "schedule-prepare" });
    expect(
      await queue.schedule({
        ...fields,
        operation: "schedule-dispatch",
        permitId: prepare.permitId,
      }),
    ).toMatchObject({ accepted: true });
    expect(f.frames).toEqual(["Independent released personal message"]);
    expect(work().find(({ id }) => id === archive!.id)).toEqual(
      disposal === "retain"
        ? archive
        : { ...archive, status: "cancelled", outcomeUnconfirmed: true },
    );
  },
);

it("discards an edited released draft without changing its identity, text or time", async () => {
  const f = await fixture("edited");
  f.boot();
  const queue = f.open("new-boot");
  const { key } = queue.scope(sessionId)!;
  const state = () => queue.stateStore.peek(key)!;
  const before = state();
  const item = before.work[0]!;
  const commands = () =>
    f.readDb((db) => db.prepare("SELECT * FROM managed_commands ORDER BY request_id").all());
  const receipts = commands();
  expect(queue.list(sessionId).data).toMatchObject([
    { id: item.id, archived: true, text: item.input },
  ]);
  expect(await queue.scheduleList()).toEqual([]);
  const payload = { sessionId, expectedRevision: 7, queuedSubmissionId: item.id };
  expect(
    await f.control(queue, "queue-delete", {
      ...payload,
      publicInputHash: managedActionInputHash("queue-delete", payload),
    }),
  ).toMatchObject({ accepted: true, completed: true });
  expect(queue.list(sessionId).data).toEqual([]);
  const after = f.open("after").stateStore.peek(key)!;
  expect(after.work).toEqual([{ ...item, status: "cancelled", outcomeUnconfirmed: true }]);
  expect(after.settledRequests).toEqual(before.settledRequests);
  expect(
    commands().filter(({ request_id }) => receipts.some((row) => row.request_id === request_id)),
  ).toEqual(receipts);
  expect(f.frames).toEqual([]);
});
