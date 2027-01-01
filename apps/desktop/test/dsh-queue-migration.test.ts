import { seedSerialQueueFixture } from "./fixtures/seed-serial-queue-fixture";
// @vitest-environment node
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaudeHostStateStore } from "../../../packages/backend/src/agents/claude/claude-host-state";
import { readControlReceipt } from "../../../packages/backend/src/control-receipt";
import {
  LeadRegistry,
  defaultLeadScope,
} from "../../../packages/backend/src/orchestration-registry";
import { SerialSessionQueue } from "../../../packages/backend/src/sessions/serial-session-queue";
import { serialQueueKey } from "../../../packages/backend/src/sessions/serial-queue-requests";
import { dshQueueDispatchAnchor } from "../../../packages/backend/src/sessions/dsh-queue-origin";
import { DshIdleAdmission } from "../../../packages/backend/src/agents/dsh/dsh-idle-admission";
import {
  claudeCommandFingerprintInput,
  controlReceiptFingerprint,
} from "../../../packages/backend/src/sessions/control-fingerprint";
import { acceptScheduledFixture } from "./fixtures/persist-scheduled-claim";
import { queuedSendRequest } from "../../../packages/backend/src/sessions/serial-queue-dispatch";
import { serialPersonalQueueIsVerified } from "../../../packages/backend/src/sessions/personal-queue-attempt-facts";
import {
  serialQueuePrefix,
  withdrawWorkerQueue,
} from "../../../packages/backend/src/sessions/worker-queue-withdrawal";
import { unconfirmedQueuePause } from "../../../packages/backend/src/agents/claude/claude-schedule-recovery";
import {
  DshQueueMigration,
  migrateDshQueue,
  type DshQueueMigrationCopy,
  type DshQueueMigrationScope,
} from "../../../packages/backend/src/agents/dsh/dsh-queue-migration";
import {
  claimManagedCommand,
  dispatchManagedCommand,
  finishManagedCommand,
  observeManagedCommandResolutions,
  openManagedLedger,
} from "../../../packages/backend/src/managed-ledger";
import {
  checkQueueMigration,
  cutQueueMigration,
  readQueueMigration,
  supportsQueueMigration,
} from "../../../packages/dsh-bridge-plugin/queue-migration.js";

vi.mock("node:crypto", async (load) => {
  const crypto = await load<typeof import("node:crypto")>();
  return { ...crypto, randomUUID: vi.fn(crypto.randomUUID) };
});

const owned = (requestId: string, text = requestId) => ({
  id: `inbox-${requestId}`,
  source: { kind: "user", rpcId: requestId },
  content: [{ type: "text", text }] as unknown[],
});

type Item = ReturnType<typeof owned>;
type NativeEvent = { seq: number; type: string; data: Record<string, unknown> };

function signCopy(copy: Omit<DshQueueMigrationCopy, "signature">): DshQueueMigrationCopy {
  const { id, requestId, content } = copy;
  const signature = createHash("sha256")
    .update(JSON.stringify([id, requestId, ...content]))
    .digest("hex");
  return { ...copy, signature };
}

function finishCut(
  migration: DshQueueMigration,
  target: DshQueueMigrationScope,
  copy: DshQueueMigrationCopy,
  cutCursor: number,
) {
  const claim = migration.claimCut(target, copy);
  expect(claim).not.toBe(false);
  if (!claim) throw new Error("Could not claim the fixture copy");
  return (cursor = cutCursor) => migration.finishCut(target, claim, cursor);
}

function fixture(nextTurn: Item[] = [owned("ours")]) {
  const header = { id: "session", cwd: "/test" };
  const events: NativeEvent[] = [];
  let durable: NativeEvent[] = [];
  let generation = "connected";
  const agent = {
    id: header.id,
    status: "running",
    inbox: { nextTurn, nextStep: [] as Item[] },
    session: {
      header,
      get seq() {
        return events.length;
      },
      eventAt: (sequence: number) => events[sequence],
    },
  };
  const updateQueue = vi.fn(({ itemId }: { itemId: string }) => {
    const position = nextTurn.findIndex((item) => item.id === itemId);
    if (position < 0) throw new Error("missing queued item");
    nextTurn.splice(position, 1);
    events.push({ seq: events.length, type: "agent/inbox/spliced", data: { outcome: "canceled" } });
    return Promise.resolve({ accepted: true });
  });
  const markDurable = () => {
    durable = structuredClone(events);
  };
  const flush = vi.fn(async () => markDurable());
  const services = {
    agents: new Map([[header.id, agent]]),
    sessionController: { updateQueue },
    sessionPersistence: {
      flush,
      open: async () => ({
        header,
        read: async (sequence: number, limit: number) => ({
          events: durable.slice(sequence, sequence + limit),
        }),
        close: async () => {},
      }),
    },
  };
  const service = (name: keyof typeof services) => services[name];
  const list = (requestIds = ["ours"]) =>
    readQueueMigration(service, { sessionId: header.id, requestIds });
  const cut = (item = list()![0], connection = generation) =>
    cutQueueMigration(
      service,
      { sessionId: header.id, item, generation: connection },
      () => generation,
    );
  const check = (requestId: string, cursor = 0) =>
    checkQueueMigration(service, { sessionId: header.id, requestId, cursor });
  return {
    service,
    agent,
    list,
    cut,
    check,
    events,
    updateQueue,
    flush,
    markDurable,
    reconnect: () => {
      generation = "reconnected";
    },
  };
}

describe("DSH native queue migration", () => {
  it("reads only unique requested next-turn inputs and preserves native order and attachment references", () => {
    const ours = owned("ours");
    const attachment = {
      attachmentId: "sha256:" + "a".repeat(64),
      mediaType: "image/png",
      size: 12,
    };
    ours.content.push({ type: "image", attachment });
    const later = owned("later");
    const f = fixture([owned("native"), ours, owned("duplicate"), later, owned("duplicate")]);
    f.agent.inbox.nextStep.push(owned("steer"));
    expect(supportsQueueMigration(f.service, "0.2.3-alpha.3")).toBe(true);
    expect(supportsQueueMigration(f.service, "0.2.3-alpha.4")).toBe(false);
    expect(f.list(["later", "ours", "duplicate", "steer"])).toMatchObject([
      { requestId: "ours", position: 1, content: ours.content },
      { requestId: "later", position: 3, content: later.content },
    ]);
    expect(f.updateQueue).not.toHaveBeenCalled();
  });

  it("keeps the original if the entry changes or the connection is replaced after the copy", async () => {
    const f = fixture();
    const copy = f.list()![0];
    f.agent.inbox.nextTurn[0]!.content = [{ type: "text", text: "edited after copy" }];
    expect(await f.cut(copy)).toEqual({ status: "changed" });
    const updated = f.list()![0];
    expect(updated.signature).not.toBe(copy.signature);
    f.reconnect();
    expect(await f.cut(updated, "connected")).toEqual({ status: "unavailable" });
    expect(f.updateQueue).not.toHaveBeenCalled();
  });

  it("cuts while running but waits for the exact durable cancellation before confirming", async () => {
    const f = fixture([owned("native"), owned("ours"), owned("later")]);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    f.flush.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      f.markDurable();
    });
    const cut = f.cut();
    let confirmed = false;
    void cut.then(() => {
      confirmed = true;
    });
    await entered.promise;
    expect(confirmed).toBe(false);
    expect(f.agent.inbox.nextTurn.map(({ id }) => id)).toEqual(["inbox-native", "inbox-later"]);
    release.resolve();
    expect(await cut).toEqual({ status: "removed", cursor: 1 });
  });

  it("reports unknown for a cancellation that was visible in memory but did not survive a flush", async () => {
    const f = fixture();
    f.flush.mockResolvedValueOnce(undefined);
    expect(await f.cut()).toEqual({ status: "unknown" });
    expect(f.updateQueue).toHaveBeenCalledOnce();
  });

  it("recovers a cancellation even if the native controller reports a listener error", async () => {
    const f = fixture();
    const original = f.updateQueue.getMockImplementation()!;
    f.updateQueue.mockImplementationOnce((request) => {
      void original(request);
      throw new Error("native event listener failed after cancellation");
    });
    expect(await f.cut()).toEqual({ status: "removed", cursor: 1 });
  });

  it("keeps the claim window unknown and recognizes the original request when it becomes a user line", async () => {
    const f = fixture();
    const copy = f.list()![0];
    const claimed = f.agent.inbox.nextTurn.shift()!;
    expect(await f.cut(copy)).toEqual({ status: "missing" });
    expect(f.check(copy.requestId, copy.cursor)).toBe("unknown");
    f.events.push({ seq: 0, type: "user/message", data: claimed });
    expect(f.check(copy.requestId, copy.cursor)).toBe("consumed");
    expect(f.updateQueue).not.toHaveBeenCalled();
  });
});

describe("DSH queue migration journal", () => {
  const fixtures: string[] = [];
  afterEach(() => {
    vi.mocked(randomUUID).mockReset();
    for (const root of fixtures.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function journal(
    content: DshQueueMigrationCopy["content"] = [{ type: "text", text: "queued work" }],
  ) {
    const root = mkdtempSync(path.join(tmpdir(), "agentkib-dsh-queue-migration-"));
    fixtures.push(root);
    const target = {
      sessionId: "session",
      nativeId: "native",
      workspaceId: "workspace",
      key: serialQueueKey("session", {
        agent: "deepseek-harness",
        workspaceId: "workspace",
        nativeId: "native",
      }),
    };
    const copy = signCopy({
      id: "queue-native",
      requestId: randomUUID(),
      cursor: 3,
      position: 0,
      content,
    });
    let now = 1_000;
    const clock = () => now;
    const store = new ClaudeHostStateStore(root, "before", { requireQueueConfirmation: true });
    const migration = new DshQueueMigration(store, clock);
    const admit = (
      overrides: Record<string, unknown> = {},
      outcomes = "accepted",
      requestId = copy.requestId,
      itemId?: string,
    ) => {
      claimManagedCommand(root, requestId, target.sessionId, "fingerprint", "device-a", {
        operation: "queue-add",
        executionMode: "dsh-follower",
        nativeId: target.nativeId,
        workspaceId: target.workspaceId,
        ...overrides,
      });
      dispatchManagedCommand(root, requestId);
      finishManagedCommand(root, requestId, {
        accepted: outcomes === "accepted",
        controlOutcome: outcomes,
        ...(itemId && { queuedSubmission: { id: itemId } }),
      });
    };
    const restart = () => {
      const reopened = new ClaudeHostStateStore(root, "after", { requireQueueConfirmation: true });
      return { reopened, journal: new DshQueueMigration(reopened, clock) };
    };
    return {
      root,
      target,
      copy,
      store,
      migration,
      admit,
      restart,
      advance: (ms: number) => {
        now += ms;
      },
    };
  }

  it.each([
    [{ operation: "send" }, "accepted"],
    [{ workspaceId: "other" }, "accepted"],
    [{ nativeId: "other" }, "accepted"],
    [{}, "not-dispatched"],
  ] as const)(
    "requires the original scoped queue admission %j with outcome %s",
    (evidence, outcome) => {
      const f = journal();
      f.admit(evidence, outcome);
      expect(f.migration.prepare(f.target, f.copy)).toBeNull();
      expect(f.migration.claimCut(f.target, f.copy)).toBe(false);
      expect(f.store.peek(f.target.key)?.work ?? []).toEqual([]);
    },
  );

  it("commits the copy before cutting and publishes a proven cut only once across restart", () => {
    const f = journal();
    f.admit();
    expect(f.migration.prepare(f.target, f.copy)).toBe("copied");
    expect(f.store.peek(f.target.key)?.work ?? []).toEqual([]);
    const { reopened, journal: next } = f.restart();
    expect(next.read(f.target, f.copy.requestId)).toMatchObject({ phase: "copied", copy: f.copy });
    const finish = finishCut(next, f.target, f.copy, 4);
    expect(finish(3)).toBe(false);
    expect(finish()).toBe(true);
    expect(finish()).toBe(true);
    expect(reopened.peek(f.target.key)?.work).toMatchObject([
      { originRequestId: f.copy.requestId, originDeviceId: "device-a", input: f.copy.content },
    ]);
    expect(next.read(f.target, f.copy.requestId)).toMatchObject({ phase: "reclaimed", copy: null });
    expect(next.prepare(f.target, f.copy)).toBe("recut");
  });

  it.each(["root", "tail", "state"] as const)(
    "rolls back the migration root and custody when the %s write fails",
    (write) => {
      const f = journal();
      f.admit();
      expect(f.migration.prepare(f.target, f.copy)).toBe("copied");
      const finish = finishCut(f.migration, f.target, f.copy, 4);
      const readOrigin = () => {
        const db = openManagedLedger(f.root)!;
        try {
          return db
            .prepare("SELECT * FROM managed_commands WHERE request_id=?")
            .get(f.copy.requestId);
        } finally {
          db.close();
        }
      };
      const original = readOrigin();
      const db = openManagedLedger(f.root)!;
      try {
        // Install a persistent test trigger so the real migration transaction sees the failure.
        const target = write === "state" ? "claude_host_states" : "managed_commands";
        const condition =
          write === "state"
            ? "json_array_length(NEW.record,'$.work') > 0"
            : `json_type(NEW.evidence,'$.queue${write === "root" ? "Proof" : "Tail"}V1') IS NOT NULL`;
        db.exec(`CREATE TRIGGER deny_migration_update BEFORE UPDATE ON ${target}
          WHEN ${condition} BEGIN SELECT RAISE(ABORT,'fixture write blocked'); END;`);
      } finally {
        db.close();
      }
      expect(() => finish()).toThrow("fixture write blocked");
      expect(readOrigin()).toEqual(original);
      const first = f.restart();
      expect(first.reopened.peek(f.target.key)?.work ?? []).toEqual([]);
      expect(first.journal.read(f.target, f.copy.requestId)).toMatchObject({
        phase: "cutting",
        cutCursor: null,
        copy: f.copy,
      });
      const retry = openManagedLedger(f.root)!;
      try {
        retry.exec("DROP TRIGGER deny_migration_update");
      } finally {
        retry.close();
      }
      expect(finish()).toBe(true);
      const next = f.restart();
      expect(next.reopened.peek(f.target.key)?.work).toMatchObject([{ input: f.copy.content }]);
      const settled = readOrigin();
      expect(settled).toMatchObject({ phase: original?.phase, result: original?.result });
      expect(JSON.parse(String(settled?.evidence))).toMatchObject({
        queueProofV1: expect.any(Object),
        queueTailV1: expect.any(Object),
      });
    },
  );

  it("keeps a migration root when the original native admission receipt arrives late", () => {
    const f = journal();
    const requestId = f.copy.requestId;
    claimManagedCommand(f.root, requestId, f.target.sessionId, "fingerprint", "device-a", {
      operation: "queue-add",
      executionMode: "dsh-follower",
      nativeId: f.target.nativeId,
      workspaceId: f.target.workspaceId,
    });
    dispatchManagedCommand(f.root, requestId);
    expect(f.migration.prepare(f.target, f.copy)).toBe("copied");
    expect(finishCut(f.migration, f.target, f.copy, 4)()).toBe(true);
    const db = openManagedLedger(f.root)!;
    const original = () =>
      db
        .prepare("SELECT phase,result,evidence FROM managed_commands WHERE request_id=?")
        .get(requestId);
    try {
      const before = original();
      expect(before).toMatchObject({ phase: "dispatched", result: null });
      expect(JSON.parse(String(before?.evidence))).toMatchObject({
        queueProofV1: expect.any(Object),
        queueTailV1: expect.any(Object),
      });
      finishManagedCommand(f.root, requestId, {
        accepted: true,
        controlOutcome: "accepted",
        queuedSubmission: { id: f.copy.id },
      });
      expect(original()).toMatchObject({ phase: "resolved", evidence: before?.evidence });
      expect(f.restart().journal.reclaimed(f.target)).toBe(true);
    } finally {
      db.close();
    }
  });

  it.each([false, true])(
    "requires independent legacy DSH proof even when the old item has been restored (%s)",
    (replayed) => {
      const f = journal();
      f.admit();
      expect(f.migration.prepare(f.target, f.copy)).toBe("copied");
      expect(finishCut(f.migration, f.target, f.copy, 4)()).toBe(true);
      // Shape emitted by the released v4 writer, before the constructive proof applies.
      seedSerialQueueFixture(f.store, f.target.key, (state, db) => {
        const item = state.work[0]!;
        item.requestId = randomUUID();
        db.prepare(`UPDATE managed_commands SET evidence=json_remove(evidence,'$.queueProofV1','$.queueTailV1')
          WHERE request_id=?`).run(f.copy.requestId);
        if (replayed) {
          const requestId = randomUUID();
          db.prepare(`INSERT INTO managed_commands
            (request_id,session_id,fingerprint,phase,result,device_id,evidence,claim_version)
            VALUES (?,?,?,'resolved',?,'device-a',json_object('operation','queue-update'),1)`).run(
            requestId,
            f.target.sessionId,
            "historical",
            JSON.stringify({
              accepted: true,
              queuedSubmission: { id: item.id, requestId: item.requestId },
            }),
          );
        }
      });
      const next = f.restart();
      expect(next.journal.reclaimed(f.target)).toBe(!replayed);
      expect(next.reopened.peek(f.target.key)?.work).toMatchObject([{ input: f.copy.content }]);
    },
  );

  it("does not reserve a migration item under the original command number", () => {
    const f = journal();
    f.admit();
    vi.mocked(randomUUID).mockReturnValueOnce(f.copy.requestId);

    expect(f.migration.prepare(f.target, f.copy)).toBeNull();
    expect(f.migration.read(f.target, f.copy.requestId)).toBeNull();
    expect(f.migration.claimCut(f.target, f.copy)).toBe(false);
    expect(f.store.peek(f.target.key)?.work ?? []).toEqual([]);
    expect(f.migration.prepare(f.target, f.copy)).toBe("copied");
  });

  it.each(["own reclaimed row", "missing journal", "peer reservation"] as const)(
    "retains migrated admission ownership from the %s",
    (shape) => {
      const f = journal();
      f.admit();
      expect(f.migration.prepare(f.target, f.copy)).toBe("copied");
      expect(finishCut(f.migration, f.target, f.copy, 4)()).toBe(true);
      const { reopened } = f.restart();
      seedSerialQueueFixture(reopened, f.target.key, (state, db) => {
        if (shape === "missing journal")
          db.prepare("DELETE FROM dsh_queue_migrations WHERE scope=?").run(f.target.key);
        if (shape === "peer reservation") {
          const peerOrigin = randomUUID();
          db.prepare(`INSERT INTO dsh_queue_migrations
            SELECT ?, ?, json_set(record, '$.requestId', ?, '$.phase', 'copied')
            FROM dsh_queue_migrations WHERE scope=?`).run(
            `${serialQueuePrefix}peer:${"a".repeat(64)}`,
            peerOrigin,
            peerOrigin,
            f.target.key,
          );
        }
        expect(
          serialPersonalQueueIsVerified(db, state.work, state.work[0]!, {
            ...f.target,
            executionMode: "dsh-follower",
          }),
        ).toBe(shape === "own reclaimed row");
        expect(state.work[0]!).toMatchObject({
          input: f.copy.content,
          originRequestId: f.copy.requestId,
          status: "pending",
        });
      });
    },
  );

  it.each(["copied", "cutting", "reclaimed", "consumed", "discarded"] as const)(
    "keeps a migration journal's %s item number reserved after reopening",
    (phase) => {
      const f = journal();
      f.admit();
      expect(f.migration.prepare(f.target, f.copy)).toBe("copied");
      const reserved = f.migration.read(f.target, f.copy.requestId)!.queueId;
      if (phase === "cutting" || phase === "reclaimed")
        expect(f.migration.claimCut(f.target, f.copy)).not.toBe(false);
      if (phase === "reclaimed") {
        const registry = registerDelegatedCopy(f);
        expect(registry.remove("lead")).toBe(true);
        expect(finishCut(f.migration, f.target, f.copy, 4)()).toBe(true);
      }
      if (phase === "consumed") f.migration.notePresence(f.target, f.copy.requestId, "consumed");
      if (phase === "discarded") {
        // Older hosts discarded a copy on absence. Its reservation must still survive.
        const db = openManagedLedger(f.root, true)!;
        try {
          db.prepare(
            `UPDATE dsh_queue_migrations
               SET record=json_set(record,'$.phase','discarded','$.copy',json('null'))
             WHERE scope=? AND request_id=?`,
          ).run(f.target.key, f.copy.requestId);
        } finally {
          db.close();
        }
      }
      const { reopened, journal: next } = f.restart();
      expect(next.read(f.target, f.copy.requestId)).toMatchObject({ phase, queueId: reserved });
      expect(reopened.peek(f.target.key)?.work ?? []).toEqual([]);
      const nearby = signCopy({ ...f.copy, id: "native-neighbor", requestId: randomUUID() });
      f.admit({}, "accepted", nearby.requestId);
      vi.mocked(randomUUID).mockReturnValueOnce(reserved as ReturnType<typeof randomUUID>);

      expect(next.prepare(f.target, nearby)).toBeNull();
      expect(next.read(f.target, nearby.requestId)).toBeNull();
      expect(next.read(f.target, f.copy.requestId)).toMatchObject({ phase, queueId: reserved });
      expect(next.prepare(f.target, nearby)).toBe("copied");
      expect(next.read(f.target, nearby.requestId)?.queueId).not.toBe(reserved);
    },
  );

  it("rechecks the reserved item immediately before and after a native cut", () => {
    const f = journal();
    f.admit();
    expect(f.migration.prepare(f.target, f.copy)).toBe("copied");
    const original = f.migration.read(f.target, f.copy.requestId)!;
    const otherKey = `${serialQueuePrefix}other:${"e".repeat(64)}`;
    const other = { ...original, requestId: randomUUID(), nativeItemId: "other-native" };
    const addConflict = () =>
      seedSerialQueueFixture(f.store, otherKey, (_state, db) => {
        db.prepare("INSERT INTO dsh_queue_migrations (scope,request_id,record) VALUES (?,?,?)").run(
          otherKey,
          other.requestId,
          JSON.stringify(other),
        );
      });
    addConflict();
    expect(f.migration.claimCut(f.target, f.copy)).toBe(false);
    expect(f.migration.read(f.target, f.copy.requestId)).toMatchObject({
      phase: "copied",
      copy: f.copy,
    });

    seedSerialQueueFixture(f.store, otherKey, (_state, db) => {
      db.prepare("DELETE FROM dsh_queue_migrations WHERE scope=?").run(otherKey);
    });
    const finish = finishCut(f.migration, f.target, f.copy, 4);
    addConflict();
    expect(finish()).toBe(false);
    expect(f.store.peek(f.target.key)?.work ?? []).toEqual([]);
    expect(f.migration.read(f.target, f.copy.requestId)).toMatchObject({
      phase: "cutting",
      queueId: original.queueId,
      cutCursor: 4,
      copy: f.copy,
    });
  });

  const migrationActions = [
    { name: "valid", boundary: "before cut", source: "none", allowed: true },
    { name: "no durable copy", boundary: "before cut", source: "missing copy", allowed: false },
    { name: "replaced body", boundary: "before cut", source: "copy body", allowed: false },
    {
      name: "different copy cursor",
      boundary: "before cut",
      source: "copy cursor",
      allowed: false,
    },
    {
      name: "unknown admission version",
      boundary: "before cut",
      source: "version",
      allowed: false,
    },
    { name: "valid", boundary: "after cut", source: "none", allowed: true },
    { name: "no durable copy", boundary: "after cut", source: "missing copy", allowed: false },
    { name: "no journal row", boundary: "after cut", source: "missing row", allowed: false },
    {
      name: "malformed durable copy",
      boundary: "after cut",
      source: "invalid copy",
      allowed: false,
    },
    { name: "replaced body", boundary: "after cut", source: "copy body", allowed: false },
    {
      name: "different journal owner",
      boundary: "after cut",
      source: "header owner",
      allowed: false,
    },
    {
      name: "different owner and copy",
      boundary: "after cut",
      source: "header and copy",
      allowed: false,
    },
    {
      name: "different copy request",
      boundary: "after cut",
      source: "copy request",
      allowed: false,
    },
    { name: "unknown admission version", boundary: "after cut", source: "version", allowed: false },
    {
      name: "wrong result request",
      boundary: "after cut",
      source: "result request",
      allowed: false,
    },
    { name: "wrong result item", boundary: "after cut", source: "result item", allowed: false },
    { name: "accepted and unwritten", boundary: "after cut", source: "conflict", allowed: false },
  ] as const;

  it.each(migrationActions)(
    "adjudicates $name $boundary and reopens the committed successor",
    async ({ boundary, source, allowed }) => {
      const f = journal();
      const id = f.copy.requestId;
      const entry = owned(id, "Original native input");
      entry.content.push({
        type: "image",
        attachment: { size: 64, mediaType: "image/png", attachmentId: "sha256:" + "9".repeat(64) },
      });
      const n = fixture([entry]);
      const content = n.list([id])![0];
      f.admit({}, "accepted", id, content.id);
      const changeCopy = (field: string, value: string | number | null) =>
        seedSerialQueueFixture(f.store, f.target.key, (_state, db) => {
          db.prepare(`UPDATE dsh_queue_migrations SET record=json_set(record,?,?)
            WHERE scope=? AND request_id=?`).run(field, value, f.target.key, id);
        });
      const inject = () => {
        switch (source) {
          case "header owner":
            return changeCopy("$.queueId", randomUUID());
          case "header and copy":
            changeCopy("$.queueId", randomUUID());
            return changeCopy("$.copy.content[0].text", "Different owner input");
          case "missing copy":
            return changeCopy("$.copy", null);
          case "missing row":
            return seedSerialQueueFixture(f.store, f.target.key, (_state, db) => {
              expect(
                db
                  .prepare(`DELETE FROM dsh_queue_migrations WHERE scope=? AND request_id=?`)
                  .run(f.target.key, id).changes,
              ).toBe(1);
            });
          case "invalid copy":
            return changeCopy("$.copy", "not a copy");
          case "copy body":
            return changeCopy("$.copy.content[0].text", "Different native input");
          case "copy cursor":
            return changeCopy("$.copy.cursor", content.cursor + 1);
          case "copy request":
            return changeCopy("$.copy.requestId", randomUUID());
          case "version":
          case "result request":
          case "result item":
          case "conflict":
            return seedSerialQueueFixture(f.store, f.target.key, (_state, db) => {
              const statements = {
                version: "claim_version=9",
                "result request": "result=json_set(result,'$.requestId','another-request')",
                "result item": "result=json_set(result,'$.queuedSubmission.id','different-native')",
                conflict: "evidence=json_set(evidence,'$.controlOutcome','not-dispatched')",
              };
              expect(
                db
                  .prepare(`UPDATE managed_commands SET ${statements[source]}
                WHERE request_id=?`)
                  .run(id).changes,
              ).toBe(1);
            });
        }
      };
      let preparations = 0;
      let recordedBeforeCut: ReturnType<DshQueueMigration["read"]>;
      let storedAfterCut: ReturnType<DshQueueMigration["read"]>;
      const prepare = f.migration.prepare.bind(f.migration);
      vi.spyOn(f.migration, "prepare").mockImplementationOnce((...args) => {
        preparations++;
        const result = prepare(...args);
        recordedBeforeCut = f.restart().journal.read(f.target, id);
        if (boundary === "before cut") inject();
        return result;
      });
      const connection = {
        pendingRequests: async () => n.agent.inbox.nextTurn.map((item) => item.source.rpcId),
        presence: vi.fn(async (requestId: string, cursor: number) => n.check(requestId, cursor)),
        copy: vi.fn(async (ids: string[]) => n.list(ids)),
        cut: vi.fn(async (item) => {
          expect(f.restart().journal.read(f.target, id)).toMatchObject({ phase: "cutting" });
          const result = await n.cut(item);
          if (boundary === "after cut") inject();
          if (source === "header owner" || source === "header and copy")
            storedAfterCut = f.restart().journal.read(f.target, id);
          return result;
        }),
      };

      await expect(migrateDshQueue(f.migration, f.target, connection)).resolves.toBe(allowed);
      const { reopened, journal: next } = f.restart();
      const cut = allowed || boundary === "after cut";
      const beforeReplay = next.read(f.target, id);
      expect(preparations).toBe(1);
      expect(recordedBeforeCut!).toMatchObject({ phase: "copied", copy: content });
      expect(connection.cut).toHaveBeenCalledTimes(cut ? 1 : 0);
      expect(n.updateQueue).toHaveBeenCalledTimes(cut ? 1 : 0);
      expect(n.agent.inbox.nextTurn.map((item) => item.source.rpcId)).toEqual(cut ? [] : [id]);
      if (allowed) {
        expect(beforeReplay).toMatchObject({ phase: "reclaimed", cutCursor: 1, copy: null });
        expect(reopened.peek(f.target.key)?.work).toMatchObject([
          { id: recordedBeforeCut!.queueId, originRequestId: id, input: content.content },
        ]);
      } else if (source === "header owner" || source === "header and copy") {
        expect(reopened.peek(f.target.key)?.work ?? []).toEqual([]);
        expect(beforeReplay).toEqual(
          source === "header owner" ? { ...storedAfterCut, cutCursor: 1 } : storedAfterCut,
        );
      } else {
        expect(reopened.peek(f.target.key)?.work ?? []).toEqual([]);
        expect(beforeReplay).toMatchObject({
          requestId: id,
          queueId: recordedBeforeCut!.queueId,
          phase: cut ? "cutting" : "copied",
          cutCursor: cut ? 1 : null,
          ...(cut && { copy: content }),
        });
      }
      await expect(migrateDshQueue(next, f.target, connection)).resolves.toBe(allowed);
      expect(next.read(f.target, id)).toEqual(beforeReplay);
      expect(connection.cut).toHaveBeenCalledTimes(cut ? 1 : 0);
    },
  );

  const migrationBoundaries = [
    "before publication",
    "before reopen",
    "after listing",
    "after preparation",
    "before authorization",
    "after authorization",
  ] as const;

  it.each([
    ...migrationBoundaries.flatMap((boundary) =>
      (["accepted", "not-dispatched"] as const).map((outcome) => ({
        boundary,
        outcome,
        peer: false,
      })),
    ),
    ...(["accepted", "not-dispatched"] as const).map((outcome) => ({
      boundary: "after preparation" as const,
      outcome,
      peer: true,
    })),
  ])(
    "re-adjudicates migration at $boundary with original $outcome and peer=$peer",
    async ({ boundary, outcome, peer }) => {
      const f = journal();
      const id = randomUUID();
      const original = owned(id, "Preserve the migrated input");
      const native = fixture([original]);
      const copy = native.list([id])![0];
      const originalAccepted = outcome === "accepted";
      const allowed = originalAccepted && !peer;
      const write = vi.fn();
      const reviseOrigin = (point: (typeof migrationBoundaries)[number]) => {
        if (boundary !== point) return;
        finishManagedCommand(f.root, id, {
          accepted: originalAccepted,
          completed: false,
          requestId: id,
          sessionId: f.target.sessionId,
          controlOutcome: outcome,
          ...(originalAccepted && { queuedSubmission: { id: copy.id } }),
        });
      };
      const open = (boot: string) =>
        new SerialSessionQueue(
          f.root,
          boot,
          () => ({ ...f.target, agent: "deepseek-harness" }),
          async () => ({
            sessionId: f.target.sessionId,
            workspaceId: f.target.workspaceId,
            runtimeBootId: boot,
            revision: 4,
            queuedCount: 0,
            status: "idle",
            sendEnabled: true,
          }),
          async (request, beforeWrite, _restrictNativePolicy, _item, drain) =>
            acceptScheduledFixture(
              f.root,
              queuedSendRequest(
                {
                  sessionId: String(request.sessionId),
                  requestId: String(request.requestId),
                  deviceId: String(request.deviceId),
                  runtimeBootId: String(request.runtimeBootId),
                  expectedRevision: Number(request.expectedRevision),
                },
                request.input ?? request.text,
              ),
              f.target.workspaceId,
              "dsh-follower",
              () => {
                reviseOrigin("before authorization");
                const permit = {
                  id: randomUUID(),
                  generation: randomUUID(),
                  expiresAt: Date.now() + 10000,
                };
                const admission = new DshIdleAdmission(
                  "device-a",
                  {
                    type: "idle-prompt",
                    commandId: randomUUID(),
                    sessionId: f.target.nativeId,
                    requestId: String(request.requestId),
                    content: original.content as [{ type: "text"; text: string }],
                    permit,
                  },
                  beforeWrite,
                  { target: () => {}, drain },
                );
                const response = { destroyed: false, writableEnded: false, end: vi.fn() };
                if (!admission.authorize(permit, response, () => {}))
                  throw new Error("not-dispatched");
                expect(admission.authorize(permit, response, () => {})).toBe(false);
              },
              () => {
                write(request);
                reviseOrigin("after authorization");
              },
            ),
        );
      const initial = open("original-boot");
      const target = initial.scope(f.target.sessionId)!;
      const migration = new DshQueueMigration(initial.stateStore);
      claimManagedCommand(f.root, id, target.sessionId, "original-native-queue", "device-a", {
        operation: "queue-add",
        executionMode: "dsh-follower",
        nativeId: target.nativeId,
        workspaceId: target.workspaceId,
      });
      dispatchManagedCommand(f.root, id);
      const connection = {
        pendingRequests: async () => native.agent.inbox.nextTurn.map((item) => item.source.rpcId),
        presence: async (requestId: string, cursor: number) => native.check(requestId, cursor),
        copy: async (ids: string[]) => native.list(ids),
        cut: async (item: DshQueueMigrationCopy) => {
          const result = await native.cut(item);
          reviseOrigin("before publication");
          return result;
        },
      };
      const published = allowed || boundary !== "before publication";
      expect(await migrateDshQueue(migration, target, connection)).toBe(published);
      const first = migration.read(target, id);
      expect(first).toMatchObject({ phase: published ? "reclaimed" : "cutting", cutCursor: 1 });
      const stored = () => initial.stateStore.peek(target.key);
      const item = stored()?.work[0];
      expect(Boolean(item)).toBe(published);
      reviseOrigin("before reopen");
      const reopened = open("reopened-boot");
      const reopenedJournal = new DshQueueMigration(reopened.stateStore);
      expect(await migrateDshQueue(reopenedJournal, target, connection)).toBe(
        allowed || (boundary !== "before publication" && boundary !== "before reopen"),
      );
      const control = (operation: string, fields = {}) =>
        reopened.control({
          operation,
          sessionId: target.sessionId,
          deviceId: "device-a",
          requestId: randomUUID(),
          runtimeBootId: reopened.bootId,
          expectedRevision: 4,
          experimentalEnabled: true,
          ...fields,
        });
      if (item) {
        const resume = await control("queue-resume");
        expect(resume.accepted).toBe(allowed || boundary !== "before reopen");
        const listed = (await reopened.scheduleList()).find((row) => row.next)?.next;
        expect(Boolean(listed)).toBe(allowed || boundary !== "before reopen");
        reviseOrigin("after listing");
        const fields = {
          sessionId: target.sessionId,
          requestId: item.requestId,
          itemId: item.id,
          deviceId: "device-a",
          runtimeBootId: reopened.bootId,
          expectedRevision: 4,
        };
        const canPrepare =
          allowed || (boundary !== "before reopen" && boundary !== "after listing");
        const prepare = () => reopened.schedule({ ...fields, operation: "schedule-prepare" });
        if (canPrepare) {
          const ticket = await prepare();
          expect(ticket.permitId).toEqual(expect.any(String));
          reviseOrigin("after preparation");
          if (peer) {
            const peerKey = `${serialQueuePrefix}peer:${"a".repeat(64)}`;
            const peerItem = {
              ...item,
              id: randomUUID(),
              originRequestId: randomUUID(),
              input: "Independent peer",
            };
            seedSerialQueueFixture(reopened.stateStore, peerKey, (state) => {
              state.work = [peerItem];
            });
          }

          const dispatchRequest = {
            ...fields,
            operation: "schedule-dispatch",
            permitId: ticket.permitId,
          };
          const dispatch = await reopened
            .schedule(dispatchRequest)
            .catch((error: Error) => ({ accepted: false, reason: error.message }));
          expect(dispatch.accepted).toBe(allowed);
          await expect(reopened.schedule(dispatchRequest)).rejects.toThrow(
            "schedule-permit-unavailable",
          );
        } else {
          await expect(prepare()).rejects.toThrow();
        }
      }
      expect(write).toHaveBeenCalledTimes(allowed || boundary === "after authorization" ? 1 : 0);
      expect(native.updateQueue).toHaveBeenCalledOnce();
      expect(first?.cutCursor).toBe(1);
      expect(reopenedJournal.read(target, id)).toEqual(first);
      expect(stored()?.settledRequests.includes(id) ?? false).toBe(allowed);
      if (item) {
        expect(stored()?.work[0]).toMatchObject({
          requestId: item.requestId,
          input: allowed ? "" : copy.content,
          ...(allowed && { status: "succeeded" }),
          ...(boundary === "after authorization" &&
            !allowed && { status: "unknown", dispatchedAt: expect.any(Number) }),
        });
      } else {
        expect(first?.copy).toEqual(copy);
      }
      if (!allowed) {
        expect(
          await migrateDshQueue(
            new DshQueueMigration(open("third-boot").stateStore),
            target,
            connection,
          ),
        ).toBe(false);
        expect(
          (await open("third-boot").scheduleList()).find((row) => row.next)?.next,
        ).toBeUndefined();
        expect(native.updateQueue).toHaveBeenCalledOnce();
      }
    },
  );

  it.each([
    { edits: 0, change: "none" },
    { edits: 1, change: "none" },
    { edits: 2, change: "none" },
    { edits: 2, change: "new editor" },
    { edits: 2, change: "structured input" },
    { edits: 1, change: "lose sole receipt" },
    { edits: 2, change: "lose latest before reopen" },
    { edits: 2, change: "lose latest after listing" },
    { edits: 2, change: "lose latest before write" },
    { edits: 2, change: "lose latest after write" },
    { edits: 2, change: "lose identical latest edit" },
    { edits: 1, change: "substitute body" },
    { edits: 2, change: "contradict edit scope" },
    { edits: 2, change: "substitute receipt fingerprint" },
    { edits: 2, change: "substitute receipt revision" },
    { edits: 2, change: "remove receipt input proof" },
    { edits: 2, change: "remove current edit identity" },
    { edits: 2, change: "downgrade to past input proof" },
    { edits: 2, change: "restore unedited item" },
    { edits: 2, change: "restore first edition" },
    { edits: 2, change: "restore first edition of identical text" },
    { edits: 2, change: "restore first edition and remove tail row" },
    { edits: 2, change: "remove predecessor" },
    { edits: 2, change: "fork the edition chain" },
    { edits: 2, change: "disconnect an extra committed edition" },
    { edits: 0, change: "lose cut and queue migration marker" },
    { edits: 0, change: "lose migration root private proof" },
    { edits: 0, change: "lose migration root and tail proof" },
    { edits: 0, change: "replace signed journal and input" },
    { edits: 0, change: "ordered attachments" },
    { edits: 1, change: "ordered attachments" },
    { edits: 0, change: "reorder attachments" },
    { edits: 1, change: "reorder attachments" },
    { edits: 0, change: "flip attachment requirement" },
    { edits: 1, change: "flip attachment requirement" },
  ])("binds migrated custody to the current edit ($edits, $change)", async ({ edits, change }) => {
    const nativeAttachments =
      change.includes("attachments") || change === "flip attachment requirement";
    const f = journal(
      nativeAttachments
        ? [
            { type: "text", text: "queued work" },
            {
              type: "image",
              attachment: { mediaType: "image/png", attachmentId: "sha256:" + "1".repeat(64) },
            },
            {
              type: "file",
              attachment: { mediaType: "text/plain", attachmentId: "sha256:" + "2".repeat(64) },
            },
          ]
        : undefined,
    );
    const target = f.target;
    const origin = f.copy.requestId;
    const write = vi.fn();
    const queue = (boot: string) =>
      new SerialSessionQueue(
        f.root,
        boot,
        () => ({ ...target, agent: "deepseek-harness" }),
        async () => ({
          sessionId: target.sessionId,
          workspaceId: target.workspaceId,
          runtimeBootId: boot,
          revision: 4,
          queuedCount: 0,
          status: "idle",
          sendEnabled: true,
        }),
        async (request, beforeWrite, restrictNativePolicy, _item, drain) =>
          acceptScheduledFixture(
            f.root,
            queuedSendRequest(
              {
                sessionId: String(request.sessionId),
                requestId: String(request.requestId),
                deviceId: String(request.deviceId),
                runtimeBootId: String(request.runtimeBootId),
                expectedRevision: Number(request.expectedRevision),
              },
              request.input ?? request.text,
            ),
            target.workspaceId,
            "dsh-follower",
            () => {
              if (change === "lose latest before write") dropEdit();
              const permit = {
                id: randomUUID(),
                generation: randomUUID(),
                expiresAt: Date.now() + 10_000,
              };
              const admission = new DshIdleAdmission(
                "device-a",
                {
                  type: "idle-prompt",
                  commandId: randomUUID(),
                  sessionId: target.nativeId,
                  requestId: String(request.requestId),
                  content: [{ type: "text", text: "Fixture" }],
                  permit,
                },
                beforeWrite,
                { target: () => {}, drain },
              );
              const response = { destroyed: false, writableEnded: false, end: vi.fn() };
              if (!admission.authorize(permit, response, () => {}))
                throw new Error("not-dispatched");
            },
            () => {
              write(request.input ?? request.text, restrictNativePolicy);
              if (change === "lose latest after write") dropEdit();
            },
          ),
      );
    f.admit();
    expect(f.migration.prepare(target, f.copy)).toBe("copied");
    expect(finishCut(f.migration, target, f.copy, 4)()).toBe(true);
    const journalBefore = f.migration.read(target, origin);
    const stored = () => f.store.peek(target.key)!;
    const item = stored().work[0]!;
    const first = queue("first-boot");
    const control = (operation: string, fields = {}) =>
      first.control({
        operation,
        sessionId: target.sessionId,
        deviceId: "device-a",
        runtimeBootId: first.bootId,
        expectedRevision: 4,
        requestId: randomUUID(),
        experimentalEnabled: true,
        ...fields,
      });
    expect((await control("queue-resume")).accepted).toBe(true);
    const editIds: string[] = [];
    let firstEdition = structuredClone(stored().work[0]!);
    for (let index = 0; index < edits; index++) {
      const editId = randomUUID();
      editIds.push(editId);
      const deviceId = index > 0 && change === "new editor" ? "device-b" : "device-a";
      const text = index === 0 || change.includes("identical") ? "First" : "Second";
      const content =
        index > 0 && change === "structured input"
          ? {
              input: [
                { type: "text", text },
                { type: "text", text: "Additional text" },
              ],
            }
          : { text };
      const edit = {
        operation: "queue-update",
        sessionId: target.sessionId,
        deviceId,
        runtimeBootId: first.bootId,
        expectedRevision: 4,
        requestId: editId,
        experimentalEnabled: true,
        queuedSubmissionId: item.id,
        ...content,
      };
      expect((await control(edit.operation, edit)).accepted).toBe(true);
      if (index === 0 && change !== "restore unedited item")
        firstEdition = structuredClone(stored().work[0]!);
      seedSerialQueueFixture(first.stateStore, target.key, (_state, db) => {
        expect(
          db.prepare("SELECT fingerprint FROM managed_commands WHERE request_id=?").get(editId),
        ).toMatchObject({
          fingerprint: controlReceiptFingerprint(
            claudeCommandFingerprintInput({ ...edit, serialQueueTarget: target.key }),
          ),
        });
      });
    }
    const editId = editIds.at(-1);
    const dropEdit = (targetId = editId!) => {
      const db = openManagedLedger(f.root, true);
      if (!db) throw new Error("Expected the fixture ledger");
      try {
        expect(
          db.prepare("DELETE FROM managed_commands WHERE request_id=?").run(targetId).changes,
        ).toBe(1);
      } finally {
        db.close();
      }
    };
    const blockedBeforeListing = [
      "lose sole receipt",
      "lose latest before reopen",
      "lose identical latest edit",
      "substitute body",
      "contradict edit scope",
      "substitute receipt fingerprint",
      "substitute receipt revision",
      "remove receipt input proof",
      "remove current edit identity",
      "downgrade to past input proof",
      "restore unedited item",
      "restore first edition",
      "restore first edition of identical text",
      "restore first edition and remove tail row",
      "remove predecessor",
      "fork the edition chain",
      "disconnect an extra committed edition",
      "lose cut and queue migration marker",
      "lose migration root private proof",
      "lose migration root and tail proof",
      "replace signed journal and input",
      "reorder attachments",
      "flip attachment requirement",
    ].includes(change);
    if (
      (change.startsWith("lose") && blockedBeforeListing && editId) ||
      change === "restore first edition and remove tail row"
    )
      dropEdit();
    if (change === "remove predecessor") dropEdit(editIds[0]);
    if (change.startsWith("restore"))
      seedSerialQueueFixture(first.stateStore, target.key, (state) => {
        state.work[0] = firstEdition;
      });
    if (change.startsWith("lose migration root"))
      seedSerialQueueFixture(first.stateStore, target.key, (_state, db) => {
        const paths =
          change === "lose migration root and tail proof"
            ? "'$.queueProofV1','$.queueTailV1'"
            : "'$.queueProofV1'";
        expect(
          db
            .prepare(
              `UPDATE managed_commands SET evidence=json_remove(evidence,${paths}) WHERE request_id=?`,
            )
            .run(origin).changes,
        ).toBe(1);
      });
    if (change === "replace signed journal and input")
      seedSerialQueueFixture(first.stateStore, target.key, (state, db) => {
        const replaced = signCopy({
          ...f.copy,
          content: [{ type: "text", text: "Alternative signed body" }],
        });
        state.work[0]!.input = replaced.content;
        expect(
          db
            .prepare(
              `UPDATE dsh_queue_migrations SET record=json_set(record,'$.signature',?) WHERE scope=? AND request_id=?`,
            )
            .run(replaced.signature, target.key, origin).changes,
        ).toBe(1);
      });
    if (change === "substitute body")
      seedSerialQueueFixture(f.store, target.key, (state) => {
        state.work[0]!.input = "Replacement";
      });
    if (change === "reorder attachments" || change === "flip attachment requirement")
      seedSerialQueueFixture(first.stateStore, target.key, (state) => {
        const current = state.work[0]!;
        expect(current.requiresAttachments).toBe(true);
        if (change === "flip attachment requirement") {
          current.requiresAttachments = false;
        } else {
          expect(Array.isArray(current.input) && current.input.length).toBe(3);
          const [body, first, second] = current.input as Exclude<typeof current.input, string>;
          current.input = [body!, second!, first!];
        }
      });
    if (change === "fork the edition chain")
      seedSerialQueueFixture(first.stateStore, target.key, (_state, db) => {
        expect(
          db
            .prepare(`UPDATE managed_commands SET
              evidence=json_set(evidence,'$.queueProofV1.previousRequestId',?) WHERE request_id=?`)
            .run(origin, editId!).changes,
        ).toBe(1);
      });
    if (change === "disconnect an extra committed edition")
      seedSerialQueueFixture(first.stateStore, target.key, (_state, db) => {
        expect(
          db
            .prepare(`INSERT INTO managed_commands
              (request_id,session_id,fingerprint,phase,result,device_id,evidence,claim_version)
              SELECT ?,session_id,fingerprint,phase,result,device_id,
                json_set(evidence,'$.queueProofV1.previousRequestId',?),claim_version
              FROM managed_commands WHERE request_id=?`)
            .run(randomUUID(), randomUUID(), editIds[0]!).changes,
        ).toBe(1);
      });
    const editReceiptChanges = new Map([
      ["contradict edit scope", "evidence=json_set(evidence,'$.operation','queue-add')"],
      ["substitute receipt fingerprint", `fingerprint='${"f".repeat(64)}'`],
      ["substitute receipt revision", "evidence=json_set(evidence,'$.expectedRevision',5)"],
      ["remove receipt input proof", "evidence=json_remove(evidence,'$.dshQueueEditInput')"],
    ]);
    const column = editReceiptChanges.get(change);
    if (column)
      seedSerialQueueFixture(first.stateStore, target.key, (_state, db) => {
        expect(
          db.prepare(`UPDATE managed_commands SET ${column} WHERE request_id=?`).run(editId!)
            .changes,
        ).toBe(1);
      });
    if (change === "remove current edit identity" || change === "downgrade to past input proof")
      seedSerialQueueFixture(first.stateStore, target.key, (state) => {
        const current = state.work[0]!;
        if (change === "remove current edit identity") delete current.dshQueueMigration!.edit;
        else current.input = "First";
      });
    if (change === "lose cut and queue migration marker")
      seedSerialQueueFixture(first.stateStore, target.key, (state, db) => {
        expect(
          db.prepare("DELETE FROM dsh_queue_migrations WHERE request_id=?").run(origin).changes,
        ).toBe(1);
        delete state.work[0]!.dshQueueMigration;
      });
    const { input: expectedInput, requiresAttachments } = stored().work[0]!;
    const reopened = queue("reopened-boot");
    const migration = new DshQueueMigration(reopened.stateStore);
    expect.soft(migration.reclaimed(target)).toBe(!blockedBeforeListing);
    const reopenedControl = (operation: string, fields = {}) =>
      reopened.control({
        operation,
        sessionId: target.sessionId,
        deviceId: "device-a",
        runtimeBootId: reopened.bootId,
        expectedRevision: 4,
        requestId: randomUUID(),
        experimentalEnabled: true,
        ...fields,
      });
    const resume = await reopenedControl("queue-resume");
    expect.soft(resume.accepted).toBe(!blockedBeforeListing);
    if (blockedBeforeListing) {
      const snapshot = stored();
      for (const [operation, fields] of [
        ["queue-update", { queuedSubmissionId: item.id, text: "Third" }],
        ["queue-reorder", { queuedSubmissionIds: [item.id] }],
        ["queue-delete", { queuedSubmissionId: item.id }],
      ] as const)
        expect.soft(await reopenedControl(operation, fields)).toMatchObject({ accepted: false });
      expect.soft(stored()).toEqual(snapshot);
    }
    expect
      .soft((await reopened.scheduleList()).some((row) => row.next?.itemId === item.id))
      .toBe(!blockedBeforeListing);
    if (change === "lose latest after listing") dropEdit();
    const fields = {
      sessionId: target.sessionId,
      requestId: item.requestId,
      itemId: item.id,
      deviceId: "device-a",
      runtimeBootId: reopened.bootId,
      expectedRevision: 4,
    };
    const ticket = await reopened
      .schedule({ ...fields, operation: "schedule-prepare" })
      .catch(() => null);
    expect
      .soft(Boolean(ticket?.permitId))
      .toBe(!blockedBeforeListing && change !== "lose latest after listing");
    if (ticket?.permitId) {
      await reopened
        .schedule({
          ...fields,
          operation: "schedule-dispatch",
          permitId: ticket.permitId,
          restrictNativePolicy: false,
        })
        .catch(() => null);
    }
    const clean = ["none", "new editor", "structured input", "ordered attachments"].includes(
      change,
    );
    expect
      .soft(write.mock.calls)
      .toEqual(
        clean || change === "lose latest after write"
          ? [[expectedInput, change === "new editor"]]
          : [],
      );
    expect.soft(stored().settledRequests.includes(origin)).toBe(clean);
    expect.soft(stored().work[0]).toMatchObject({
      input: clean ? (requiresAttachments ? [] : "") : expectedInput,
      originRequestId: origin,
      requestId: item.requestId,
      requiresAttachments,
      status: clean ? "succeeded" : change.endsWith("write") ? "unknown" : "pending",
    });
    if (change === "lose cut and queue migration marker")
      expect(migration.read(target, origin)).toBeNull();
    else if (change === "replace signed journal and input")
      expect(migration.read(target, origin)).toEqual({
        ...journalBefore,
        signature: signCopy({
          ...f.copy,
          content: [{ type: "text", text: "Alternative signed body" }],
        }).signature,
      });
    else expect(migration.read(target, origin)).toEqual(journalBefore);
  });

  it.each(["same", "same-cursor body change", "new-cursor admission change"] as const)(
    "rechecks reclaimed custody at the confirmation boundary (%s)",
    async (change) => {
      const f = journal();
      f.admit();
      expect(f.migration.prepare(f.target, f.copy)).toBe("copied");
      expect(finishCut(f.migration, f.target, f.copy, 4)()).toBe(true);
      const claim = f.migration.claimCut(f.target, f.copy);
      if (!claim) throw new Error("Expected to claim the exact reclaimed body");
      const { reopened, journal: next } = f.restart();
      seedSerialQueueFixture(reopened, f.target.key, (state, db) => {
        if (change === "same-cursor body change") state.work[0]!.input = "Replacement";
        if (change === "new-cursor admission change") {
          db.prepare("UPDATE managed_commands SET claim_version=9 WHERE request_id=?").run(
            f.copy.requestId,
          );
        }
      });
      const before = reopened.peek(f.target.key)?.work;
      expect(
        next.finishCut(f.target, claim, change === "new-cursor admission change" ? 5 : 4),
      ).toBe(change === "same");
      expect(next.read(f.target, f.copy.requestId)?.cutCursor).toBe(4);
      expect(reopened.peek(f.target.key)?.work).toEqual(before);
    },
  );

  it.each(["reordered fields", "different value"] as const)(
    "revalidates a legacy attachment copy only against a fresh matching native sample (%s)",
    async (difference) => {
      const f = journal();
      const id = f.copy.requestId;
      const entry = owned(id, "Same native input");
      const attachmentId = "sha256:" + "a".repeat(64);
      entry.content.push({
        type: "image",
        attachment: { size: 12, attachmentId, mediaType: "image/png" },
      });
      const n = fixture([entry]);
      const original = n.list([id])![0];
      f.admit();
      expect(f.migration.prepare(f.target, original)).toBe("copied");
      seedSerialQueueFixture(f.store, f.target.key, (_state, db) => {
        const attachment = {
          attachmentId,
          mediaType: "image/png",
          size: difference === "reordered fields" ? 12 : 13,
        };
        db.prepare(`UPDATE dsh_queue_migrations SET record=json_set(record,'$.copy.content[1].attachment',json(?))
          WHERE scope=? AND request_id=?`).run(JSON.stringify(attachment), f.target.key, id);
      });
      const { reopened, journal: next } = f.restart();
      const before = next.read(f.target, id);
      expect(next.claimCut(f.target, original)).toBe(false);
      const connection = {
        pendingRequests: async () => n.agent.inbox.nextTurn.map((item) => item.source.rpcId),
        presence: async (requestId: string, cursor: number) => n.check(requestId, cursor),
        copy: async (ids: string[]) => n.list(ids),
        cut: vi.fn(async (item) => n.cut(item)),
      };
      const matches = difference === "reordered fields";
      await expect(migrateDshQueue(next, f.target, connection)).resolves.toBe(matches);
      expect(n.updateQueue).toHaveBeenCalledTimes(matches ? 1 : 0);
      expect(next.read(f.target, id)).toEqual(
        matches
          ? {
              ...before,
              phase: "reclaimed",
              cutCursor: 1,
              copy: null,
              unknownSince: null,
            }
          : before,
      );
      expect(reopened.peek(f.target.key)?.work.map(({ input }) => input) ?? []).toEqual(
        matches ? [entry.content] : [],
      );
    },
  );

  it.each([
    { previous: "exact pending copy", canRecut: true },
    { previous: "missing host copy", canRecut: false },
    { previous: "edited host copy", canRecut: false },
    { previous: "finished host copy", canRecut: false },
  ])(
    "rechecks $previous before replaying an already reclaimed cut",
    async ({ previous, canRecut }) => {
      const f = journal();
      const id = f.copy.requestId;
      const entry = owned(id, "Input after downgrade");
      const n = fixture([structuredClone(entry)]);
      f.admit();
      const connection = {
        pendingRequests: async () => n.agent.inbox.nextTurn.map((item) => item.source.rpcId),
        copy: async (ids: string[]) => n.list(ids),
        cut: vi.fn(async (item) => n.cut(item)),
        presence: async (requestId: string, cursor: number) => n.check(requestId, cursor),
      };
      await expect(migrateDshQueue(f.migration, f.target, connection)).resolves.toBe(true);
      expect(n.updateQueue).toHaveBeenCalledOnce();
      const reserved = f.migration.read(f.target, id)!.queueId;
      const { reopened, journal: next } = f.restart();
      seedSerialQueueFixture(reopened, f.target.key, (state) => {
        const item = state.work[0]!;
        if (previous === "missing host copy") state.work = [];
        if (previous === "edited host copy") {
          item.editedByDeviceId = "device-a";
          item.input = [{ type: "text", text: "Host revision" }];
        }
        if (previous === "finished host copy") {
          item.status = "succeeded";
          item.input = "";
        }
      });
      const before = reopened.peek(f.target.key)?.work;
      n.agent.inbox.nextTurn.push(structuredClone(entry));
      await expect(migrateDshQueue(next, f.target, connection)).resolves.toBe(canRecut);
      expect(n.updateQueue).toHaveBeenCalledTimes(canRecut ? 2 : 1);
      expect(n.agent.inbox.nextTurn.map((item) => item.source.rpcId)).toEqual(canRecut ? [] : [id]);
      const cursor = canRecut ? 2 : 1;
      expect(next.read(f.target, id)).toMatchObject({ queueId: reserved, cutCursor: cursor });
      expect(reopened.peek(f.target.key)?.work).toEqual(
        canRecut
          ? [
              {
                ...before![0],
                dshQueueMigration: { requestId: id, cursor },
              },
            ]
          : before,
      );
    },
  );

  it.each(["existing command", "another migration item", "another live attempt"])(
    "keeps the confirmed native cut and copy when its derived dispatch number is held by %s",
    async (collision) => {
      const f = journal();
      f.admit();
      expect(f.migration.prepare(f.target, f.copy)).toBe("copied");
      const reserved = f.migration.read(f.target, f.copy.requestId)!.queueId;
      const finish = finishCut(f.migration, f.target, f.copy, 5);
      const proposed = dshQueueDispatchAnchor(reserved, f.copy.requestId);
      let otherMigration: string | undefined;
      if (collision === "existing command") f.admit({}, "accepted", proposed);
      if (collision === "another migration item") {
        const another = signCopy({ ...f.copy, id: "native-other", requestId: randomUUID() });
        f.admit({}, "accepted", another.requestId);
        otherMigration = another.requestId;
        vi.mocked(randomUUID).mockReturnValueOnce(proposed as ReturnType<typeof randomUUID>);
        expect(f.migration.prepare(f.target, another)).toBe("copied");
      }
      if (collision === "another live attempt") {
        const peerKey = `${serialQueuePrefix}other:${"a".repeat(64)}`;
        seedSerialQueueFixture(f.store, peerKey, (state) => {
          state.work = [
            {
              id: randomUUID(),
              requestId: proposed,
              deviceId: "device-b",
              originDeviceId: "device-b",
              kind: "queue",
              status: "pending",
              input: "Another queue input",
              createdAt: new Date(0).toISOString(),
              requiresAttachments: false,
              report: null,
              usage: null,
            },
          ];
        });
      }

      expect(finish()).toBe(false);
      expect(f.store.peek(f.target.key)?.work ?? []).toEqual([]);
      expect(f.migration.read(f.target, f.copy.requestId)).toMatchObject({
        phase: "cutting",
        queueId: reserved,
        cutCursor: 5,
        copy: f.copy,
      });
      expect(f.migration.claimCut(f.target, f.copy)).toBe(false);
      expect(finish(4)).toBe(false);
      expect(finish()).toBe(false);

      const { reopened, journal: next } = f.restart();
      const nearby = signCopy({ ...f.copy, id: "native-neighbor", requestId: randomUUID() });
      f.admit({}, "accepted", nearby.requestId);
      const pending = [nearby.requestId, f.copy.requestId];
      const connection = {
        pendingRequests: async () => pending,
        presence: vi.fn(async (_requestId: string, _cursor: number) => "absent"),
        copy: vi.fn(async () => [nearby, f.copy]),
        cut: vi.fn(),
      };
      await expect(migrateDshQueue(next, f.target, connection)).resolves.toBe(false);
      pending.pop();
      for (const presence of ["queued", "consumed", "unknown", "absent"] as const)
        next.notePresence(f.target, f.copy.requestId, presence);
      await expect(migrateDshQueue(next, f.target, connection)).resolves.toBe(false);
      expect(next.claimCut(f.target, f.copy)).toBe(false);
      expect(connection.copy).not.toHaveBeenCalled();
      expect(connection.cut).not.toHaveBeenCalled();
      expect(connection.presence.mock.calls).toEqual(
        otherMigration
          ? [
              [otherMigration, 3],
              [otherMigration, 3],
            ]
          : [],
      );
      if (otherMigration)
        expect(next.read(f.target, otherMigration)).toMatchObject({ phase: "copied" });
      expect(reopened.peek(f.target.key)?.work ?? []).toEqual([]);
      expect(next.read(f.target, f.copy.requestId)).toMatchObject({
        phase: "cutting",
        queueId: reserved,
        cutCursor: 5,
        copy: f.copy,
      });
    },
  );

  it("does not allocate and publish a second attempt in the same pass after a confirmed cut collides", async () => {
    const f = journal();
    const pending = [f.copy.requestId];
    f.admit();
    const connection = {
      pendingRequests: async () => pending,
      presence: vi.fn(async () => "absent"),
      copy: vi.fn(async () => [f.copy]),
      cut: vi.fn(async () => {
        pending.pop();
        const itemId = f.migration.read(f.target, f.copy.requestId)!.queueId;
        f.admit({}, "accepted", dshQueueDispatchAnchor(itemId, f.copy.requestId));
        return { status: "removed", cursor: 4 };
      }),
    };

    await expect(migrateDshQueue(f.migration, f.target, connection)).resolves.toBe(false);
    expect(connection.presence).not.toHaveBeenCalled();
    expect(f.store.peek(f.target.key)?.work ?? []).toEqual([]);
    expect(f.migration.read(f.target, f.copy.requestId)).toMatchObject({
      phase: "cutting",
      cutCursor: 4,
      copy: f.copy,
    });
    await expect(migrateDshQueue(f.migration, f.target, connection)).resolves.toBe(false);
    expect(connection.cut).toHaveBeenCalledTimes(1);
    expect(f.store.peek(f.target.key)?.work ?? []).toEqual([]);
  });

  it.each(["unchanged", "refreshed copy"] as const)(
    "uses a presence observation only for the original copy across an awaited reply (%s)",
    async (duringPresence) => {
      const f = journal();
      f.admit();
      expect(f.migration.prepare(f.target, f.copy)).toBe("copied");
      const entered = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<string>();
      const connection = {
        pendingRequests: async () => [],
        copy: vi.fn(),
        cut: vi.fn(),
        presence: vi.fn(async (_requestId: string, cursor: number) => {
          if (cursor !== f.copy.cursor) return "queued";
          entered.resolve();
          return reply.promise;
        }),
      };
      const pending = migrateDshQueue(f.migration, f.target, connection);
      await entered.promise;
      const next = f.restart().journal;
      const refreshed = { ...f.copy, cursor: f.copy.cursor + 1 };
      if (duringPresence === "refreshed copy")
        expect(next.prepare(f.target, refreshed)).toBe("copied");
      reply.resolve("consumed");

      await expect(pending).resolves.toBe(duringPresence === "unchanged");
      expect(connection.presence.mock.calls).toEqual(
        duringPresence === "unchanged"
          ? [[f.copy.requestId, f.copy.cursor]]
          : [
              [f.copy.requestId, f.copy.cursor],
              [f.copy.requestId, refreshed.cursor],
            ],
      );
      expect(connection.cut).not.toHaveBeenCalled();
      expect(next.read(f.target, f.copy.requestId)).toMatchObject(
        duringPresence === "unchanged"
          ? {
              phase: "consumed",
              copy: null,
            }
          : {
              phase: "copied",
              copy: refreshed,
            },
      );
      expect(f.store.peek(f.target.key)?.work ?? []).toEqual([]);
    },
  );

  it.each(["matching", "late refusal", "missing admission", "changed migration scope"] as const)(
    "withdraws a migrated Worker item only with current custody and original authority (%s)",
    (origin) => {
      const f = journal();
      const registry = registerDelegatedCopy(f);
      f.admit();
      expect(f.migration.prepare(f.target, f.copy)).toBe("copied");
      expect(finishCut(f.migration, f.target, f.copy, 4)()).toBe(true);
      const before = f.store.peek(f.target.key)!.work[0]!;
      if (origin === "late refusal")
        finishManagedCommand(f.root, f.copy.requestId, {
          accepted: false,
          controlOutcome: "not-dispatched",
          reason: "session-busy",
        });
      if (origin === "missing admission" || origin === "changed migration scope")
        seedSerialQueueFixture(f.store, f.target.key, (_state, db) => {
          const proof =
            origin === "missing admission"
              ? db.prepare("UPDATE managed_commands SET evidence=NULL WHERE request_id=?")
              : db.prepare(
                  `UPDATE managed_commands SET evidence=json_set(evidence,'$.nativeId','other') WHERE request_id=?`,
                );
          expect(proof.run(f.copy.requestId).changes).toBe(1);
        });
      const receipt = () =>
        readControlReceipt(f.root, { requestId: f.copy.requestId, deviceId: "device-a" });
      const actualReceipt = receipt();
      expect(registry.remove("lead")).toBe(true);
      const after = f.store.peek(f.target.key)!;
      if (origin === "matching") {
        expect(after.work[0]).toMatchObject({ status: "cancelled", input: "" });
        expect(after.settledRequests).toContain(f.copy.requestId);
      } else {
        expect(after.work[0]).toEqual(before);
        expect(after.settledRequests).not.toContain(f.copy.requestId);
        expect(receipt()).toEqual(actualReceipt);
      }
      expect(f.migration.read(f.target, f.copy.requestId)).toMatchObject({
        phase: "reclaimed",
        cutCursor: 4,
      });
    },
  );

  function registerDelegatedCopy(f: ReturnType<typeof journal>) {
    const registry = new LeadRegistry(f.root, "before");
    registry.create({
      sessionId: "lead",
      deviceId: "device-a",
      createdAt: new Date().toISOString(),
      paused: false,
      reason: null,
      scope: defaultLeadScope([f.target.workspaceId]),
    });
    registry.registerWorkers(
      "lead",
      () => [
        {
          id: "lane",
          name: "worker-1",
          sessionId: f.target.sessionId,
          workspaceId: f.target.workspaceId,
          agent: "deepseek-harness",
          policyId: null,
          title: null,
          createdAt: new Date().toISOString(),
          reportedTurns: [],
          lastReport: null,
        },
      ],
      null,
    );
    registry.rememberWorkerTask("lead", "lane", f.copy.requestId, "Delegated before migration");
    return registry;
  }

  it.each([
    [true, "accepted", false],
    [false, "accepted", false],
    [true, "unknown", false],
    [false, "unknown", false],
    [false, "unknown", true],
  ] as const)(
    "withdraws a delegated native copy (cut before release=%s, admission %s, remove Worker=%s)",
    async (cutFirst, outcome, removeWorker) => {
      const f = journal();
      f.admit({}, outcome);
      const registry = registerDelegatedCopy(f);
      const settled = vi.fn();
      const unsubscribe = observeManagedCommandResolutions(f.root, settled);
      expect(f.migration.prepare(f.target, f.copy)).toBe("copied");
      const finish = finishCut(f.migration, f.target, f.copy, 4);
      if (cutFirst) expect(finish()).toBe(true);
      if (removeWorker) registry.update("lead", (lead) => (lead.lanes = []));
      else expect(registry.remove("lead")).toBe(true);
      if (!cutFirst) expect(finish()).toBe(true);
      expect(
        f.store.peek(f.target.key)?.work.filter(({ status }) => status !== "cancelled"),
      ).toEqual([]);
      expect(
        readControlReceipt(f.root, { requestId: f.copy.requestId, deviceId: "device-a" }),
      ).toMatchObject({
        status: "not-dispatched",
        ack: { reason: "worker-removed" },
      });
      await Promise.resolve();
      unsubscribe();
      expect(settled).toHaveBeenCalledExactlyOnceWith(f.copy.requestId);
    },
  );

  it("keeps a user-edited migrated task and its original receipt after releasing the Lead", async () => {
    const f = journal();
    const send = vi.fn(async () => ({ accepted: true }));
    const queue = new SerialSessionQueue(
      f.root,
      "before",
      () => ({ ...f.target, agent: "deepseek-harness" }),
      async () => ({
        sessionId: f.target.sessionId,
        workspaceId: f.target.workspaceId,
        runtimeBootId: "before",
        revision: 1,
        status: "idle",
        sendEnabled: true,
        queuedCount: 0,
      }),
      send,
    );
    const target = queue.scope(f.target.sessionId)!;
    f.admit();
    const registry = registerDelegatedCopy(f);
    expect(f.migration.prepare(target, f.copy)).toBe("copied");
    expect(finishCut(f.migration, target, f.copy, 4)()).toBe(true);
    const itemId = queue.list(target.sessionId).data[0]!.id;
    const receipt = () =>
      readControlReceipt(f.root, { requestId: f.copy.requestId, deviceId: "device-a" });
    const original = receipt();
    expect(
      await queue.control({
        operation: "queue-update",
        sessionId: target.sessionId,
        runtimeBootId: "before",
        expectedRevision: 1,
        deviceId: "device-a",
        requestId: randomUUID(),
        experimentalEnabled: true,
        queuedSubmissionId: itemId,
        text: "User revision",
      }),
    ).toMatchObject({ accepted: true });
    expect(registry.remove("lead")).toBe(true);
    expect(queue.list(target.sessionId).data).toMatchObject([
      { id: itemId, status: "pending", text: "User revision" },
    ]);
    expect(f.store.peek(target.key)?.work[0]?.originRequestId).toBe(f.copy.requestId);
    expect(receipt()).toEqual(original);
    expect(send).not.toHaveBeenCalled();
  });

  it.each(["started", "user continuation", "prepared admission", "end of a loop"] as const)(
    "keeps a migrated task outside the withdrawal scope (%s)",
    (state) => {
      const f = journal();
      f.admit();
      const registry = registerDelegatedCopy(f);
      expect(f.migration.prepare(f.target, f.copy)).toBe("copied");
      expect(finishCut(f.migration, f.target, f.copy, 4)()).toBe(true);

      registry.updateReports("lead", (_lead, _keys, db) => {
        if (state === "started") {
          db.prepare("UPDATE orchestration_worker_tasks SET turn_id=? WHERE request_id=?").run(
            "running-turn",
            f.copy.requestId,
          );
        } else if (state === "user continuation") {
          db.prepare("UPDATE orchestration_worker_tasks SET source=? WHERE request_id=?").run(
            "user-continue",
            f.copy.requestId,
          );
        } else if (state === "prepared admission") {
          db.prepare(
            "UPDATE managed_commands SET phase='prepared', result=NULL WHERE request_id=?",
          ).run(f.copy.requestId);
        } else {
          expect(
            withdrawWorkerQueue(
              db,
              "lead",
              { id: "lane", sessionId: f.target.sessionId },
              {
                requestId: f.copy.requestId,
              },
            ),
          ).toEqual([]);
        }
      });
      const receipt = () =>
        readControlReceipt(f.root, { requestId: f.copy.requestId, deviceId: "device-a" });
      const original = receipt();
      if (state !== "end of a loop") expect(registry.remove("lead")).toBe(true);
      expect(f.store.peek(f.target.key)?.work).toMatchObject([
        { status: "pending", originRequestId: f.copy.requestId, input: f.copy.content },
      ]);
      expect(receipt()).toEqual(original);
    },
  );

  it.each([true, false])(
    "keeps an unconfirmed cut paused (promoted before release=%s)",
    (before) => {
      const f = journal();
      f.admit({}, "unknown");
      const registry = registerDelegatedCopy(f);
      expect(f.migration.prepare(f.target, f.copy)).toBe("copied");
      expect(f.migration.claimCut(f.target, f.copy)).not.toBe(false);
      const receipt = () =>
        readControlReceipt(f.root, {
          requestId: f.copy.requestId,
          deviceId: "device-a",
        });
      const original = receipt();
      if (!before) expect(registry.remove("lead")).toBe(true);
      f.migration.notePresence(f.target, f.copy.requestId, "absent");
      f.advance(10_000);
      f.migration.notePresence(f.target, f.copy.requestId, "absent");
      if (before) expect(registry.remove("lead")).toBe(true);
      expect(f.store.peek(f.target.key)).toMatchObject({
        paused: true,
        queueResumeRequired: true,
        reason: unconfirmedQueuePause,
        work: [
          {
            status: "pending",
            originRequestId: f.copy.requestId,
            dshQueueMigration: { requestId: f.copy.requestId, cursor: null },
          },
        ],
      });
      expect(receipt()).toEqual(original);
    },
  );

  it("retires a consumed copy during the native take window without publishing another input", () => {
    const f = journal();
    f.admit();
    f.migration.prepare(f.target, f.copy);
    f.migration.claimCut(f.target, f.copy);
    f.migration.notePresence(f.target, f.copy.requestId, "absent");
    f.advance(9_999);
    f.migration.notePresence(f.target, f.copy.requestId, "consumed");
    expect(f.migration.read(f.target, f.copy.requestId)).toMatchObject({
      phase: "consumed",
      copy: null,
    });
    expect(f.store.peek(f.target.key)?.work ?? []).toEqual([]);
  });

  it("promotes an unresolved cut as paused after a bounded window across restart", () => {
    const f = journal();
    f.admit();
    f.migration.prepare(f.target, f.copy);
    f.migration.claimCut(f.target, f.copy);
    const { reopened, journal: next } = f.restart();
    next.notePresence(f.target, f.copy.requestId, "absent");
    f.advance(9_999);
    next.notePresence(f.target, f.copy.requestId, "absent");
    expect(reopened.peek(f.target.key)?.work ?? []).toEqual([]);
    f.advance(1);
    next.notePresence(f.target, f.copy.requestId, "absent");
    expect(reopened.peek(f.target.key)).toMatchObject({
      paused: true,
      queueResumeRequired: true,
      reason: unconfirmedQueuePause,
      work: [{ status: "pending", originRequestId: f.copy.requestId }],
    });
  });

  it("keeps a copied draft while native absence cannot prove consumption or custody", () => {
    const f = journal();
    f.admit();
    expect(f.migration.prepare(f.target, f.copy)).toBe("copied");
    f.migration.notePresence(f.target, f.copy.requestId, "absent");
    f.advance(600_000);
    const { reopened, journal: next } = f.restart();
    next.notePresence(f.target, f.copy.requestId, "absent");
    expect(next.read(f.target, f.copy.requestId)).toMatchObject({ phase: "copied", copy: f.copy });
    expect(reopened.peek(f.target.key)?.work ?? []).toEqual([]);

    next.notePresence(f.target, f.copy.requestId, "consumed");
    expect(next.read(f.target, f.copy.requestId)).toMatchObject({ phase: "consumed", copy: null });
    expect(reopened.peek(f.target.key)?.work ?? []).toEqual([]);
  });

  it("preserves a recovering migration draft until a real cut receipt and an explicit resume", async () => {
    const f = journal();
    f.admit();
    expect(f.migration.prepare(f.target, f.copy)).toBe("copied");
    const claim = f.migration.claimCut(f.target, f.copy);
    expect(claim).not.toBe(false);
    if (!claim) throw new Error("missing original cut claim");
    f.migration.notePresence(f.target, f.copy.requestId, "absent");
    f.advance(10_000);
    f.migration.notePresence(f.target, f.copy.requestId, "absent");

    const nativeWrites: unknown[] = [];
    const send = vi.fn<ConstructorParameters<typeof SerialSessionQueue>[4]>(
      async (request, beforeWrite) =>
        acceptScheduledFixture(
          f.root,
          queuedSendRequest(
            {
              requestId: String(request.requestId),
              sessionId: String(request.sessionId),
              deviceId: String(request.deviceId),
              runtimeBootId: String(request.runtimeBootId),
              expectedRevision: Number(request.expectedRevision),
            },
            request.input ?? request.text,
          ),
          f.target.workspaceId,
          "dsh-follower",
          beforeWrite,
          () => nativeWrites.push(request.input),
        ),
    );
    const queue = new SerialSessionQueue(
      f.root,
      "after",
      () => ({ ...f.target, agent: "deepseek-harness" }),
      async () => ({
        sessionId: f.target.sessionId,
        workspaceId: f.target.workspaceId,
        runtimeBootId: "after",
        revision: 4,
        queuedCount: 0,
        status: "idle",
        sendEnabled: true,
      }),
      send,
    );
    const resume = () =>
      queue.control({
        requestId: randomUUID(),
        operation: "queue-resume",
        sessionId: f.target.sessionId,
        deviceId: "device-a",
        runtimeBootId: "after",
        expectedRevision: 4,
        experimentalEnabled: true,
      });
    const migration = new DshQueueMigration(queue.stateStore);
    const source = () => migration.read(f.target, f.copy.requestId);
    const [draft] = queue.list(f.target.sessionId).data;
    expect(source()).toMatchObject({ cutCursor: null });
    expect(await resume()).toMatchObject({
      accepted: false,
      reason: "control-outcome-unconfirmed",
    });
    expect((await queue.scheduleList())[0]?.next).toBeNull();
    expect(send).not.toHaveBeenCalled();

    // An older host could remove the pause despite the unresolved source.
    seedSerialQueueFixture(queue.stateStore, queue.scope(f.target.sessionId)!.key, (state) => {
      state.paused = false;
      state.reason = null;
      delete state.queueResumeRequired;
    });
    expect((await queue.scheduleList())[0]?.next).toBeNull();
    expect(queue.list(f.target.sessionId).paused).toBe(false);
    expect(migration.finishCut(f.target, claim, 4)).toBe(true);
    expect(migration.finishCut(f.target, claim, 4)).toBe(true);
    expect(source()).toMatchObject({ cutCursor: 4 });
    expect(queue.list(f.target.sessionId)).toMatchObject({
      paused: true,
      data: [{ id: draft!.id, clientUserMessageId: f.copy.requestId }],
    });
    expect((await queue.scheduleList())[0]?.next).toBeNull();
    expect(send).not.toHaveBeenCalled();

    expect(await resume()).toMatchObject({ accepted: true });
    const [scheduled] = await queue.scheduleList();
    expect(scheduled?.next?.itemId).toBe(draft!.id);
    const dispatch = {
      requestId: scheduled!.next!.requestId,
      itemId: scheduled!.next!.itemId,
      sessionId: f.target.sessionId,
      deviceId: "device-a",
      runtimeBootId: "after",
      expectedRevision: 4,
    };
    const prepared = await queue.schedule({ ...dispatch, operation: "schedule-prepare" });
    expect(
      await queue.schedule({
        ...dispatch,
        operation: "schedule-dispatch",
        permitId: prepared.permitId,
      }),
    ).toMatchObject({ accepted: true });
    expect(send).toHaveBeenCalledOnce();
    expect(nativeWrites).toEqual([f.copy.content]);
    expect(queue.list(f.target.sessionId).data).toEqual([]);
  });

  it("makes persistently unknown cuts visible and paused at the deadline after restart", async () => {
    const f = journal();
    f.admit();
    f.migration.prepare(f.target, f.copy);
    f.migration.claimCut(f.target, f.copy);
    const connection = {
      pendingRequests: async () => [],
      presence: vi.fn(async () => "unknown"),
      copy: vi.fn(),
      cut: vi.fn(),
    };
    await expect(migrateDshQueue(f.migration, f.target, connection)).resolves.toBe(false);
    f.advance(599_999);
    const { reopened, journal: next } = f.restart();
    await expect(migrateDshQueue(next, f.target, connection)).resolves.toBe(false);
    expect(reopened.peek(f.target.key)?.work ?? []).toEqual([]);
    f.advance(1);
    await expect(migrateDshQueue(next, f.target, connection)).resolves.toBe(true);
    expect(reopened.peek(f.target.key)).toMatchObject({
      paused: true,
      queueResumeRequired: true,
      reason: unconfirmedQueuePause,
      work: [{ status: "pending", originRequestId: f.copy.requestId }],
    });
    expect(connection.cut).not.toHaveBeenCalled();
  });

  it("ships the cut only for a host-owned request with a durable copy and intent", async () => {
    const f = journal();
    f.admit();
    const user = randomUUID();
    const connection = {
      pendingRequests: async () => [user, f.copy.requestId],
      copy: vi.fn(async (requestIds: string[]) => {
        expect(requestIds).toEqual([f.copy.requestId]);
        return [f.copy];
      }),
      cut: vi.fn(async (item) => {
        expect(item).toEqual(f.copy);
        expect(f.restart().journal.read(f.target, item.requestId)).toMatchObject({
          phase: "cutting",
          copy: f.copy,
        });
        expect(f.store.peek(f.target.key)?.work ?? []).toEqual([]);
        return { status: "removed", cursor: 5 };
      }),
      presence: vi.fn(async () => "absent"),
    };
    await expect(migrateDshQueue(f.migration, f.target, connection)).resolves.toBe(true);
    expect(connection.cut).toHaveBeenCalledOnce();
    expect(connection.presence).not.toHaveBeenCalled();
    expect(f.store.peek(f.target.key)?.work).toMatchObject([
      {
        originRequestId: f.copy.requestId,
        dshQueueMigration: { requestId: f.copy.requestId, cursor: 5 },
      },
    ]);
  });

  it.each(["changed", "absent", "unknown"] as const)(
    "keeps native work followed by the reclaimed suffix when a middle cut is %s",
    async (failure) => {
      const f = journal();
      const original = Array.from({ length: 3 }, (_, position) =>
        signCopy({
          ...f.copy,
          id: `native-${position}`,
          requestId: randomUUID(),
          position,
        }),
      );
      for (const { requestId } of original) f.admit({}, "accepted", requestId);
      const ids = original.map(({ requestId }) => requestId);
      const pending = [...ids];
      const middle = ids[1];
      let fail = true;
      let cursor = 4;
      const connection = {
        pendingRequests: async () => [...pending],
        copy: async (requestIds: string[]) =>
          original.filter(({ requestId }) => requestIds.includes(requestId)),
        cut: vi.fn(async ({ requestId }) => {
          if (fail && requestId === middle) {
            if (failure !== "changed") pending.splice(pending.indexOf(requestId), 1);
            return { status: failure === "changed" ? "changed" : "unknown" };
          }
          const at = pending.indexOf(requestId);
          expect(at).toBeGreaterThanOrEqual(0);
          pending.splice(at, 1);
          return { status: "removed", cursor: cursor++ };
        }),
        presence: async (requestId: string) =>
          pending.includes(requestId) ? "queued" : failure === "unknown" ? "unknown" : "absent",
      };
      const hostIds = (store: ClaudeHostStateStore) =>
        (store.peek(f.target.key)?.work ?? []).map(({ originRequestId }) => originRequestId);

      await expect(migrateDshQueue(f.migration, f.target, connection)).resolves.toBe(false);
      expect(connection.cut.mock.calls.map(([item]) => item.requestId)).toEqual([ids[2], middle]);
      expect(hostIds(f.store)).toEqual([ids[2]]);
      expect(pending).toEqual(failure === "changed" ? ids.slice(0, 2) : ids.slice(0, 1));

      const { reopened, journal: next } = f.restart();
      fail = false;
      if (failure !== "changed") {
        await expect(migrateDshQueue(next, f.target, connection)).resolves.toBe(false);
        expect(pending).toEqual(ids.slice(0, 1));
        expect(hostIds(reopened)).toEqual([ids[2]]);
        f.advance(failure === "unknown" ? 600_000 : 10_000);
      }
      await expect(migrateDshQueue(next, f.target, connection)).resolves.toBe(true);
      expect(pending).toEqual([]);
      expect(hostIds(reopened)).toEqual(ids);
      if (failure !== "changed")
        expect(reopened.peek(f.target.key)).toMatchObject({
          paused: true,
          reason: unconfirmedQueuePause,
        });
    },
  );
});
