// @vitest-environment node
import { randomUUID } from "node:crypto";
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
import { serialPersonalQueueIsVerified } from "../../../packages/backend/src/sessions/personal-queue-attempt-facts";
import {
  serialQueuePrefix,
  withdrawWorkerQueue,
} from "../../../packages/backend/src/sessions/worker-queue-withdrawal";
import { unconfirmedQueuePause } from "../../../packages/backend/src/agents/claude/claude-schedule-recovery";
import {
  DshQueueMigration,
  migrateDshQueue,
} from "../../../packages/backend/src/agents/dsh/dsh-queue-migration";
import {
  claimManagedCommand,
  dispatchManagedCommand,
  finishManagedCommand,
  observeManagedCommandResolutions,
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

  function journal() {
    const root = mkdtempSync(path.join(tmpdir(), "agentkib-dsh-queue-migration-"));
    fixtures.push(root);
    const target = {
      sessionId: "session",
      nativeId: "native",
      workspaceId: "workspace",
      key: `${serialQueuePrefix}session:${"f".repeat(64)}`,
    };
    const copy = {
      id: "queue-native",
      requestId: randomUUID(),
      cursor: 3,
      position: 0,
      signature: "a".repeat(64),
      content: [{ type: "text" as const, text: "queued work" }],
    };
    let now = 1_000;
    const clock = () => now;
    const store = new ClaudeHostStateStore(root, "before", { requireQueueConfirmation: true });
    const migration = new DshQueueMigration(store, clock);
    const admit = (
      overrides: Record<string, unknown> = {},
      outcomes = "accepted",
      requestId = copy.requestId,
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
        queuedSubmission: { id: copy.id },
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
    expect(next.claimCut(f.target, f.copy)).toBe(true);
    expect(next.finishCut(f.target, f.copy, 3)).toBe(false);
    expect(next.finishCut(f.target, f.copy, 4)).toBe(true);
    expect(next.finishCut(f.target, f.copy, 4)).toBe(true);
    expect(reopened.peek(f.target.key)?.work).toMatchObject([
      { originRequestId: f.copy.requestId, originDeviceId: "device-a", input: f.copy.content },
    ]);
    expect(next.read(f.target, f.copy.requestId)).toMatchObject({ phase: "reclaimed", copy: null });
    expect(next.prepare(f.target, f.copy)).toBe("recut");
  });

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
      expect(f.migration.claimCut(f.target, f.copy)).toBe(true);
      expect(f.migration.finishCut(f.target, f.copy, 4)).toBe(true);
      const { reopened } = f.restart();
      reopened.update(f.target.key, (state, db) => {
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
        expect(f.migration.claimCut(f.target, f.copy)).toBe(true);
      if (phase === "reclaimed") {
        const registry = registerDelegatedCopy(f);
        expect(registry.remove("lead")).toBe(true);
        expect(f.migration.finishCut(f.target, f.copy, 4)).toBe(true);
      }
      if (phase === "consumed" || phase === "discarded")
        f.migration.notePresence(
          f.target,
          f.copy.requestId,
          phase === "consumed" ? "consumed" : "absent",
        );
      const { reopened, journal: next } = f.restart();
      expect(next.read(f.target, f.copy.requestId)).toMatchObject({ phase, queueId: reserved });
      expect(reopened.peek(f.target.key)?.work ?? []).toEqual([]);
      const nearby = { ...f.copy, id: "native-neighbor", requestId: randomUUID() };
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
      f.store.update(otherKey, (_state, db) => {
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

    f.store.update(otherKey, (_state, db) => {
      db.prepare("DELETE FROM dsh_queue_migrations WHERE scope=?").run(otherKey);
    });
    expect(f.migration.claimCut(f.target, f.copy)).toBe(true);
    addConflict();
    expect(f.migration.finishCut(f.target, f.copy, 4)).toBe(false);
    expect(f.store.peek(f.target.key)?.work ?? []).toEqual([]);
    expect(f.migration.read(f.target, f.copy.requestId)).toMatchObject({
      phase: "cutting",
      queueId: original.queueId,
      cutCursor: 4,
      copy: f.copy,
    });
  });

  it.each(["original command", "reserved item", "existing command"])(
    "keeps the confirmed native cut and copy when a new dispatch number equals the %s",
    async (collision) => {
      const f = journal();
      f.admit();
      const existingRequest = randomUUID();
      f.admit({}, "accepted", existingRequest);
      expect(f.migration.prepare(f.target, f.copy)).toBe("copied");
      const reserved = f.migration.read(f.target, f.copy.requestId)!.queueId;
      expect(f.migration.claimCut(f.target, f.copy)).toBe(true);
      const occupied =
        collision === "original command"
          ? f.copy.requestId
          : collision === "reserved item"
            ? (reserved as ReturnType<typeof randomUUID>)
            : existingRequest;
      vi.mocked(randomUUID).mockReturnValueOnce(occupied);

      expect(f.migration.finishCut(f.target, f.copy, 5)).toBe(false);
      expect(f.store.peek(f.target.key)?.work ?? []).toEqual([]);
      expect(f.migration.read(f.target, f.copy.requestId)).toMatchObject({
        phase: "cutting",
        queueId: reserved,
        cutCursor: 5,
        copy: f.copy,
      });
      expect(f.migration.claimCut(f.target, f.copy)).toBe(false);
      expect(f.migration.finishCut(f.target, f.copy, 4)).toBe(false);
      expect(f.migration.finishCut(f.target, f.copy, 5)).toBe(false);

      const { reopened, journal: next } = f.restart();
      const nearby = { ...f.copy, id: "native-neighbor", requestId: randomUUID() };
      f.admit({}, "accepted", nearby.requestId);
      const pending = [nearby.requestId, f.copy.requestId];
      const connection = {
        pendingRequests: async () => pending,
        presence: vi.fn(async () => "absent"),
        copy: vi.fn(async () => [nearby, f.copy]),
        cut: vi.fn(),
      };
      await expect(migrateDshQueue(next, f.target, connection)).resolves.toBe(false);
      pending.pop();
      for (const presence of ["queued", "consumed", "unknown", "absent"] as const)
        next.notePresence(f.target, f.copy.requestId, presence);
      await expect(migrateDshQueue(next, f.target, connection)).resolves.toBe(false);
      expect(next.finishCut(f.target, f.copy, 5)).toBe(false);
      expect(next.claimCut(f.target, f.copy)).toBe(false);
      expect(connection.copy).not.toHaveBeenCalled();
      expect(connection.cut).not.toHaveBeenCalled();
      expect(connection.presence).not.toHaveBeenCalled();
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
        vi.mocked(randomUUID).mockReturnValueOnce(f.copy.requestId);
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
      expect(f.migration.claimCut(f.target, f.copy)).toBe(true);
      if (cutFirst) expect(f.migration.finishCut(f.target, f.copy, 4)).toBe(true);
      if (removeWorker) registry.update("lead", (lead) => (lead.lanes = []));
      else expect(registry.remove("lead")).toBe(true);
      if (!cutFirst) expect(f.migration.finishCut(f.target, f.copy, 4)).toBe(true);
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
    expect(f.migration.claimCut(target, f.copy)).toBe(true);
    expect(f.migration.finishCut(target, f.copy, 4)).toBe(true);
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
      expect(f.migration.claimCut(f.target, f.copy)).toBe(true);
      expect(f.migration.finishCut(f.target, f.copy, 4)).toBe(true);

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
      expect(f.migration.claimCut(f.target, f.copy)).toBe(true);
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
      const original = Array.from({ length: 3 }, (_, position) => ({
        ...f.copy,
        id: `native-${position}`,
        requestId: randomUUID(),
        position,
      }));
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
