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
import {
  initializeProviderWork,
  parkProviderWork,
} from "../../../packages/backend/src/sessions/provider-policy-work";
import { activationWorkTable } from "../../../packages/backend/src/sessions/provider-activation-work";
import { SerialSessionQueue } from "../../../packages/backend/src/sessions/serial-session-queue";
import {
  adjudicateSerialSettlement,
  authorizeSerialQueueEdit,
  type SerialSettlement,
} from "../../../packages/backend/src/sessions/serial-queue-dispatch";
import { beginQueueStoreCommit } from "../../../packages/backend/src/sessions/queue-store-commit";
import { readAgyQueueArchive } from "../../../packages/backend/src/sessions/agy-legacy-queue-hold";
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
import {
  localHostQueueCommand,
  type HostQueueCommand,
} from "../../../packages/backend/src/agents/claude/claude-host-queue-command";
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
    // v0.40.5 fixtures predate the private AGY state columns. Add the
    // production schema shape before the first observation so the migration
    // cannot make the before/after snapshots differ merely by opening a
    // ledger. Queue receipts remain on their legacy semantics because their
    // queue proof is outside the direct AGY managed profile.
    database.exec(`
      ALTER TABLE managed_commands ADD COLUMN submitted_intent_snapshot TEXT;
      ALTER TABLE managed_commands ADD COLUMN ledger_row_state TEXT NOT NULL DEFAULT 'prepared';
      ALTER TABLE managed_commands ADD COLUMN preservation_state TEXT NOT NULL DEFAULT 'not-applicable';
      ALTER TABLE managed_commands ADD COLUMN settlement_state TEXT NOT NULL DEFAULT 'pending';
    `);
  } finally {
    database.close();
  }
  // Exercise the real legacy-ledger migration before the first queue read.
  openManagedLedger(directory, true)?.close();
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
  const open = (bootId: string, targetBoot?: () => string) =>
    new SerialSessionQueue(
      directory,
      bootId,
      () => ({
        agent,
        workspaceId,
        nativeId: "native",
        ...(targetBoot && { runtimeBootId: targetBoot() }),
      }),
      async () => ({
        sessionId,
        workspaceId,
        revision: 7,
        status: "idle",
        sendEnabled: true,
        runtimeBootId: targetBoot?.() ?? bootId,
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

const archiveAnchors = [
  { anchor: "no table", kept: "none", allowed: false },
  { anchor: "no row", kept: "none", allowed: false },
  { anchor: "other scope", kept: "other scope", allowed: false },
  { anchor: "historical edition only", kept: "prior", allowed: false },
  { anchor: "current edition only", kept: "current", allowed: false },
  { anchor: "all editions", kept: "all", allowed: true },
] as const;

it.each(archiveAnchors)(
  "distinguishes an identical released draft by its $anchor activation anchor",
  async ({ anchor, kept, allowed }) => {
    const f = await fixture("edited");
    const queue = f.open("boot");
    const scope = queue.scope(sessionId)!;
    const item = queue.stateStore.peek(scope.key)!.work[0]!;
    const ledger = new DatabaseSync(managedLedgerPath(f.directory));
    try {
      if (anchor === "no table") ledger.exec("DROP TABLE provider_activation_work");
      else if (kept === "other scope")
        ledger.prepare("UPDATE provider_activation_work SET owner=?").run("other-queue");
      else if (kept !== "all") {
        const current = JSON.stringify([item.id, item.originRequestId]);
        const keep = (key: string) => {
          if (kept === "none") return false;
          return kept === "current" ? key === current : key !== current;
        };
        const read = ledger.prepare("SELECT item FROM provider_activation_work WHERE kind='queue'");
        for (const { item: key } of read.all())
          if (!keep(String(key)))
            ledger.prepare("DELETE FROM provider_activation_work WHERE item=?").run(key);
      }
    } finally {
      ledger.close();
    }

    const snapshot = () =>
      f.readDb((database) => ({
        queue: database
          .prepare("SELECT record FROM claude_host_states WHERE session_id=?")
          .get(scope.key),
        original: database
          .prepare("SELECT * FROM managed_commands WHERE request_id=?")
          .get(item.originRequestId!),
      }));
    const before = snapshot();
    const archive = (owner: SerialSessionQueue) =>
      f.readDb(
        (database) =>
          readAgyQueueArchive(database, owner.stateStore.peek(scope.key)!.work, item, {
            ...scope,
            executionMode: mode,
          })?.lifecycle,
      );
    expect(archive(queue)).toBe(allowed ? "archived" : undefined);
    const requestId = randomUUID();
    const request = { requestId, queuedSubmissionId: item.id };
    const reply = await f.control(queue, "queue-delete", request);
    expect(reply).toMatchObject({ accepted: allowed });
    const after = snapshot();
    expect(after.original).toEqual(before.original);
    if (allowed) {
      expect(queue.stateStore.peek(scope.key)!.work).toEqual([
        { ...item, status: "cancelled", outcomeUnconfirmed: true },
      ]);
      expect(queue.stateStore.peek(scope.key)!.settledRequests).not.toContain(item.originRequestId);
    } else {
      expect(after.queue).toEqual(before.queue);
      expect(queue.stateStore.peek(scope.key)!.work).toEqual([item]);
    }
    const reopened = f.open("next-boot");
    expect(await f.control(reopened, "queue-delete", request)).toEqual(reply);
    expect(snapshot()).toEqual(after);
    expect(await reopened.scheduleList()).not.toContainEqual(
      expect.objectContaining({
        next: expect.objectContaining({ itemId: item.id }),
      }),
    );
    expect(f.frames).toEqual([]);
  },
);

it.each(["personal", "delegated", "report withdrawal"] as const)(
  "requires a personal explicit discard for the same archived draft: %s",
  async (kind) => {
    const f = await fixture("ordinary");
    const owner = f.open("boot");
    const scope = owner.scope(sessionId)!;
    const before = owner.stateStore.peek(scope.key)!;
    const item = before.work[0]!;
    const requestId = randomUUID();
    const request = {
      operation: "queue-delete",
      sessionId,
      requestId,
      deviceId: item.deviceId,
      queuedSubmissionId: item.id,
      expectedRevision: 7,
      runtimeBootId: owner.bootId,
      experimentalEnabled: true,
    };
    const beforeQueueWithdrawal = vi.fn();
    const report =
      kind === "report withdrawal" ? { beforeQueueWithdrawal, beforeDispatch: vi.fn() } : undefined;
    const reply = await owner.control(request, kind === "delegated", report);
    expect(reply).toMatchObject({ accepted: kind === "personal" });
    expect(beforeQueueWithdrawal).not.toHaveBeenCalled();
    const reopened = f.open("again");
    const work = reopened.stateStore.peek(scope.key)!.work;
    expect(work).toEqual([
      kind === "personal" ? { ...item, status: "cancelled", outcomeUnconfirmed: true } : item,
    ]);
    expect(
      f.readDb(
        (db) =>
          db
            .prepare(`SELECT count(*) AS count FROM managed_commands
      WHERE json_extract(evidence,'$.archivedQueueDiscard.itemId')=?`)
            .get(item.id)?.count,
      ),
    ).toBe(kind === "personal" ? 1 : 0);
    expect(f.frames).toEqual([]);
  },
);

const archiveBasis = [
  {
    name: "only missing the revision",
    revision: false,
    report: false,
    members: false,
    projection: false,
    archived: true,
  },
  {
    name: "only missing the original members",
    revision: true,
    report: true,
    members: false,
    projection: true,
    archived: true,
  },
  {
    name: "missing the revision and the original members",
    revision: false,
    report: true,
    members: false,
    projection: true,
    archived: true,
  },
  {
    name: "only missing the external projection",
    revision: true,
    report: true,
    members: true,
    projection: false,
    archived: false,
  },
] as const;

it.each(archiveBasis)(
  "classifies an activated draft $name before allowing explicit discard",
  async ({ revision, report, members, projection, archived }) => {
    const f = await fixture(report ? "members" : "ordinary");
    const queue = f.open("boot");
    const scope = queue.scope(sessionId)!;
    const item = queue.stateStore.peek(scope.key)!.work[0]!;
    seedSerialQueueFixture(queue.stateStore, scope.key, (state, database) => {
      const origin = item.originRequestId!;
      const projected = report
        ? database
            .prepare("SELECT report_ids FROM worker_report_messages WHERE session_id=?")
            .all(sessionId)
        : [];
      if (report) expect(projected.length).toBeGreaterThan(0);
      if (report && !projection)
        database.prepare("DELETE FROM worker_report_messages WHERE session_id=?").run(sessionId);
      if (members) state.work[0]!.workerReportIds = JSON.parse(String(projected[0]!.report_ids));
      if (revision) {
        const fingerprint = controlReceiptFingerprint(
          claudeCommandFingerprintInput({
            operation: "queue-add",
            sessionId,
            requestId: origin,
            deviceId: item.deviceId,
            expectedRevision: 7,
            experimentalEnabled: true,
            text: item.input,
            serialQueueTarget: scope.key,
          }),
        );
        database
          .prepare(`UPDATE managed_commands
          SET fingerprint=?, evidence=json_set(evidence,'$.expectedRevision',7) WHERE request_id=?`)
          .run(fingerprint, origin);
      }
    });
    const before = queue.stateStore.peek(scope.key)!.work[0]!;
    expect(
      f.readDb((db) => readAgyQueueArchive(db, [before], before, { ...scope, executionMode: mode }))
        ?.lifecycle,
    ).toBe(archived ? "archived" : undefined);
    const request = { requestId: randomUUID(), queuedSubmissionId: item.id };
    const reply = await f.control(queue, "queue-delete", request);
    expect(reply).toMatchObject({ accepted: archived });
    const reopened = f.open("after-discard");
    expect(await f.control(reopened, "queue-delete", request)).toEqual(reply);
    expect(reopened.stateStore.peek(scope.key)!.work).toEqual([
      archived ? { ...before, status: "cancelled", outcomeUnconfirmed: true } : before,
    ]);
    expect(f.frames).toEqual([]);
  },
);

it.each(["exactly one", "no proof", "duplicate proof", "wrong device", "wrong digest"] as const)(
  "reads a released discard after reopen with %s",
  async (shape) => {
    const f = await fixture("ordinary");
    const owner = f.open("boot");
    const scope = owner.scope(sessionId)!;
    const item = owner.stateStore.peek(scope.key)!.work[0]!;
    const request = { requestId: randomUUID(), queuedSubmissionId: item.id };
    const reply = await f.control(owner, "queue-delete", request);
    expect(reply).toMatchObject({ accepted: true, completed: true });
    seedSerialQueueFixture(owner.stateStore, scope.key, (_state, db) => {
      if (shape === "no proof")
        db.prepare("DELETE FROM managed_commands WHERE request_id=?").run(request.requestId);
      if (shape === "duplicate proof")
        db.prepare(`INSERT INTO managed_commands
        (request_id,session_id,fingerprint,phase,result,evidence,device_id,claim_version)
        SELECT ?,session_id,fingerprint,phase,result,evidence,device_id,claim_version
        FROM managed_commands WHERE request_id=?`).run(randomUUID(), request.requestId);
      if (shape === "wrong device")
        db.prepare("UPDATE managed_commands SET device_id='device-b' WHERE request_id=?").run(
          request.requestId,
        );
      if (shape === "wrong digest")
        db.prepare(`UPDATE managed_commands
        SET evidence=json_set(evidence,'$.archivedQueueDiscard.draftDigest',?) WHERE request_id=?`).run(
          "0".repeat(64),
          request.requestId,
        );
    });
    const reopened = f.open("next-boot");
    const work = reopened.stateStore.peek(scope.key)!.work;
    expect(work).toEqual([{ ...item, status: "cancelled", outcomeUnconfirmed: true }]);
    const archive = f.readDb((db) =>
      readAgyQueueArchive(db, work, work[0]!, { ...scope, executionMode: mode }),
    );
    expect(archive?.lifecycle).toBe(shape === "exactly one" ? "discarded" : undefined);
    expect(await reopened.scheduleList()).toEqual([]);
    expect(f.frames).toEqual([]);
  },
);

it.each([false, true])(
  "requires a previously activated old draft before local discard (%s)",
  async (initialize) => {
    const f = await fixture("ordinary");
    const queue = f.open("boot");
    const scope = queue.scope(sessionId)!;
    const item = queue.stateStore.peek(scope.key)!.work[0]!;
    const database = new DatabaseSync(managedLedgerPath(f.directory));
    try {
      database.exec("DROP TABLE provider_activation_work");
    } finally {
      database.close();
    }
    if (initialize) f.boot();
    const archived = f.readDb((db) =>
      readAgyQueueArchive(db, [item], item, { ...scope, executionMode: mode }),
    );
    expect(archived?.lifecycle).toBe(initialize ? "archived" : undefined);
    expect(await f.control(queue, "queue-delete", { queuedSubmissionId: item.id })).toMatchObject({
      accepted: initialize,
    });
    expect(queue.stateStore.peek(scope.key)!.work[0]).toEqual(
      initialize ? { ...item, status: "cancelled", outcomeUnconfirmed: true } : item,
    );
    expect(f.frames).toEqual([]);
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

const withdrawalBoot = "matrix-current";
type WithdrawalDisposition = "commit" | "read-only" | "conflicting-replay" | "rollback";
const withdrawalBootValues = [
  { name: "current", value: withdrawalBoot },
  { name: "old", value: "boot" },
  { name: "missing", value: undefined },
] as const;
const withdrawalBoots = withdrawalBootValues.flatMap((request) =>
  withdrawalBootValues.map((receipt) => ({
    boot: `${request.name} / ${receipt.name}`,
    requestBoot: request.value,
    receiptBoot: receipt.value,
    currentBoot: request.name === "current" && receipt.name !== "old",
  })),
);
const withdrawalEffects = ["ordinary", "archive"] as const;
const withdrawalTargets = [
  "exact",
  "unchanged",
  "missing",
  "wrong item",
  "incomplete effect",
  "changes pause",
  "changes sibling",
  "wrong settlement",
] as const;
const withdrawalAttempts = ["first", "replay", "retry"] as const;

const withdrawalShapes = withdrawalEffects.flatMap((effect) =>
  withdrawalBoots.flatMap((boots) =>
    withdrawalTargets.flatMap((targetShape) =>
      withdrawalAttempts.map((attempt) => ({ effect, ...boots, targetShape, attempt })),
    ),
  ),
);

function withdrawalDisposition({
  currentBoot,
  targetShape,
  attempt,
}: (typeof withdrawalShapes)[number]): WithdrawalDisposition {
  if (attempt === "replay") return targetShape === "missing" ? "conflicting-replay" : "read-only";
  return currentBoot && targetShape === "exact" ? "commit" : "rollback";
}

it.each(withdrawalShapes)(
  "queue withdrawal transaction: $effect / $boot / $targetShape / $attempt",
  async (shape) => {
    const { effect, requestBoot, receiptBoot, targetShape, attempt } = shape;
    const disposition = withdrawalDisposition(shape);
    const f = await fixture("ordinary");
    f.boot();
    const queue = f.open(withdrawalBoot);
    const scope = queue.scope(sessionId)!;
    const archive = queue.stateStore.peek(scope.key)!.work[0]!;
    if (effect === "ordinary")
      expect(
        await f.control(queue, "queue-add", { text: "Withdraw exactly this draft" }),
      ).toMatchObject({ accepted: true });
    expect(
      await f.control(queue, "queue-add", { text: "Keep the independent draft" }),
    ).toMatchObject({ accepted: true });
    const priorSettlements = Array.from({ length: 200 }, (_, index) => `older-settlement-${index}`);
    seedSerialQueueFixture(queue.stateStore, scope.key, (state) => {
      state.settledRequests = priorSettlements;
    });

    const read = () =>
      f.readDb((db) => ({
        queue: db
          .prepare("SELECT record FROM claude_host_states WHERE session_id=?")
          .get(scope.key),
        commands: db.prepare("SELECT * FROM managed_commands ORDER BY request_id").all(),
      }));
    const before = read();
    const queueBefore = f.open(withdrawalBoot).stateStore.peek(scope.key)!;
    expect(queueBefore.bootId).toBe(withdrawalBoot);
    expect(queueBefore.settledRequests).toEqual(priorSettlements);
    const target = effect === "archive" ? archive : queueBefore.work.at(-2)!;
    const sibling = queueBefore.work.at(-1)!;
    const targetOrigin = target.originRequestId!;
    expect(targetOrigin).toEqual(expect.any(String));
    expect(sibling).toMatchObject({ input: "Keep the independent draft" });
    const privateScope = { ...scope, executionMode: mode };
    const proof = () =>
      f.readDb((db) => readQueuePrivateEvidence(db, sibling, privateScope).status);
    expect(proof()).toBe("verified");

    const requestId = randomUUID();
    // Only the missing-target replay changes the logical request; boot is not part of its identity.
    const selectedId = targetShape === "missing" ? randomUUID() : target.id;
    const mutate =
      (shape: (typeof withdrawalTargets)[number]): HostQueueCommand[2] =>
      (state, db) => {
        if (shape === "missing") return {};
        const item = state.work.find(({ id }) => id === target.id)!;
        const other = state.work.find(({ id }) => id === sibling.id)!;
        if (effect === "ordinary")
          authorizeSerialQueueEdit(db, privateScope, state, item, { operation: "queue-delete" });
        if (shape === "unchanged") return {};
        const changed = shape === "wrong item" ? other : item;
        if (effect === "archive") {
          changed.status = "cancelled";
          if (shape !== "incomplete effect") changed.outcomeUnconfirmed = true;
        } else {
          state.work = state.work.filter(({ id }) => id !== changed.id);
          if (shape !== "incomplete effect") {
            state.settledRequests = [...state.settledRequests, changed.originRequestId!].slice(
              -200,
            );
          }
        }
        if (shape === "changes pause") state.paused = !state.paused;
        if (shape === "changes sibling") other.input = "Unrelated rewrite";
        if (shape === "wrong settlement")
          state.settledRequests = [...state.settledRequests, sibling.originRequestId!].slice(-200);
        return {};
      };
    const write = (
      queuedSubmissionId: string,
      requestBoot: string | undefined,
      receiptBoot: string | undefined,
      change: HostQueueCommand[2],
    ) => {
      const fields = { sessionId, expectedRevision: 7, queuedSubmissionId };
      return f.open(withdrawalBoot).stateStore.serialCommand(
        scope,
        {
          ...fields,
          operation: "queue-delete",
          serialQueueTarget: scope.key,
          experimentalEnabled: true,
          requestId,
          deviceId: target.deviceId,
          ...(requestBoot !== undefined && { runtimeBootId: requestBoot }),
          publicInputHash: managedActionInputHash("queue-delete", fields),
        },
        workspaceId,
        change,
        false,
        {
          sessionId,
          executionMode: mode,
          ...(receiptBoot !== undefined && { runtimeBootId: receiptBoot }),
          expectedRevision: 7,
        },
      );
    };
    const exact = () => write(target.id, withdrawalBoot, withdrawalBoot, mutate("exact"));
    const injectAbort: HostQueueCommand[2] = (state, db) => {
      const result = mutate(targetShape === "missing" ? "missing" : "exact")(state, db);
      db.exec(`CREATE TEMP TRIGGER matrix_abort_queue_update BEFORE UPDATE
        ON main.claude_host_states BEGIN SELECT RAISE(ABORT, 'matrix-queue-abort'); END`);
      return result;
    };
    let settled: ReturnType<typeof exact> | undefined;
    if (attempt === "replay") {
      settled = exact();
      expect(settled).toMatchObject({ accepted: true, completed: true });
    } else if (attempt === "retry") {
      expect(() => write(selectedId, withdrawalBoot, withdrawalBoot, injectAbort)).toThrow(
        targetShape === "missing"
          ? /control-outcome-unconfirmed|matrix-queue-abort/
          : "matrix-queue-abort",
      );
      expect(read()).toEqual(before);
    }
    const prior = read();
    const apply = vi.fn(mutate(targetShape));
    const submit = () => write(selectedId, requestBoot, receiptBoot, apply);
    switch (disposition) {
      case "read-only":
        expect(submit()).toEqual(settled);
        expect(apply).not.toHaveBeenCalled();
        expect(read()).toEqual(prior);
        break;
      case "conflicting-replay":
        expect(submit).toThrow("request-id-reused-with-different-input");
        expect(apply).not.toHaveBeenCalled();
        expect(read()).toEqual(prior);
        break;
      case "commit":
        settled = submit();
        expect(apply).toHaveBeenCalledTimes(1);
        break;
      case "rollback":
        expect(submit).toThrow(/control-outcome-unconfirmed|stale-or-disabled-control/);
        expect(read()).toEqual(prior);
        break;
    }

    if (settled) {
      expect(settled).toMatchObject({
        accepted: true,
        completed: true,
        runtimeBootId: withdrawalBoot,
      });
      const committed = read();
      const after = f.open(withdrawalBoot).stateStore.peek(scope.key)!;
      const expectedWork =
        effect === "archive"
          ? queueBefore.work.map((item) =>
              item.id === target.id
                ? { ...item, status: "cancelled", outcomeUnconfirmed: true }
                : item,
            )
          : queueBefore.work.filter(({ id }) => id !== target.id);
      expect(after).toEqual({
        ...queueBefore,
        revision: queueBefore.revision + 1,
        work: expectedWork,
        settledRequests:
          effect === "ordinary" ? [...priorSettlements.slice(1), targetOrigin] : priorSettlements,
      });
      const newReceipt = committed.commands.find(({ request_id }) => request_id === requestId);
      expect(newReceipt).toMatchObject({ phase: "resolved" });
      expect(JSON.parse(String(newReceipt?.result))).toEqual(settled);
      const evidence = JSON.parse(String(newReceipt?.evidence));
      if (effect === "archive")
        expect(evidence.archivedQueueDiscard).toEqual(archivedQueueDiscardProof(target));
      else expect(evidence.queueProofV1.kind).toBe("withdraw");
      const originRow = before.commands.find(({ request_id }) => request_id === targetOrigin)!;
      const afterOrigin = committed.commands.find(({ request_id }) => request_id === targetOrigin)!;
      if (effect === "archive") expect(afterOrigin).toEqual(originRow);
      else {
        expect(afterOrigin.result).toBe(originRow.result);
        expect(JSON.parse(String(afterOrigin.evidence)).queueTailV1.requestId).toBe(requestId);
      }
      expect(
        committed.commands.filter(
          ({ request_id }) => request_id !== requestId && request_id !== targetOrigin,
        ),
      ).toEqual(before.commands.filter(({ request_id }) => request_id !== targetOrigin));
    }
    expect(proof()).toBe("verified");
    expect(f.frames).toEqual([]);
  },
);

it("enumerates each scoped queue withdrawal transaction shape exactly once", () => {
  expect(withdrawalShapes).toHaveLength(432);
  expect({
    commit: withdrawalShapes.filter((shape) => withdrawalDisposition(shape) === "commit").length,
    replay: withdrawalShapes.filter((shape) => withdrawalDisposition(shape) === "read-only").length,
    conflict: withdrawalShapes.filter(
      (shape) => withdrawalDisposition(shape) === "conflicting-replay",
    ).length,
    rollback: withdrawalShapes.filter((shape) => withdrawalDisposition(shape) === "rollback")
      .length,
  }).toEqual({ commit: 8, replay: 126, conflict: 18, rollback: 280 });
  expect(
    new Set(
      withdrawalShapes.map(({ effect, boot, targetShape, attempt }) =>
        [effect, boot, targetShape, attempt].join("/"),
      ),
    ).size,
  ).toBe(432);
});

it.each(["archive", "ordinary"] as const)(
  "requires the current provider boot at final %s withdrawal commit before same-number retry",
  async (effect) => {
    const f = await fixture("ordinary");
    f.boot();
    let providerBoot = "provider-live";
    const bootId = "matrix-host";
    const queue = f.open(bootId, () => providerBoot);
    const scope = queue.scope(sessionId)!;
    if (effect === "ordinary") {
      expect(
        await f.control(queue, "queue-add", {
          text: "A current provider draft",
          runtimeBootId: providerBoot,
        }),
      ).toMatchObject({ accepted: true });
    }
    queue.stateStore.read(scope.key);
    const before = queue.stateStore.peek(scope.key)!;
    const target = before.work[effect === "archive" ? 0 : 1]!;
    const snapshot = () =>
      f.readDb((db) => ({
        record: db.prepare("SELECT record FROM claude_host_states").all(),
        receipts: db.prepare("SELECT * FROM managed_commands ORDER BY request_id").all(),
      }));
    const original = snapshot();
    const requestId = randomUUID();
    const callback = vi.fn<HostQueueCommand[2]>((state, db) => {
      const item = state.work.find(({ id }) => id === target.id)!;
      if (effect === "archive") {
        item.status = "cancelled";
        item.outcomeUnconfirmed = true;
      } else {
        authorizeSerialQueueEdit(db, { ...scope, executionMode: mode }, state, item, {
          operation: "queue-delete",
        });
        state.work.splice(state.work.indexOf(item), 1);
        state.settledRequests.push(item.originRequestId!);
      }
      if (callback.mock.calls.length === 1) providerBoot = "provider-replaced";
      return {};
    });
    const write = (currentBoot: string) => {
      const fields = { sessionId, expectedRevision: 7, queuedSubmissionId: target.id };
      return queue.stateStore.serialCommand(
        queue.scope(sessionId)!,
        {
          ...fields,
          operation: "queue-delete",
          requestId,
          deviceId: target.deviceId,
          runtimeBootId: currentBoot,
          serialQueueTarget: scope.key,
          experimentalEnabled: true,
          publicInputHash: managedActionInputHash("queue-delete", fields),
        },
        workspaceId,
        callback,
        false,
        { sessionId, executionMode: mode, runtimeBootId: currentBoot, expectedRevision: 7 },
      );
    };
    expect(() => write("provider-live")).toThrow(/control-outcome-unconfirmed|stale-or-disabled/);
    expect(snapshot()).toEqual(original);
    const result = write(providerBoot);
    expect(result).toMatchObject({ accepted: true, runtimeBootId: "provider-replaced" });
    const after = snapshot();
    expect(write("provider-live")).toEqual(result);
    expect(callback).toHaveBeenCalledTimes(2);
    expect(snapshot()).toEqual(after);
    expect(f.frames).toEqual([]);
  },
);

it.each(["archive", "ordinary"] as const)(
  "rechecks the provider boot after staging the %s withdrawal",
  async (effect) => {
    const f = await fixture("ordinary");
    f.boot();
    const queue = f.open(withdrawalBoot);
    const scope = queue.scope(sessionId)!;
    if (effect === "ordinary")
      expect(await f.control(queue, "queue-add", { text: "A staged draft" })).toMatchObject({
        accepted: true,
      });
    queue.stateStore.read(scope.key);
    const before = queue.stateStore.peek(scope.key)!;
    const itemId = before.work[effect === "archive" ? 0 : 1]!.id;
    const fields = { sessionId, expectedRevision: 7, queuedSubmissionId: itemId };
    const requestId = randomUUID();
    const boot = () => currentBoot;
    let currentBoot = withdrawalBoot;
    const db = openManagedLedger(f.directory)!;
    try {
      beginManagedLedgerWrite(db);
      const record = String(
        db.prepare("SELECT record FROM claude_host_states WHERE session_id=?").get(scope.key)
          ?.record,
      );
      const state: typeof before = JSON.parse(record);
      const ctx = beginQueueStoreCommit(db, scope.key, record, state, boot);
      const action = localHostQueueCommand(
        scope.key,
        withdrawalBoot,
        [
          {
            ...fields,
            operation: "queue-delete",
            requestId,
            deviceId: "device-a",
            runtimeBootId: withdrawalBoot,
            serialQueueTarget: scope.key,
            experimentalEnabled: true,
            publicInputHash: managedActionInputHash("queue-delete", fields),
          },
          workspaceId,
          (draft, database) => {
            const item = draft.work.find(({ id }) => id === itemId)!;
            if (effect === "archive") {
              item.status = "cancelled";
              item.outcomeUnconfirmed = true;
            } else {
              authorizeSerialQueueEdit(database, { ...scope, executionMode: mode }, draft, item, {
                operation: "queue-delete",
              });
              draft.work.splice(draft.work.indexOf(item), 1);
              draft.settledRequests.push(item.originRequestId!);
            }
            return {};
          },
          false,
          { sessionId, executionMode: mode, runtimeBootId: withdrawalBoot, expectedRevision: 7 },
        ],
        scope,
      );
      expect(action.apply(state, db, () => {})).toMatchObject({ accepted: true });
      ctx.stage(state, action.intent!());
      currentBoot = "replacement-after-stage";
      expect(() => ctx.commit()).toThrow(/control-outcome-unconfirmed|stale-or-disabled/);
    } finally {
      if (db.isTransaction) db.exec("ROLLBACK");
      db.close();
    }
    expect(queue.stateStore.peek(scope.key)).toEqual(before);
    expect(
      f.readDb((db) =>
        db.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(requestId),
      ),
    ).toBeUndefined();
    expect(f.frames).toEqual([]);
  },
);

it.each(["ignore", "rewrite", "roll back before stage", "restore after receipt"] as const)(
  "requires the committed private withdrawal tail even when the target delta is exact (%s)",
  async (fault) => {
    const f = await fixture("ordinary");
    f.boot();
    const queue = f.open(withdrawalBoot);
    const scope = queue.scope(sessionId)!;
    expect(
      await f.control(queue, "queue-add", { text: "A draft whose tail must land" }),
    ).toMatchObject({ accepted: true });
    const before = queue.stateStore.peek(scope.key)!;
    const item = before.work.at(-1)!;
    const origin = item.originRequestId!;
    const requestId = randomUUID();
    expect(
      f.readDb(
        (db) => readQueuePrivateEvidence(db, item, { ...scope, executionMode: mode }).status,
      ),
    ).toBe("verified");
    const commands = () =>
      f.readDb((db) => db.prepare("SELECT * FROM managed_commands ORDER BY request_id").all());
    const original = commands();
    const fields = { sessionId, expectedRevision: 7, queuedSubmissionId: item.id };
    const cmd = [
      {
        ...fields,
        operation: "queue-delete",
        requestId,
        deviceId: item.deviceId,
        runtimeBootId: withdrawalBoot,
        serialQueueTarget: scope.key,
        experimentalEnabled: true,
        publicInputHash: managedActionInputHash("queue-delete", fields),
      },
      workspaceId,
      ((state, db) => {
        const draft = state.work.find(({ id }) => id === item.id)!;
        authorizeSerialQueueEdit(db, { ...scope, executionMode: mode }, state, draft, {
          operation: "queue-delete",
        });
        state.work = state.work.filter(({ id }) => id !== item.id);
        state.settledRequests.push(origin);
        return {};
      }) satisfies HostQueueCommand[2],
      false,
      { sessionId, executionMode: mode, runtimeBootId: withdrawalBoot, expectedRevision: 7 },
    ] satisfies HostQueueCommand;

    const db = openManagedLedger(f.directory)!;
    try {
      beginManagedLedgerWrite(db);
      const record = String(
        db.prepare("SELECT record FROM claude_host_states WHERE session_id=?").get(scope.key)
          ?.record,
      );
      const state: typeof before = JSON.parse(record);
      const submitter = beginQueueStoreCommit(db, scope.key, record, state, () => withdrawalBoot);
      const command = localHostQueueCommand(scope.key, withdrawalBoot, cmd, scope);
      if (fault === "roll back before stage") db.exec("SAVEPOINT matrix_withdrawal_tail");
      else if (fault === "ignore")
        db.exec(`CREATE TEMP TRIGGER matrix_ignore_tail BEFORE UPDATE OF evidence ON main.managed_commands
          WHEN json_extract(NEW.evidence,'$.queueTailV1.requestId') IS NOT json_extract(OLD.evidence,'$.queueTailV1.requestId')
          BEGIN SELECT RAISE(IGNORE); END`);
      else if (fault === "rewrite")
        db.exec(`CREATE TEMP TRIGGER matrix_rewrite_tail AFTER UPDATE OF evidence ON main.managed_commands
          WHEN json_extract(NEW.evidence,'$.queueTailV1.requestId') IS NOT json_extract(OLD.evidence,'$.queueTailV1.requestId')
          BEGIN UPDATE managed_commands SET evidence=OLD.evidence WHERE request_id=NEW.request_id; END`);
      else {
        db.exec(
          "CREATE TEMP TABLE matrix_original_tail AS SELECT request_id,evidence FROM managed_commands",
        );
        db.exec(`CREATE TEMP TRIGGER matrix_rewrite_tail AFTER INSERT ON main.managed_commands
          WHEN json_extract(NEW.evidence,'$.queueProofV1.kind')='withdraw'
          BEGIN UPDATE managed_commands SET evidence=(
            SELECT evidence FROM matrix_original_tail WHERE request_id=managed_commands.request_id
          ) WHERE request_id=json_extract(NEW.evidence,'$.queueProofV1.originRequestId'); END`);
      }
      expect(() => {
        expect(command.apply(state, db, () => {})).toMatchObject({ accepted: true });
        if (fault === "roll back before stage") {
          db.exec("ROLLBACK TO matrix_withdrawal_tail");
          db.exec("RELEASE matrix_withdrawal_tail");
        }
        submitter.stage(state, command.intent!());
        submitter.commit();
      }).toThrow("control-outcome-unconfirmed");
      db.exec("COMMIT");
    } finally {
      if (db.isTransaction) db.exec("ROLLBACK");
      db.close();
    }
    expect(commands()).toEqual(original);
    expect(queue.stateStore.peek(scope.key)).toEqual(before);

    expect(queue.stateStore.serialCommand(scope, ...cmd)).toMatchObject({
      accepted: true,
      completed: true,
      requestId,
    });
    expect(queue.stateStore.peek(scope.key)?.work.some(({ id }) => id === item.id)).toBe(false);
    const after = commands();
    expect(
      JSON.parse(String(after.find(({ request_id }) => request_id === origin)?.evidence)),
    ).toMatchObject({ queueTailV1: { requestId } });
    expect(queue.stateStore.serialCommand(scope, ...cmd)).toMatchObject({
      accepted: true,
      requestId,
    });
    expect(commands()).toEqual(after);
    expect(f.frames).toEqual([]);
  },
);

it.each(["archive", "ordinary"] as const)(
  "does not leave a queue write when the caller catches failed %s receipt insertion",
  async (effect) => {
    const f = await fixture("ordinary");
    f.boot();
    const queue = f.open(withdrawalBoot);
    const scope = queue.scope(sessionId)!;
    if (effect === "ordinary")
      expect(
        await f.control(queue, "queue-add", { text: "Draft before caught fault" }),
      ).toMatchObject({ accepted: true });
    queue.stateStore.read(scope.key);
    const before = queue.stateStore.peek(scope.key)!;
    const target = before.work[effect === "archive" ? 0 : 1]!;
    const requestId = randomUUID();
    const envelope = { sessionId, expectedRevision: 7, queuedSubmissionId: target.id };
    const request = {
      ...envelope,
      operation: "queue-delete",
      requestId,
      deviceId: target.deviceId,
      runtimeBootId: withdrawalBoot,
      serialQueueTarget: scope.key,
      experimentalEnabled: true,
      publicInputHash: managedActionInputHash("queue-delete", envelope),
    };
    const receipt = {
      sessionId,
      executionMode: mode,
      runtimeBootId: withdrawalBoot,
      expectedRevision: 7,
    };
    const callback: HostQueueCommand[2] = (state, db) => {
      const draft = state.work.find(({ id }) => id === target.id)!;
      if (effect === "archive") {
        draft.status = "cancelled";
        draft.outcomeUnconfirmed = true;
      } else {
        authorizeSerialQueueEdit(db, { ...scope, executionMode: mode }, state, draft, request);
        state.work = state.work.filter(({ id }) => id !== draft.id);
        state.settledRequests.push(draft.originRequestId!);
      }
      return {};
    };
    const snapshot = (db: DatabaseSync) => ({
      record: db.prepare("SELECT record FROM claude_host_states WHERE session_id=?").get(scope.key),
      receipts: db.prepare("SELECT * FROM managed_commands ORDER BY request_id").all(),
    });
    const original = f.readDb(snapshot);
    const db = openManagedLedger(f.directory)!;
    try {
      beginManagedLedgerWrite(db);
      const record = String(snapshot(db).record?.record);
      const state: typeof before = JSON.parse(record);
      const submitter = beginQueueStoreCommit(db, scope.key, record, state, () => withdrawalBoot);
      const command = localHostQueueCommand(
        scope.key,
        withdrawalBoot,
        [request, workspaceId, callback, false, receipt],
        scope,
      );
      expect(command.apply(state, db, () => {})).toMatchObject({ accepted: true });
      submitter.stage(state, command.intent!());
      db.exec(`CREATE TEMP TRIGGER matrix_caught_receipt_abort AFTER INSERT ON main.managed_commands
        WHEN NEW.request_id = '${requestId}' BEGIN SELECT RAISE(ABORT, 'matrix-receipt-abort'); END`);
      expect(() => submitter.commit()).toThrow("matrix-receipt-abort");
      expect(snapshot(db)).toEqual(original);
      db.exec("COMMIT");
    } finally {
      if (db.isTransaction) db.exec("ROLLBACK");
      db.close();
    }
    expect(f.readDb(snapshot)).toEqual(original);
    const accepted = queue.stateStore.serialCommand(
      scope,
      request,
      workspaceId,
      callback,
      false,
      receipt,
    );
    expect(accepted).toMatchObject({ accepted: true, completed: true });
    const final = f.readDb(snapshot);
    expect(final).not.toEqual(original);
    expect(
      queue.stateStore.serialCommand(scope, request, workspaceId, callback, false, receipt),
    ).toEqual(accepted);
    expect(f.readDb(snapshot)).toEqual(final);
    expect(f.frames).toEqual([]);
  },
);

const settlementPermits = ["live", "rolled back", "earlier transaction"] as const;
const settlementDeltas = [
  "exact",
  "unchanged",
  "missing item",
  "wrong item",
  "other origin",
  "omits origin",
  "adds pause",
] as const;
const settlementAttempts = ["first", "reuse committed", "retry rolled back"] as const;

const settlementShapes = settlementPermits.flatMap((permit) =>
  settlementDeltas.flatMap((delta) =>
    settlementAttempts.map((attempt) => ({ permit, delta, attempt })),
  ),
);

it.each(settlementShapes)(
  "scheduled settlement transaction: $permit / $delta / $attempt",
  async ({ permit, delta, attempt }) => {
    const f = await fixture("ordinary");
    f.boot();
    const queue = f.open(withdrawalBoot);
    const scope = queue.scope(sessionId)!;
    for (const text of ["Scheduled text", "Independent sibling"]) {
      expect(await f.control(queue, "queue-add", { text })).toMatchObject({ accepted: true });
    }
    expect(await f.control(queue, "queue-resume")).toMatchObject({ accepted: true });
    const [schedule] = await queue.scheduleList();
    const head = schedule!.next!;
    const command = {
      itemId: head.itemId,
      requestId: head.requestId,
      deviceId: head.deviceId,
      sessionId,
      runtimeBootId: queue.bootId,
      expectedRevision: schedule!.revision,
    };
    const prepare = await queue.schedule({ ...command, operation: "schedule-prepare" });
    const directed = vi.spyOn(queue.stateStore, "settleSerialDispatch");
    let observed: SerialSettlement | undefined;
    directed.mockImplementationOnce((input) => {
      observed = input;
      // Stop just after the real dispatch and durable receipt, before any final state change.
      throw new Error("matrix-injected-before-settlement");
    });
    await expect(
      queue.schedule({ ...command, operation: "schedule-dispatch", permitId: prepare.permitId }),
    ).rejects.toThrow("matrix-injected-before-settlement");
    directed.mockRestore();
    expect(f.frames).toEqual(["Scheduled text"]);
    expect(observed).toBeDefined();

    const raw = () =>
      f.readDb((db) => ({
        queue: db
          .prepare("SELECT record FROM claude_host_states WHERE session_id=?")
          .get(scope.key),
        commands: db.prepare("SELECT * FROM managed_commands ORDER BY request_id").all(),
      }));
    const before = raw();
    const queueBefore = queue.stateStore.peek(scope.key)!;
    const target = queueBefore.work.find(({ id }) => id === head.itemId)!;
    const sibling = queueBefore.work.at(-1)!;
    expect(target).toMatchObject({ status: "dispatched", input: "Scheduled text" });
    const durable = before.commands.find(({ request_id }) => request_id === head.requestId);
    expect(durable?.phase).toBe("resolved");
    expect(JSON.parse(String(durable?.result))).toMatchObject({ accepted: true });

    const db = openManagedLedger(f.directory)!;
    function commit(): ReturnType<typeof beginQueueStoreCommit> {
      const row = db
        .prepare("SELECT record FROM claude_host_states WHERE session_id=?")
        .get(scope.key);
      const record = String(row?.record);
      return beginQueueStoreCommit(db, scope.key, record, JSON.parse(record));
    }
    function prepareProof() {
      const observation = adjudicateSerialSettlement(structuredClone(queueBefore), db, observed!);
      expect(observation.verdict).toBe("accepted");
      expect(observation.proof).toBeDefined();
      return observation.proof!;
    }
    function expectNoNewProof() {
      // The durable row is already settled even when a caller supplies the old draft.
      expect(adjudicateSerialSettlement(structuredClone(queueBefore), db, observed!)).toMatchObject(
        {
          verdict: "superseded",
          proof: undefined,
        },
      );
    }
    const settled = {
      ...queueBefore,
      revision: queueBefore.revision + 1,
      work: queueBefore.work.map((item) =>
        item.id === target.id ? { ...item, status: "succeeded" as const, input: "" } : item,
      ),
      settledRequests: [...queueBefore.settledRequests, target.originRequestId!],
    };
    const apply = (
      ctx: ReturnType<typeof beginQueueStoreCommit>,
      proof: ReturnType<typeof prepareProof>,
      shape: (typeof settlementDeltas)[number],
    ) => {
      const after = structuredClone(settled);
      switch (shape) {
        case "unchanged":
          after.work = structuredClone(queueBefore.work);
          after.settledRequests = queueBefore.settledRequests;
          break;
        case "missing item":
          after.work = after.work.filter(({ id }) => id !== target.id);
          break;
        case "wrong item":
          after.work.find(({ id }) => id === sibling.id)!.input = "Not authorized";
          break;
        case "other origin":
          after.settledRequests = [...queueBefore.settledRequests, sibling.originRequestId!];
          break;
        case "omits origin":
          after.settledRequests = queueBefore.settledRequests;
          break;
        case "adds pause":
          after.paused = true;
          break;
      }
      ctx.stage(after, { action: "settle", itemId: target.id, proof });
      return ctx.commit();
    };

    try {
      if (attempt === "reuse committed") {
        beginManagedLedgerWrite(db);
        const ctx = commit();
        const proof = prepareProof();
        expect(apply(ctx, proof, "exact")).toBe(true);
        db.exec("COMMIT");
        const committed = raw();
        beginManagedLedgerWrite(db);
        const stale = proof;
        if (permit === "rolled back") {
          db.exec("SAVEPOINT duplicate_settlement_matrix");
          expectNoNewProof();
          db.exec("ROLLBACK TO duplicate_settlement_matrix");
          db.exec("RELEASE duplicate_settlement_matrix");
        } else if (permit === "earlier transaction") {
          expectNoNewProof();
          db.exec("ROLLBACK");
          beginManagedLedgerWrite(db);
        }
        expect(() => apply(commit(), stale, delta)).toThrow(/permit|control-outcome/);
        db.exec("ROLLBACK");
        expect(raw()).toEqual(committed);
        // A new production observation can also find the old attempt superseded without writing.
        expect(queue.stateStore.settleSerialDispatch(observed!).verdict).toBe("superseded");
        expect(raw()).toEqual(committed);
        expect(queue.stateStore.peek(scope.key)).toEqual(settled);
      } else {
        if (attempt === "retry rolled back") {
          beginManagedLedgerWrite(db);
          expect(apply(commit(), prepareProof(), "exact")).toBe(true);
          db.exec("ROLLBACK");
          expect(raw()).toEqual(before);
        }

        beginManagedLedgerWrite(db);
        let ctx = commit();
        if (permit === "rolled back") db.exec("SAVEPOINT settlement_matrix");
        const proof = prepareProof();
        if (permit === "rolled back") {
          db.exec("ROLLBACK TO settlement_matrix");
          db.exec("RELEASE settlement_matrix");
        } else if (permit === "earlier transaction") {
          db.exec("ROLLBACK");
          beginManagedLedgerWrite(db);
          ctx = commit();
        }
        if (permit === "live" && delta === "exact") {
          expect(apply(ctx, proof, delta)).toBe(true);
          db.exec("COMMIT");
          expect(queue.stateStore.peek(scope.key)).toEqual(settled);
        } else {
          expect(() => apply(ctx, proof, delta)).toThrow(/permit|control-outcome/);
          db.exec("ROLLBACK");
          expect(raw()).toEqual(before);
        }
      }
      expect(raw().commands).toEqual(before.commands);
      expect(f.frames).toEqual(["Scheduled text"]);
    } finally {
      if (db.isTransaction) db.exec("ROLLBACK");
      db.close();
    }
  },
);

it("enumerates each scheduler settlement transaction shape exactly once", () => {
  expect(settlementShapes).toHaveLength(63);
  expect(
    new Set(
      settlementShapes.map(({ permit, delta, attempt }) => [permit, delta, attempt].join("/")),
    ).size,
  ).toBe(63);
});

it.each(
  (["ordinary", "mixed"] as const).flatMap((kind) =>
    (["success", "caught storage error", "outer rollback"] as const).map((outcome) => ({
      kind,
      outcome,
    })),
  ),
)(
  "commits $kind activation markers with queue state through $outcome",
  async ({ kind, outcome }) => {
    const f = await fixture(kind);
    const scope = f.open("boot").scope(sessionId)!;
    const observe = () =>
      f.readDb((db) => ({
        queue: db.prepare("SELECT record FROM claude_host_states WHERE session_id=?").get(scope.key)
          ?.record,
        activation: db
          .prepare("SELECT * FROM provider_activation_work ORDER BY kind, owner, item")
          .all(),
        commands: db.prepare("SELECT * FROM managed_commands ORDER BY request_id").all(),
      }));
    const database = openManagedLedger(f.directory, true)!;
    try {
      database.exec(activationWorkTable);
      database
        .prepare("DELETE FROM provider_activation_work WHERE kind='queue' AND owner=?")
        .run(scope.key);
      const before = observe();
      beginManagedLedgerWrite(database);
      const park = () =>
        parkProviderWork(
          database,
          agent,
          (id) => (id === sessionId ? { agent, title: null, workspace_id: workspaceId } : null),
          true,
        );
      if (outcome === "caught storage error") {
        database.exec(`CREATE TEMP TRIGGER q16_activation_error AFTER UPDATE ON main.claude_host_states
        BEGIN SELECT RAISE(FAIL, 'injected activation storage failure'); END`);
        expect(park).toThrow("injected activation storage failure");
      } else park();
      database.exec(outcome === "outer rollback" ? "ROLLBACK" : "COMMIT");
      const after = observe();
      if (outcome === "success") {
        expect(after.activation.length).toBeGreaterThan(before.activation.length);
        expect(JSON.parse(String(after.queue))).toMatchObject({ paused: true });
      } else {
        expect(after).toEqual(before);
      }
      f.boot();
      const reopened = observe();
      expect(reopened.activation.length).toBeGreaterThan(before.activation.length);
      expect(JSON.parse(String(reopened.queue))).toMatchObject({ paused: true });
      f.boot();
      expect(observe()).toEqual(reopened);
      expect(f.frames).toEqual([]);
    } finally {
      if (database.isTransaction) database.exec("ROLLBACK");
      database.close();
    }
  },
);
