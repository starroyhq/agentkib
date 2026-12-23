// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished, vi } from "vitest";
import { sessionResultProjectors } from "../../../packages/backend/src/session-provider";
import { managedLedgerPath } from "../../../packages/backend/src/sessions/read-delivery-database";
import { initializeProviderWork } from "../../../packages/backend/src/sessions/provider-policy-work";
import { SerialSessionQueue } from "../../../packages/backend/src/sessions/serial-session-queue";
import { readQueuePrivateEvidence } from "../../../packages/backend/src/sessions/queue-private-evidence";
import type { HostQueueCommand } from "../../../packages/backend/src/agents/claude/claude-host-queue-command";
import { seedSerialQueueFixture } from "./fixtures/seed-serial-queue-fixture";
import { acceptScheduledFixture } from "./fixtures/persist-scheduled-claim";

const sessionId = "indexed-session";
const workspaceId = "workspace";
const agent = "antigravity";
const mode = "antigravity-acp-managed";

async function fixture(kind: "ordinary" | "members" | "nomembers") {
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
  return { boot, open, control, frames, readDb };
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
    expect(sessionResultProjectors["queue-list"](agent, queue.list(sessionId)).data).toEqual([
      expect.objectContaining({
        id: heldDraft.id,
        requestId: heldDraft.requestId,
        text: heldDraft.input,
        status: "unknown",
        reason: "control-outcome-unconfirmed",
        actions: {
          update: { available: false, reason: "control-outcome-unconfirmed" },
          delete: { available: true },
        },
      }),
    ]);
    expect((await queue.scheduleList())[0]?.next).toBeNull();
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
    const requestId = randomUUID();
    const withdrawal = { queuedSubmissionId: heldDraft.id, requestId };
    const removed = await f.control(queue, "queue-delete", withdrawal);
    expect(removed).toMatchObject({ accepted: true, completed: true });
    expect(await f.control(queue, "queue-delete", withdrawal)).toEqual(removed);
    expect(queue.list(sessionId).data.map(({ id }) => id)).toEqual([firstId]);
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

it.each(["remove", "replace text", "change attempt", "settle origin"] as const)(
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
