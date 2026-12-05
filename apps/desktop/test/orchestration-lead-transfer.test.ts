// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectAgentLeadTransferInput } from "@agentkib/runtime-protocol";
import { readControlReceipt } from "../../../packages/backend/src/control-receipt";
import {
  claimManagedCommand,
  finishManagedCommand,
  openManagedLedger,
} from "../../../packages/backend/src/managed-ledger";
import {
  LeadRegistry,
  defaultLeadScope,
  type Lane,
  type Lead,
} from "../../../packages/backend/src/orchestration-registry";
import { OrchestrationService } from "../../../packages/backend/src/orchestration-service";
import {
  bindUserTodoReply,
  mutateUserTodo,
  reconcileUserTodoReplies,
} from "../../../packages/backend/src/orchestration/user-todo-actions";
import { UserTodoService } from "../../../packages/backend/src/orchestration/user-todo-service";
import { WorkerReviewLedger } from "../../../packages/backend/src/worker-review/ledger";
import { activationWorkTable } from "../../../packages/backend/src/sessions/provider-activation-work";

describe("Project Agent lead transfer", () => {
  const source = "lead-source";
  const target = "lead-target";
  const deviceId = "device-owner";
  const createdAt = "2026-12-04T12:00:00.000Z";
  const bootId = "boot-fixture";
  const lane = {
    id: "lane-one",
    name: "worker-1",
    sessionId: "worker-one",
    agent: "claude",
    workspaceId: "workspace-a",
    policyId: null,
    title: "Task in flight",
    createdAt: "2026-12-04T12:01:00.000Z",
    reportedTurns: ["turn-a"],
    lastReport: null,
    positionId: "review",
    temporaryTeamCover: 7,
  } satisfies Lane & { positionId: string; temporaryTeamCover: number };
  const tables = [
    "orchestration_report_keys",
    "orchestration_worker_reviews",
    "orchestration_worker_tasks",
    "orchestration_worker_turn_aliases",
  ];
  let root: string;
  let registry: LeadRegistry;
  let database: NonNullable<ReturnType<typeof openManagedLedger>>;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "agentkib-lead-transfer-"));
    registry = new LeadRegistry(root, bootId);
    registry.create({
      sessionId: source,
      deviceId,
      createdAt,
      scope: defaultLeadScope(["workspace-a"]),
      paused: true,
      reason: "user-paused",
    });
    registry.registerWorkers(source, () => [lane], null);
    database = openManagedLedger(root)!;
  });
  afterEach(() => {
    database?.close();
    rmSync(root, { recursive: true, force: true });
  });

  const input = (sessionId = source): ProjectAgentLeadTransferInput => {
    const current = registry.get(sessionId)!;
    return {
      operation: "lead-transfer",
      sessionId,
      targetSessionId: target,
      requestId: randomUUID(),
      expectedRevision: current.revision,
      expectedLeadCreatedAt: current.createdAt,
    };
  };
  const context = (targetWorkspaceId = "workspace-a") => ({
    deviceId,
    sourceWorkspaceId: "workspace-a",
    targetWorkspaceId,
    assertCurrent: vi.fn(),
  });
  const lead = (id: string) => {
    const row = database
      .prepare("SELECT record FROM orchestration_leads WHERE session_id=?")
      .get(id);
    return (
      row && (JSON.parse(String(row.record)) as Lead & { teamRevision?: number; tier?: number })
    );
  };

  it.each(["workspace-a", "workspace-b"])(
    "moves the entire team and its durable keys from a single write transaction (%s)",
    (targetWorkspaceId) => {
      const crossWorkspace = targetWorkspaceId === "workspace-b";
      new WorkerReviewLedger(database);
      database.exec(activationWorkTable);
      database.exec(`CREATE TABLE user_todos(id TEXT PRIMARY KEY, workspace_id TEXT,
        state TEXT, revision INTEGER, record TEXT NOT NULL);
        CREATE TABLE claude_host_states(session_id TEXT PRIMARY KEY, record TEXT NOT NULL);`);
      const todo = database.prepare("INSERT INTO user_todos VALUES (?, 'workspace-a', ?, 1, ?)");
      for (const [id, state, leadCreatedAt] of [
        ["open", "open", createdAt],
        ["chosen", "chosen", createdAt],
        ["done", "done", createdAt],
        ["old", "open", "2026-12-01T12:00:00.000Z"],
      ]) {
        todo.run(
          id,
          state,
          JSON.stringify({
            origin: { leadSessionId: source, leadCreatedAt },
            revision: 1,
            ...(id === "chosen" && {
              reply: { requestId: "todo-reply", operation: "send", deviceId },
            }),
          }),
        );
      }
      // A real registered Worker queue item and its accepted receipt would be withdrawn by release().
      const queue = {
        version: 1,
        revision: 1,
        work: [
          {
            id: "queue-item",
            originRequestId: "worker-queue",
            requestId: "worker-attempt",
            originDeviceId: deviceId,
            deviceId,
            kind: "queue",
            status: "pending",
            input: "original task",
          },
        ],
      };
      database
        .prepare("INSERT INTO claude_host_states VALUES (?,?)")
        .run(lane.sessionId, JSON.stringify(queue));
      database
        .prepare(
          "INSERT INTO orchestration_worker_tasks VALUES (?, ?, 'worker-queue', 'worker-send', NULL)",
        )
        .run(source, lane.id);
      database
        .prepare("INSERT INTO orchestration_worker_turn_aliases VALUES (?, ?, 'alias-a', 'turn-a')")
        .run(source, lane.id);
      database
        .prepare("INSERT INTO orchestration_report_keys VALUES (?, ?, 'turn-a')")
        .run(source, lane.id);
      database
        .prepare("INSERT INTO orchestration_worker_reviews VALUES (?, 'x-review', 1, 0, NULL, ?)")
        .run(
          source,
          JSON.stringify({ leadId: source, exchange: "x-review", requestId: "review-request" }),
        );
      const command = database.prepare(
        "INSERT INTO managed_commands(request_id,session_id,fingerprint,phase,result,device_id,evidence) VALUES (?,?,?,'resolved',?,?,?)",
      );
      command.run(
        "worker-queue",
        lane.sessionId,
        "worker",
        JSON.stringify({ accepted: true, queuedSubmission: { id: "queue-item" } }),
        deviceId,
        JSON.stringify({ operation: "queue-add", executionMode: "claude-managed" }),
      );
      command.run(
        "todo-reply",
        source,
        "reply",
        JSON.stringify({ accepted: true }),
        deviceId,
        JSON.stringify({ operation: "send" }),
      );
      database
        .prepare(
          "INSERT INTO provider_activation_work VALUES ('lead', ?, ?), ('report', ?, 'report-proof'), ('queue', ?, 'queue-proof')",
        )
        .run(source, createdAt, source, source);
      database
        .prepare(
          "UPDATE orchestration_leads SET record=json_set(record,'$.tier',2,'$.teamRevision',9) WHERE session_id=?",
        )
        .run(source);

      const original = lead(source)!;
      const receipts = database.prepare("SELECT * FROM managed_commands ORDER BY request_id").all();
      const request = input();
      const ctx = context(targetWorkspaceId);
      const result = registry.transfer(request, ctx);
      expect(result).toMatchObject({
        accepted: true,
        completed: true,
        controlOutcome: "accepted",
        sessionId: source,
        targetSessionId: target,
        requestId: request.requestId,
        revision: original.revision + 1,
      });
      expect(Date.parse(result.createdAt)).toBeGreaterThan(Date.parse(createdAt));
      expect(lead(source)).toBeUndefined();
      const { temporaryTeamCover: _cover, ...crossWorkspaceLane } = lane;
      expect(lead(target)).toEqual({
        ...original,
        sessionId: target,
        createdAt: result.createdAt,
        previousLeadSessionId: source,
        transferredAt: expect.any(String),
        revision: result.revision,
        lanes: [crossWorkspace ? crossWorkspaceLane : lane],
        teamRevision: crossWorkspace ? 10 : 9,
      });
      const leadTables = database
        .prepare(`SELECT DISTINCT s.name FROM sqlite_schema s, pragma_table_info(s.name) c
          WHERE s.type='table' AND c.name='lead_id' ORDER BY s.name`)
        .all()
        .map(({ name }) => name);
      expect(leadTables).toEqual(tables);
      for (const table of tables) {
        expect(database.prepare(`SELECT lead_id FROM ${table}`).all()).toEqual([
          { lead_id: target },
        ]);
      }
      expect(
        database
          .prepare(
            "SELECT json_extract(record, '$.leadId') AS leadId FROM orchestration_worker_reviews",
          )
          .get(),
      ).toEqual({ leadId: target });
      expect(
        database
          .prepare("SELECT record FROM claude_host_states WHERE session_id=?")
          .get(lane.sessionId)?.record,
      ).toBe(JSON.stringify(queue));
      expect(
        database
          .prepare("SELECT * FROM managed_commands WHERE request_id<>? ORDER BY request_id")
          .all(request.requestId),
      ).toEqual(receipts);
      const todos = database
        .prepare("SELECT id,workspace_id,revision,record FROM user_todos ORDER BY id")
        .all();
      for (const entry of todos) {
        const moved = entry.id === "open" || entry.id === "chosen";
        expect(entry.workspace_id).toBe("workspace-a");
        expect(entry.revision).toBe(moved ? 2 : 1);
        const payload = JSON.parse(String(entry.record));
        expect(payload.revision).toBe(entry.revision);
        expect(payload.origin).toEqual({
          leadSessionId: moved ? target : source,
          leadCreatedAt: moved
            ? result.createdAt
            : entry.id === "old"
              ? "2026-12-01T12:00:00.000Z"
              : createdAt,
        });
        if (entry.id === "chosen")
          expect(payload.reply).toEqual({
            requestId: "todo-reply",
            operation: "send",
            deviceId,
            targetSessionId: source,
          });
      }
      expect(
        database.prepare("SELECT * FROM provider_activation_work ORDER BY kind").all(),
      ).toEqual([
        { kind: "lead", owner: target, item: result.createdAt },
        { kind: "queue", owner: source, item: "queue-proof" },
        { kind: "report", owner: target, item: "report-proof" },
      ]);
      expect(new LeadRegistry(root, "new-boot").transfer(request, ctx)).toEqual(result);
      expect(readControlReceipt(root, { requestId: request.requestId, deviceId })).toMatchObject({
        found: true,
        operation: "lead-transfer",
        status: "accepted",
        ack: result,
      });
      expect(
        readControlReceipt(root, { requestId: request.requestId, deviceId: "other-device" }),
      ).toMatchObject({ found: false });
      expect(() => registry.transfer({ ...request, targetSessionId: "different" }, ctx)).toThrow(
        "request-id-reused-with-different-input",
      );
      expect(() => registry.transfer(request, { ...ctx, deviceId: "other-device" })).toThrow(
        "request-id-reused-with-different-input",
      );
    },
  );

  it("keeps the source and receipt unchanged on write failure, then can retry", () => {
    registry.update(source, (record) => {
      record.reportDeliveries = [
        { reportId: "report-open", text: "Waiting to send", notBefore: Date.now() + 60_000 },
      ];
    });
    const request = input();
    const original = lead(source);
    database
      .prepare("INSERT INTO orchestration_report_keys VALUES (?, ?, 'turn-a')")
      .run(source, lane.id);
    database.exec(`CREATE TRIGGER fail_transfer BEFORE DELETE ON orchestration_leads
      BEGIN SELECT RAISE(ABORT, 'fixture transfer failed'); END;`);
    expect(() => registry.transfer(request, context())).toThrow("fixture transfer failed");
    expect(lead(source)).toEqual(original);
    expect(lead(target)).toBeUndefined();
    expect(database.prepare("SELECT lead_id FROM orchestration_report_keys").get()).toEqual({
      lead_id: source,
    });
    expect(
      database
        .prepare("SELECT request_id FROM managed_commands WHERE request_id=?")
        .get(request.requestId),
    ).toBeUndefined();
    database.exec("DROP TRIGGER fail_transfer");
    expect(registry.transfer(request, context()).accepted).toBe(true);
    expect(lead(target)?.lanes).toEqual([lane]);
  });

  it("seals an open batch during transfer so the next lead can drain it before its deadline", async () => {
    const reportId = randomUUID();
    const deadline = Date.now() + 60_000;
    registry.update(source, (record) => {
      record.paused = false;
      record.reason = null;
      record.reportDeliveries = [
        { reportId, text: "Completed before transfer", notBefore: deadline },
      ];
    });
    const sent = Promise.withResolvers<void>();
    const delivered = vi.fn(() => {
      sent.resolve();
      return false;
    });
    const service = new OrchestrationService(
      root,
      bootId,
      {
        control: async () => ({}),
        live: async () => ({}),
        events: async () => [],
        session: () => ({ agent: "claude", workspaceId: "workspace-a", title: null }),
        workspaces: () => [{ id: "workspace-a", name: "Fixture" }],
      },
      () => true,
      delivered,
    );
    try {
      service.registry.transfer(input(), context());
      expect(lead(target)?.reportDeliveries).toEqual([
        { reportId, text: "Completed before transfer", batchDeadline: deadline },
      ]);
      service.terminalLeadAttached(target);
      await sent.promise;
      expect(lead(target)?.reportDeliveries).toEqual([]);
      expect(delivered).toHaveBeenCalledExactlyOnceWith(
        target,
        deviceId,
        "Completed before transfer",
        expect.any(Function),
        reportId,
        expect.anything(),
      );
    } finally {
      await service.close();
    }
  });

  function chooseUserTodo() {
    const workspaceId = "workspace-a";
    const service = new UserTodoService(root, {
      session: () => ({ workspaceId }),
      changed: () => {},
    });
    const todo = service.store.write((writes) =>
      writes.create({
        workspaceId,
        origin: { leadSessionId: source, leadCreatedAt: createdAt },
        kind: "decision",
        title: "Choose a build",
        body: "Choose a build for review",
        urgency: "normal",
        options: [
          { id: "a", label: "Alpha" },
          { id: "b", label: "Beta" },
        ],
      }),
    );
    const choice = (revision: number) => ({
      id: todo.id,
      requestId: randomUUID(),
      action: "choose",
      revision,
      optionId: "a",
    });
    const dispatch = mutateUserTodo(
      service,
      choice(todo.revision),
      [workspaceId],
      deviceId,
    ).dispatch!;
    return { service, todo, dispatch, choice, workspaceId };
  }

  it.each([
    ["send", true],
    ["queue-add", true],
    ["send", false],
  ] as const)(
    "settles a transferred todo against its original %s receipt (accepted=%s)",
    (operation, accepted) => {
      const { service, todo, dispatch, workspaceId } = chooseUserTodo();
      expect(
        bindUserTodoReply(service, workspaceId, todo.id, deviceId, dispatch.requestId, operation),
      ).toBe(true);
      claimManagedCommand(root, dispatch.requestId, source, "fixture", deviceId, { operation });
      const first = registry.transfer(input(), context());
      const second = registry.transfer(
        {
          ...input(first.targetSessionId),
          targetSessionId: "lead-third",
        },
        context(),
      );

      const restarted = new UserTodoService(root, service.host);
      reconcileUserTodoReplies(restarted);
      expect(restarted.store.get(todo)).toMatchObject({
        state: "chosen",
        origin: { leadSessionId: second.targetSessionId, leadCreatedAt: second.createdAt },
        delivery: { state: "unknown" },
      });
      finishManagedCommand(
        root,
        dispatch.requestId,
        accepted
          ? { accepted: true, controlOutcome: "accepted" }
          : { accepted: false, controlOutcome: "not-dispatched", reason: "session-busy" },
      );
      reconcileUserTodoReplies(restarted);
      expect(restarted.store.get(todo)).toMatchObject(
        accepted
          ? {
              state: "done",
              delivery: { state: "accepted", ...(operation === "queue-add" && { queued: true }) },
            }
          : { state: "open", delivery: { state: "not-dispatched", reason: "session-busy" } },
      );
      expect(restarted.store.get(todo)?.reply).toBeUndefined();
    },
  );

  it("reopens a transferred choice before dispatch binding, so the old request cannot proceed", () => {
    const { service, todo, dispatch, choice, workspaceId } = chooseUserTodo();
    const result = registry.transfer(input(), context());
    expect(
      bindUserTodoReply(service, workspaceId, todo.id, deviceId, dispatch.requestId, "send"),
    ).toBe(false);
    const moved = service.store.get(todo)!;
    expect(moved).toMatchObject({
      state: "open",
      origin: { leadSessionId: target, leadCreatedAt: result.createdAt },
      delivery: { state: "not-dispatched", reason: "stale_state" },
    });
    expect(moved.reply).toBeUndefined();
    expect(moved.choice).toBeUndefined();
    expect(
      mutateUserTodo(service, choice(moved.revision), [workspaceId], deviceId).dispatch,
    ).toMatchObject({ sessionId: target });
  });

  it.each(["source", "target"] as const)(
    "refuses a transfer while the %s is being deleted and leaves no receipt",
    (side) => {
      const request = input();
      const original = lead(source);
      const release = registry.admitSessionDelete(
        side === "source" ? source : target,
        side === "target",
      )!;
      try {
        expect(() => registry.transfer(request, context())).toThrow("session-busy");
        expect(lead(source)).toEqual(original);
        expect(lead(target)).toBeUndefined();
        expect(readControlReceipt(root, { requestId: request.requestId, deviceId })).toMatchObject({
          found: false,
        });
      } finally {
        release();
      }
      expect(registry.transfer(request, context()).accepted).toBe(true);
    },
  );

  it("rechecks authorization before replaying an accepted transfer", () => {
    const request = input();
    const result = registry.transfer(request, context());
    const revoked = {
      ...context(),
      assertCurrent: () => {
        throw new Error("workspace-not-authorized");
      },
    };
    expect(() => registry.transfer(request, revoked)).toThrow("workspace-not-authorized");
    expect(registry.transfer(request, context())).toEqual(result);
  });

  it("checks source version, current authorization and target membership before changing either side", () => {
    const request = input();
    expect(() =>
      registry.transfer({ ...request, expectedRevision: request.expectedRevision - 1 }, context()),
    ).toThrow("stale_state");
    expect(() =>
      registry.transfer({ ...request, expectedLeadCreatedAt: "older-generation" }, context()),
    ).toThrow("stale_state");
    const revoked = {
      ...context(),
      assertCurrent: () => {
        throw new Error("workspace-not-authorized");
      },
    };
    expect(() => registry.transfer(request, revoked)).toThrow("workspace-not-authorized");
    expect(() =>
      registry.transfer({ ...request, targetSessionId: lane.sessionId }, context()),
    ).toThrow("session-is-a-worker");
    registry.create({ ...lead(source)!, sessionId: target });
    expect(() => registry.transfer(request, context())).toThrow("session-is-a-project-agent");
    expect(lead(source)?.lanes).toEqual([lane]);
    expect(lead(target)?.lanes).toEqual([]);
  });

  it("rolls back a prepared briefing and moved keys if grants change before commit", () => {
    const request = input();
    let authorized = true;
    const ctx = {
      ...context(),
      assertCurrent: () => {
        if (!authorized) throw new Error("workspace-not-authorized");
      },
    };
    expect(() =>
      registry.transfer(request, ctx, (_previous, next) => {
        next.reportDeliveries = [{ reportId: request.requestId, text: "Briefing" }];
        authorized = false;
      }),
    ).toThrow("workspace-not-authorized");
    expect(lead(source)?.lanes).toEqual([lane]);
    expect(lead(target)).toBeUndefined();
    expect(readControlReceipt(root, { requestId: request.requestId, deviceId })).toMatchObject({
      found: false,
    });
  });
});
