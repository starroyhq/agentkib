import { routeLeadReports } from "../../../packages/backend/src/agents/lead-report-routing";
// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { ProjectAgentLeadTransferInput } from "@agentkib/runtime-protocol";
import { readControlReceipt } from "../../../packages/backend/src/control-receipt";
import {
  claimManagedCommand,
  finishManagedCommand,
  openManagedLedger,
} from "../../../packages/backend/src/managed-ledger";
import {
  type LeadReportDispatch,
  MessageLeadReports,
} from "../../../packages/backend/src/message-lead-reports";
import { SerialSessionQueue } from "../../../packages/backend/src/sessions/serial-session-queue";
import { leadReportTransferAdapter } from "../../../packages/backend/src/agents/lead-report-transfer-adapter";
import { agyReportControlFingerprint } from "../../../packages/backend/src/orchestration/report-sources";
import {
  bindWorkerReportMessage,
  rememberWorkerReport,
} from "../../../packages/backend/src/worker-report-ledger";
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
import { WorkerDispatchLedger } from "../../../packages/backend/src/orchestration/worker-dispatch-ledger";
import { activationWorkTable } from "../../../packages/backend/src/sessions/provider-activation-work";
import { LeadReportPumps } from "../../../packages/backend/src/orchestration/lead-report-pumps";
import { prependLeadTransferBriefing } from "../../../packages/backend/src/orchestration/lead-transfer-briefing";
import type { LeadTransferHandoff } from "../../../packages/backend/src/orchestration/lead-transfer-handoff";
import { LeadReportTransfers } from "../../../packages/backend/src/orchestration/lead-report-transfer";
import { seedLeadFixture } from "./fixtures/seed-lead-fixture";
import { seedSerialQueueFixture } from "./fixtures/seed-serial-queue-fixture";
import {
  leadReportAttemptId,
  leadReportDispatchOptions,
  leadReportRequestId,
} from "../../../packages/backend/src/orchestration/lead-report-identities";
import type {
  LeadReportTransferAdapter,
  LeadReportTransferState,
} from "../../../packages/backend/src/orchestration/lead-report-transfer-types";
import {
  nextLeadReport,
  orderUsageBacklog,
  ReportWakeTimers,
  selectLeadReportForDispatch,
  type ReportDelivery,
  type ReportPart,
} from "../../../packages/backend/src/report-delivery";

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

  it("rejects an ordinary AGY report that self-declares independent", async () => {
    const report = {
      reportId: randomUUID(),
      text: "Ordinary report",
      sourceLaneIds: [lane.id],
    };
    seedLeadFixture(registry, source, (current) => {
      current.paused = false;
      current.reason = null;
      current.lanes = current.lanes.map((item) =>
        item.id === lane.id ? { ...item, agent: "antigravity" } : item,
      );
      current.reportDeliveries = [report];
    });
    expect(rememberWorkerReport(root, source, report)).toBe(true);
    expect(
      bindWorkerReportMessage(
        root,
        source,
        { type: "request", id: report.reportId },
        [report.reportId],
        report.text,
        [lane.id],
      ),
    ).toBe(true);
    const control = vi.fn(async () => ({ accepted: true }));
    const reports = new MessageLeadReports({
      dataDir: () => root,
      live: async () => ({
        status: "idle",
        workspaceId: "workspace-a",
        revision: 4,
        runtimeBootId: bootId,
      }),
      queue: async () => ({ data: [] }),
      control,
    });
    const route = routeLeadReports({
      dataDir: root,
      managedClaude: { hasManagedSession: () => false } as Parameters<
        typeof routeLeadReports
      >[0]["managedClaude"],
      managedClaudeExecution: () => false,
      bridge: () => undefined,
      usesDsh: () => false,
      usesManagedControl: () => true,
      usesAntigravity: () => true,
      dshReports: reports,
      managedReports: reports,
      loadWebIfNeeded: () => undefined,
    });
    const guard = Object.assign(() => true, {
      leadCreatedAt: createdAt,
      queueRouting: { sourceLaneIds: undefined },
      transferredReport: {
        retryUnclaimed: true,
        owns: () => true,
      },
    });
    await expect(
      route(source, deviceId, report.text, guard, report.reportId, undefined, {
        requestId: report.reportId,
        reportIds: [report.reportId],
        independent: true,
      }),
    ).rejects.toThrow("control-outcome-unconfirmed");
    expect(control).not.toHaveBeenCalled();
  });

  it.each(["workspace-a", "workspace-b"])(
    "moves the entire team and its durable keys from a single write transaction (%s)",
    (targetWorkspaceId) => {
      const crossWorkspace = targetWorkspaceId === "workspace-b";
      new WorkerReviewLedger(database);
      database.exec(activationWorkTable);
      database.exec(`CREATE TABLE user_todos(id TEXT PRIMARY KEY, workspace_id TEXT,
        number INTEGER, state TEXT, revision INTEGER, record TEXT NOT NULL);
        CREATE TABLE claude_host_states(session_id TEXT PRIMARY KEY, record TEXT NOT NULL);`);
      const todo = database.prepare("INSERT INTO user_todos VALUES (?, 'workspace-a', ?, ?, 1, ?)");
      const oldTodos = [
        ["open", "open", createdAt],
        ["chosen", "chosen", createdAt],
        ["done", "done", createdAt],
        ["old", "open", "2026-12-01T12:00:00.000Z"],
      ] as const;
      for (const [index, [id, state, leadCreatedAt]] of oldTodos.entries()) {
        todo.run(
          id,
          index + 1,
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
      seedLeadFixture(registry, source, (current) => {
        Object.assign(current, { tier: 2, teamRevision: 9 });
      });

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

  it("moves a dispatch card with its lead during transfer", () => {
    registry.registerWorkers(
      source,
      () => [
        { ...lane, id: "lane-two", sessionId: "worker-two", agent: "devin", name: "worker-2" },
      ],
      null,
    );
    const current = registry.get(source)!;
    database.close();
    const ledger = new WorkerDispatchLedger(registry, vi.fn());
    onTestFinished(() => ledger.close());
    const cardRequest = {
      requestId: "transfer-card",
      operation: "queue-add" as const,
      text: "Card",
    };
    const remember = ledger.registerTask(
      current,
      current.lanes[0]!,
      cardRequest,
      undefined,
      4,
      undefined,
    );
    if (!remember) throw new Error(`register failed ${JSON.stringify(registry.get(source))}`);
    remember!();
    database = openManagedLedger(root)!;
    const transferRequest = input();
    expect(registry.transfer(transferRequest, context())).toMatchObject({ accepted: true });
    expect(
      database
        .prepare("SELECT lead_id FROM worker_dispatches WHERE request_id=?")
        .get("transfer-card"),
    ).toEqual({ lead_id: target });
  });

  it("uses lead ownership as the card migration boundary", () => {
    registry.registerWorkers(
      source,
      () => [
        { ...lane, id: "lane-two", sessionId: "worker-two", agent: "devin", name: "worker-2" },
      ],
      null,
    );
    const current = registry.get(source)!;
    database.close();
    const ledger = new WorkerDispatchLedger(registry, vi.fn());
    onTestFinished(() => ledger.close());
    const cardRequest = {
      requestId: "wrong-request-device",
      operation: "send" as const,
      text: "Card",
    };
    const remember = ledger.registerTask(
      current,
      current.lanes[0]!,
      cardRequest,
      undefined,
      4,
      undefined,
    );
    if (!remember) throw new Error(`register failed ${JSON.stringify(registry.get(source))}`);
    remember!();
    const foreign = registry.create({
      sessionId: "another-lead",
      deviceId,
      createdAt,
      scope: defaultLeadScope(["workspace-a"]),
      paused: false,
      reason: null,
    });
    const foreignLane = {
      ...lane,
      id: "foreign-lane",
      sessionId: "foreign-worker",
      agent: "devin" as const,
      name: "foreign-worker",
    };
    registry.registerWorkers(foreign.sessionId, () => [foreignLane], null);
    const foreignCurrent = registry.get(foreign.sessionId)!;
    const foreignRequest = { requestId: "foreign-lead", operation: "send" as const, text: "Card" };
    const rememberForeign = ledger.registerTask(
      foreignCurrent,
      foreignCurrent.lanes[0]!,
      foreignRequest,
      undefined,
      4,
      undefined,
    );
    if (!rememberForeign)
      throw new Error(`foreign register failed ${JSON.stringify(registry.get(foreign.sessionId))}`);
    rememberForeign!();
    database = openManagedLedger(root)!;
    database
      .prepare("UPDATE worker_dispatches SET device_id=? WHERE request_id=?")
      .run("other-device", cardRequest.requestId);
    expect(registry.transfer(input(), context())).toMatchObject({ accepted: true });
    expect(
      database
        .prepare("SELECT request_id,lead_id FROM worker_dispatches ORDER BY request_id")
        .all(),
    ).toEqual([
      { request_id: "foreign-lead", lead_id: "another-lead" },
      { request_id: "wrong-request-device", lead_id: target },
    ]);
  });

  it("keeps the source and receipt unchanged on write failure, then can retry", () => {
    seedLeadFixture(registry, source, (record) => {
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
    seedLeadFixture(registry, source, (record) => {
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
        expect.objectContaining({ since: deadline }),
        expect.objectContaining({ requestId: leadReportRequestId(reportId, lead(target)!) }),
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
    "complete",
    "lost before first offer",
    "lost before offer read",
    "lost before queue commit",
    "lost after queue commit",
    "lost before report settlement",
    "confirmed local refusal followed by retry",
    "lost before retry",
    "conflicting before retry",
    "lost before retry commit",
    "lost after retry commit",
    "lost before retry settlement",
    "projection lost before first offer",
    "projection lost before retry",
    "projection changed before retry",
    "recipient markers lost before retry",
    "receipt replaced before retry",
    "conflicting projection added before retry",
    "refusal retained through temporary handoff loss",
    "independent report refused after transfer",
    "route blocked twice",
    "route failure then lost handoff",
    "independent report temporarily unavailable",
    "restart after temporary routing failure",
    "temporary live failure",
    "temporary routing failure",
    "temporary live failure followed by take rollback",
    "temporary routing failure followed by take rollback",
    "missing source lane",
    "forged independent",
  ] as const)(
    "delivers a transferred unattempted AGY report only with its handoff: %s",
    async (proof) => {
      const workspaceId = "workspace-a";
      const report = {
        reportId: randomUUID(),
        text: "Carried report",
        ...(proof !== "missing source lane" &&
          proof !== "forged independent" && {
            sourceLaneIds: [lane.id],
          }),
      };
      seedLeadFixture(registry, source, (current) => {
        current.paused = false;
        current.reason = null;
        current.lanes = current.lanes.map((item) =>
          item.id === lane.id ? { ...item, agent: "antigravity" } : item,
        );
        current.reportDeliveries = [
          "independent report temporarily unavailable",
          "independent report refused after transfer",
        ].includes(proof)
          ? []
          : [report];
      });
      if (
        proof !== "independent report temporarily unavailable" &&
        proof !== "independent report refused after transfer"
      )
        rememberWorkerReport(root, source, report);
      const transferRequest = input();
      const receiptRow = () =>
        database
          .prepare("SELECT * FROM managed_commands WHERE request_id=?")
          .get(transferRequest.requestId);
      const removeTransferProof = () =>
        expect(
          database
            .prepare("DELETE FROM managed_commands WHERE request_id=?")
            .run(transferRequest.requestId).changes,
        ).toBe(1);
      let queueReady = false;
      const live = async (sessionId: string) => ({
        sessionId,
        workspaceId,
        status: queueReady ? "idle" : "running",
        sendEnabled: true,
        revision: 4,
        runtimeBootId: bootId,
      });
      const native = vi.fn(async () => ({ accepted: true }));
      let service: OrchestrationService;
      const queue = new SerialSessionQueue(
        root,
        bootId,
        (id) => ({ agent: "antigravity", workspaceId, nativeId: id }),
        live,
        native,
        undefined,
        undefined,
        undefined,
        () => service.serialLeadReports,
      );
      let refused = false;
      const failsReadingLive = proof.startsWith("temporary live failure");
      const takeRollsBack = proof.endsWith("take rollback");
      const temporary =
        failsReadingLive ||
        proof.startsWith("temporary routing failure") ||
        proof === "route blocked twice" ||
        proof === "route failure then lost handoff" ||
        proof === "independent report temporarily unavailable" ||
        proof === "restart after temporary routing failure";
      const independentReport =
        proof === "independent report temporarily unavailable" ||
        proof === "independent report refused after transfer";
      const transientReceipt = proof === "refusal retained through temporary handoff loss";
      const independentRefusal = proof === "independent report refused after transfer";
      let routingBlocks = 0;
      const retry = proof === "confirmed local refusal followed by retry";
      const lostOnRetry = proof.includes("retry") && !retry;
      const firstProjectionLost = proof === "projection lost before first offer";
      const dropProjection = () =>
        expect(
          database
            .prepare(`DELETE FROM worker_report_messages
          WHERE session_id=? AND proof_type='request' AND report_ids=?`)
            .run(target, JSON.stringify([report.reportId])).changes,
        ).toBe(1);
      const control = vi.fn(
        async (request: Record<string, unknown>, guard?: LeadReportDispatch) => {
          if (request.text === report.text && proof === "lost before queue commit")
            removeTransferProof();
          const ordinary = request.text === report.text;
          const refuseOnce =
            ordinary &&
            (retry || lostOnRetry || transientReceipt || independentRefusal) &&
            !refused;
          if (refuseOnce) refused = true;
          if (ordinary && !refuseOnce && proof === "lost before retry commit")
            removeTransferProof();
          const result = await queue.control(request, false, guard, () => refuseOnce);
          if (refuseOnce && transientReceipt)
            expect(
              database
                .prepare(`UPDATE managed_commands SET result=json_set(result,'$.targetSessionId','unavailable')
              WHERE request_id=?`)
                .run(transferRequest.requestId).changes,
            ).toBe(1);
          if (ordinary && !refuseOnce && result.accepted === true) {
            const key = queue.scope(target)!.key;
            // Seed the earlier briefing's terminal state outside the runtime writer.
            seedSerialQueueFixture(queue.stateStore, key, (state) => {
              for (const item of state.work)
                if (item.id !== result.queuedSubmission?.id) item.status = "succeeded";
            });
            // Queue admission is durable before the report pump has accepted custody.
            // The real scheduler must not offer this row during the wait.
            queueReady = true;
            try {
              const offered = (await queue.scheduleList()).find(
                ({ sessionId }) => sessionId === target,
              )?.next;
              expect(offered?.requestId).not.toBe(result.queuedSubmission?.requestId);
            } finally {
              queueReady = false;
            }
          }
          if (
            ordinary &&
            (proof === "lost after queue commit" ||
              (!refuseOnce && proof === "lost after retry commit"))
          )
            removeTransferProof();
          return result;
        },
      );
      const reports = new MessageLeadReports({
        dataDir: () => root,
        live: (id) => {
          if (failsReadingLive && offers.length && !refused) {
            refused = true;
            return Promise.reject("session-unavailable");
          }
          return live(id);
        },
        queue: async (id) => queue.list(id),
        control,
      });
      const route = routeLeadReports({
        dataDir: root,
        managedClaude: { hasManagedSession: () => false } as Parameters<
          typeof routeLeadReports
        >[0]["managedClaude"],
        managedClaudeExecution: () => false,
        bridge: () => undefined,
        usesDsh: () => false,
        usesManagedControl: () => true,
        usesAntigravity: () => true,
        dshReports: reports,
        managedReports: reports,
        loadWebIfNeeded: () => {
          if (
            temporary &&
            !failsReadingLive &&
            offers.length &&
            routingBlocks < (proof === "route blocked twice" ? 2 : 1)
          ) {
            routingBlocks++;
            return Promise.reject("session-unavailable");
          }
        },
      });
      const offers: { requestId: string; body: string; projection: number; command: number }[] = [];
      const count = (sql: string, requestId: string) =>
        Number(database.prepare(sql).get(target, requestId)?.total);
      const createService = () =>
        new OrchestrationService(
          root,
          bootId,
          {
            control: async () => ({}),
            live,
            events: async () => [],
            session: (id) => ({
              agent: "antigravity",
              workspaceId,
              title: null,
            }),
            workspaces: () => [],
            leadTransferred: () => {
              if (proof === "lost before first offer") removeTransferProof();
              if (firstProjectionLost) dropProjection();
              if (independentReport)
                seedLeadFixture(service.registry, target, (current) => {
                  (current.reportDeliveries ??= []).push(report);
                });
            },
            antigravityAcpEnabled: true,
            projectAgentPlatform: "darwin",
            reportTransfer: leadReportTransferAdapter(() => ({
              kind: "message",
              reports,
              antigravity: true,
            })),
          },
          () => true,
          async (id, device, body, guard, reportId, _timing, options) => {
            if (body === report.text) {
              const requestId = options?.requestId ?? reportId!;
              offers.push({
                requestId,
                body,
                projection: count(
                  "SELECT count(*) AS total FROM worker_report_messages WHERE session_id=? AND proof_id=?",
                  requestId,
                ),
                command: count(
                  "SELECT count(*) AS total FROM managed_commands WHERE session_id=? AND request_id=?",
                  requestId,
                ),
              });
              if (proof === "lost before offer read" && offers.length === 1) removeTransferProof();
            }
            const routedOptions =
              proof === "forged independent" && body === report.text
                ? { ...(options ?? {}), independent: true as const }
                : options;
            const merged = await route(id, device, body, guard, reportId, _timing, routedOptions);
            if (
              body === report.text &&
              (proof === "lost before report settlement" ||
                proof === "lost before retry settlement")
            )
              removeTransferProof();
            return merged;
          },
        );
      service = createService();
      const handoff = {
        authority: {
          deviceId,
          allowedWorkspaces: [workspaceId],
          hasGrant: () => true,
          assertCurrent: () => {},
        },
        sourceWorkspaceId: workspaceId,
        targetWorkspaceId: workspaceId,
        currentWorkspace: () => workspaceId,
        probeTarget: async () => ({ workspaceId, assertCurrent: () => {} }),
      };
      const finished = Promise.withResolvers<void>();
      const finish = LeadReportPumps.prototype.finish;
      const pump = vi
        .spyOn(LeadReportPumps.prototype, "finish")
        .mockImplementation(function (this: LeadReportPumps, id) {
          finish.call(this, id);
          if (id === target) finished.resolve();
        });
      try {
        const evidence = { tasks: [], reviews: [], pendingReports: 1, unconfirmedReports: [] };
        expect(await service.transferLeadReports(transferRequest, handoff, evidence)).toMatchObject(
          {
            accepted: true,
          },
        );
        await finished.promise;
        const receiver = lead(target)!;
        const requestId = leadReportRequestId(report.reportId, receiver);
        if (proof === "missing source lane" || proof === "forged independent") {
          control.mockClear();
          expect(offers).toHaveLength(1);
          expect(control).not.toHaveBeenCalled();
          expect(receiver.reportDeliveries).toMatchObject([
            { reportId: report.reportId, failure: { code: "control-outcome-unconfirmed" } },
          ]);
          return;
        }
        expect(offers).toEqual([
          {
            requestId,
            body: report.text,
            projection: independentReport || firstProjectionLost ? 0 : 1,
            command: 0,
          },
        ]);
        const healthy = proof === "complete";
        expect(
          receiver.reportDeliveries?.some(({ reportId }) => reportId === report.reportId),
        ).toBe(!healthy);
        expect(receiver.autoTurns).toBe(healthy ? 2 : 1);
        expect(lead(source)).toBeUndefined();
        if (
          proof === "lost before retry" ||
          proof === "route failure then lost handoff" ||
          independentRefusal
        )
          removeTransferProof();
        if (transientReceipt)
          expect(
            database
              .prepare(`UPDATE managed_commands SET result=json_set(result,'$.targetSessionId',?)
              WHERE request_id=?`)
              .run(target, transferRequest.requestId).changes,
          ).toBe(1);
        if (proof === "receipt replaced before retry") {
          const row = receiptRow()!;
          const otherId = randomUUID();
          removeTransferProof();
          expect(
            database
              .prepare(`INSERT INTO managed_commands
             (request_id,session_id,device_id,claim_version,phase,result,evidence,fingerprint)
             VALUES(?,?,?,?,?,json_set(?,'$.requestId',?),?,?)`)
              .run(
                otherId,
                row.session_id!,
                row.device_id!,
                row.claim_version!,
                row.phase!,
                row.result!,
                otherId,
                row.evidence!,
                row.fingerprint!,
              ).changes,
          ).toBe(1);
        }
        if (proof === "conflicting projection added before retry")
          expect(
            database
              .prepare(`INSERT INTO worker_report_messages
            SELECT session_id,proof_type,proof_id,?,report_ids FROM worker_report_messages
            WHERE session_id=? AND proof_id=?`)
              .run("0".repeat(64), target, requestId).changes,
          ).toBe(1);
        if (proof === "projection lost before retry") dropProjection();
        if (proof === "projection changed before retry")
          expect(
            database
              .prepare(`UPDATE worker_report_messages SET report_ids='[]'
            WHERE session_id=? AND proof_id=?`)
              .run(target, requestId).changes,
          ).toBe(1);
        if (proof === "recipient markers lost before retry")
          service.registry.update(target, (current) => {
            delete current.transferredAt;
            delete current.previousLeadSessionId;
          });
        if (proof === "restart after temporary routing failure") {
          await service.close();
          service = createService();
        }
        if (proof === "conflicting before retry")
          expect(
            database
              .prepare(`UPDATE managed_commands SET result=json_set(result,'$.targetSessionId','other')
            WHERE request_id=?`)
              .run(transferRequest.requestId).changes,
          ).toBe(1);
        const due = receiver.reportDeliveries?.[0]?.retryAt ?? Date.now();
        if (takeRollsBack) {
          const take = vi.spyOn(service.registry, "beginReportAttempt");
          const currentReport = receiver.reportDeliveries?.[0];
          expect(currentReport).toMatchObject({ reportId: report.reportId, attempted: true });
          database.exec(`CREATE TRIGGER rollback_report_take BEFORE UPDATE OF record ON orchestration_leads
            WHEN NEW.session_id='lead-target' AND OLD.session_id=NEW.session_id
              AND json_extract(OLD.record,'$.revision')=${receiver.revision}
              AND json_extract(NEW.record,'$.revision')=${receiver.revision + 1}
              AND json_extract(OLD.record,'$.reportDeliveries[0].reportId')='${report.reportId}'
              AND json_extract(OLD.record,'$.reportDeliveries[0].attempted')=1
              AND json_extract(NEW.record,'$.reportDeliveries')=json_extract(OLD.record,'$.reportDeliveries')
            BEGIN SELECT RAISE(ABORT,'fixture report take rollback'); END`);
          try {
            await service.catchUp(due + 1);
            expect(take.mock.results.filter(({ type }) => type === "throw")).toEqual([
              expect.objectContaining({
                value: expect.objectContaining({ message: "fixture report take rollback" }),
              }),
            ]);
            expect(lead(target)?.reportDeliveries).toMatchObject([report]);
            expect(control.mock.calls.filter(([value]) => value.text === report.text)).toEqual([]);
          } finally {
            database.exec("DROP TRIGGER rollback_report_take");
            take.mockRestore();
          }
        } else await service.catchUp(due + 1);
        for (const offset of [300_000, 900_000, 1_800_000, 3_600_000])
          await service.catchUp(due + offset);
        if (
          temporary ||
          lostOnRetry ||
          firstProjectionLost ||
          transientReceipt ||
          independentRefusal
        ) {
          const current = lead(target)!;
          const requests = control.mock.calls.filter(([value]) => value.text === report.text);
          const committedBeforeLoss =
            proof === "lost after retry commit" || proof === "lost before retry settlement";
          const healthyRetry =
            (temporary || transientReceipt || independentRefusal) &&
            proof !== "route failure then lost handoff" &&
            proof !== "restart after temporary routing failure";
          const retryOffered =
            proof === "lost before retry commit" ||
            committedBeforeLoss ||
            transientReceipt ||
            independentRefusal;
          expect(requests.map(([value]) => [value.operation, value.requestId])).toEqual(
            healthyRetry || lostOnRetry
              ? [
                  ["queue-add", requestId],
                  ...(retryOffered ? [["queue-add", leadReportAttemptId(requestId, 1)]] : []),
                ]
              : [],
          );
          expect(queue.list(target).data.filter(({ text }) => text === report.text)).toHaveLength(
            healthyRetry || committedBeforeLoss ? 1 : 0,
          );
          expect(current.reportDeliveries).toMatchObject(healthyRetry ? [] : [report]);
          expect(current.autoTurns).toBe(healthyRetry ? 2 : 1);
          if (healthyRetry || committedBeforeLoss) {
            queueReady = true;
            const scheduled = (await queue.scheduleList()).find(
              ({ sessionId }) => sessionId === target,
            )?.next;
            const admitted = queue.list(target).data.find(({ text }) => text === report.text);
            expect(scheduled?.requestId ?? null).toBe(healthyRetry ? admitted?.requestId : null);
          }
          expect(native).not.toHaveBeenCalled();
          return;
        }
        if (healthy) expect(offers).toHaveLength(1);
        const targetOffers = control.mock.calls.filter(([request]) => request.text === report.text);
        const lostBeforeOffer =
          proof === "lost before first offer" || proof === "lost before offer read";
        expect(targetOffers.map(([request]) => [request.operation, request.requestId])).toEqual(
          lostBeforeOffer
            ? []
            : retry
              ? [
                  ["queue-add", requestId],
                  ["queue-add", leadReportAttemptId(requestId, 1)],
                ]
              : [["queue-add", requestId]],
        );
        if (retry) {
          expect(offers).toHaveLength(2);
          expect(lead(target)?.reportDeliveries).toEqual([]);
          expect(lead(target)?.autoTurns).toBe(2);
        }
        expect(queue.list(target).data.filter(({ text }) => text === report.text)).toHaveLength(
          healthy ||
            retry ||
            proof === "lost after queue commit" ||
            proof === "lost before report settlement"
            ? 1
            : 0,
        );
        expect(native).not.toHaveBeenCalled();
      } finally {
        pump.mockRestore();
        await service.close();
      }
    },
  );

  it("records AGY source lane provenance at the production Worker report collector", async () => {
    seedLeadFixture(registry, source, (current) => {
      current.lanes = current.lanes.map((item) =>
        item.id === lane.id ? { ...item, agent: "antigravity" } : item,
      );
    });
    const service = new OrchestrationService(
      root,
      bootId,
      {
        antigravityAcpEnabled: true,
        projectAgentPlatform: "darwin",
        session: () => ({ agent: "antigravity", workspaceId: "workspace-a", title: null }),
        live: async (sessionId) => ({
          sessionId,
          workspaceId: "workspace-a",
          status: "idle",
          revision: 4,
          runtimeBootId: bootId,
        }),
        events: async () => [],
        workspaces: () => [{ id: "workspace-a", name: "Workspace" }],
      },
      () => true,
    );
    try {
      await service.laneTurnEnded(
        lane.sessionId,
        "production-turn",
        "completed",
        null,
        undefined,
        "Reply",
      );
      expect(
        service.registry
          .get(source)
          ?.pendingReportParts?.flatMap((parts) =>
            parts?.map(({ sourceLaneIds }) => sourceLaneIds),
          ),
      ).toEqual([[lane.id]]);
    } finally {
      await service.close();
    }
  });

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
      registry.transfer(request, ctx, (previous, next, db, todos) => {
        prependLeadTransferBriefing(next, request.requestId, previous, briefEvidence, db, todos);
        authorized = false;
      }),
    ).toThrow("workspace-not-authorized");
    expect(lead(source)?.lanes).toEqual([lane]);
    expect(lead(target)).toBeUndefined();
    expect(readControlReceipt(root, { requestId: request.requestId, deviceId })).toMatchObject({
      found: false,
    });
  });

  const briefEvidence = {
    tasks: [],
    reviews: [],
    pendingReports: 0,
    unconfirmedReports: [],
  };

  it("lists, edits and withdraws an inherited todo in its original workspace", () => {
    const service = new UserTodoService(root, {
      session: (id) => ({ workspaceId: id === source ? "workspace-a" : "workspace-b" }),
      changed: () => {},
    });
    const before = registry.get(source)!;
    expect(
      service.tool(before, {
        action: "add",
        kind: "action",
        title: "Inherited follow-up",
        body: "Check the build",
      }),
    ).toMatchObject({ accepted: true });
    const inherited = service.store.active(["workspace-a"])[0]!;
    const request = input();
    expect(() =>
      registry.transfer(request, {
        ...context("workspace-b"),
        authorizedWorkspaceIds: ["workspace-b"],
      }),
    ).toThrow("workspace_not_authorized");
    expect(service.store.get(inherited)).toEqual(inherited);
    registry.transfer(request, {
      ...context("workspace-b"),
      authorizedWorkspaceIds: ["workspace-a", "workspace-b"],
    });
    const next = registry.get(target)!;
    const moved = service.store.get(inherited)!;
    expect(moved.workspaceId).toBe("workspace-a");
    expect(moved.updatedAt).toBe(next.transferredAt);
    expect(service.tool(next, { action: "list" })).toMatchObject({
      entries: [{ id: inherited.id, workspaceId: "workspace-a" }],
    });
    const update = () =>
      service.tool(next, {
        action: "update",
        id: moved.id,
        revision: moved.revision,
        leadNote: "Updated after transfer",
      });
    expect(update()).toMatchObject({ accepted: true });
    const edited = service.store.get(inherited)!;
    expect(edited.leadNote).toBe("Updated after transfer");
    const withdraw = () =>
      service.tool(next, {
        action: "withdraw",
        id: edited.id,
        revision: edited.revision,
      });
    expect(withdraw()).toMatchObject({ accepted: true });
    expect(service.store.get(inherited)).toMatchObject({
      state: "withdrawn",
      workspaceId: "workspace-a",
    });
    expect(() => service.tool(before, { action: "list" })).toThrow("lead-unavailable");
  });

  it("reads a claimed choice and the rest of the todo briefing from the transfer transaction", async () => {
    const { service, todo, dispatch, workspaceId } = chooseUserTodo();
    const pending = chooseUserTodo().todo;
    const cutoffAt = Date.parse("2026-12-04T20:00:00Z");
    service.store.write((writes) => {
      const fields = {
        workspaceId,
        origin: todo.origin,
        kind: "action",
        body: "Follow up",
      } as const;
      writes.create({ ...fields, title: "Open item", urgency: "normal" });
      writes.create({ ...fields, title: "Blocking item", urgency: "blocking" });
      for (const [label, closedAt] of [
        ["Before fork", "2026-12-04T19:00:00.000Z"],
        ["After fork", "2026-12-04T21:00:00.000Z"],
      ] as const) {
        const row = writes.create({
          ...fields,
          kind: "decision",
          title: label,
          urgency: "normal",
        });
        writes.update(row, row.revision, {
          state: "done",
          choice: { text: label },
          closedAt,
          delivery: { state: "accepted", queued: true },
        });
      }
    });
    const adapter = {
      queued: vi.fn<LeadReportTransferAdapter["queued"]>(async () => {
        // Admission changes a todo inside the probe window without changing the lead revision.
        expect(
          bindUserTodoReply(service, workspaceId, todo.id, deviceId, dispatch.requestId, "send"),
        ).toBe(true);
        return [];
      }),
      check: vi.fn<LeadReportTransferAdapter["check"]>(),
    };
    const transfers = new LeadReportTransfers(registry, adapter, vi.fn());
    await transfers.transfer(
      new LeadReportPumps(),
      input(),
      context(),
      { ...briefEvidence, cutoffAt },
      () => true,
    );
    const briefing = lead(target)?.reportDeliveries?.[0];
    expect(briefing?.kind).toBe("lead-briefing");
    expect(briefing?.text.split("给用户的待办和近期拍板\n")[1]?.split("\n")).toEqual([
      `- 待办 #${todo.number}：用户选了 Alpha，已发给前任主控，送达待核对`,
      `- 待办 #${pending.number}：用户刚才的选择没有发出，已退回待选`,
      expect.stringMatching(/阻塞 · Blocking item$/),
      expect.stringMatching(/Open item$/),
      expect.stringMatching(/已结清 · After fork · 已入队$/),
    ]);
    expect(service.store.get(todo)?.reply?.targetSessionId).toBe(source);
    expect(service.store.get(pending)).toMatchObject({ state: "open" });
  });

  it("requires access to inherited todo workspaces and kicks delivery after handoff", async () => {
    const { service: todos, todo, dispatch, workspaceId } = chooseUserTodo();
    expect(
      bindUserTodoReply(todos, workspaceId, todo.id, deviceId, dispatch.requestId, "send"),
    ).toBe(true);
    todos.store.write((writes) =>
      writes.create({
        workspaceId: "inherited-workspace",
        origin: todo.origin,
        kind: "action",
        title: "Inherited",
        body: "Keep the original workspace",
        urgency: "normal",
      }),
    );
    const deadline = Date.now() + 60_000;
    seedLeadFixture(registry, source, (record) => {
      record.paused = false;
      record.reason = null;
      record.reportDeliveries = [
        { reportId: randomUUID(), text: "Closed batch", notBefore: deadline },
      ];
    });
    const wake = vi.spyOn(ReportWakeTimers.prototype, "schedule");
    const bothSent = Promise.withResolvers<void>();
    let sends = 0;
    const delivered = vi.fn((..._args: unknown[]) => {
      if (++sends === 2) bothSent.resolve();
      return false;
    });
    const currentWorkspace = (id: string) => (id === target ? "workspace-b" : "workspace-a");
    const service = new OrchestrationService(
      root,
      bootId,
      {
        control: async () => ({}),
        live: async () => ({}),
        events: async () => [],
        session: (id) => ({ agent: "claude", workspaceId: currentWorkspace(id), title: null }),
        workspaces: () => [],
        reportTransfer: { queued: async () => [], check: async () => "clear" },
      },
      () => true,
      delivered,
    );
    const allowedWorkspaces = ["workspace-a", "workspace-b"];
    const handoff = {
      authority: {
        deviceId,
        allowedWorkspaces,
        hasGrant: () => true,
        assertCurrent: () => {},
      },
      sourceWorkspaceId: "workspace-a",
      targetWorkspaceId: "workspace-b",
      currentWorkspace,
      probeTarget: async () => ({ workspaceId: "workspace-b", assertCurrent: () => {} }),
    };
    const request = input();
    try {
      expect(wake).toHaveBeenCalledWith(source, deadline);
      await expect(service.transferLeadReports(request, handoff, briefEvidence)).rejects.toThrow(
        "workspace_not_authorized",
      );
      expect(lead(source)?.reportDeliveries?.[0]?.notBefore).toBe(deadline);
      expect(delivered).not.toHaveBeenCalled();
      allowedWorkspaces.push("inherited-workspace");
      await expect(
        service.transferLeadReports(request, handoff, briefEvidence),
      ).resolves.toMatchObject({
        accepted: true,
      });
      expect(wake).toHaveBeenCalledWith(source);
      await bothSent.promise;
      expect(delivered).toHaveBeenCalledTimes(2);
      expect(delivered.mock.calls.map((call) => call.slice(0, 3))).toEqual([
        [target, deviceId, expect.stringContaining(`待办 #${todo.number}：用户选了 Alpha`)],
        [target, deviceId, "Closed batch"],
      ]);
    } finally {
      wake.mockRestore();
      await service.close();
    }
  });

  it("replays post-commit work only while the transferred lead generation is current", async () => {
    seedLeadFixture(registry, source, (current) => {
      current.reportDeliveries = [
        { reportId: "unconfirmed", text: "Waiting for the original target", attempted: true },
      ];
    });
    const wake = vi.spyOn(ReportWakeTimers.prototype, "schedule");
    const sent = vi.fn((_sessionId: string) => false);
    const leadTransferred = vi.fn();
    const changed = vi.fn();
    const check = vi.fn<LeadReportTransferAdapter["check"]>().mockResolvedValue("unknown");
    const currentWorkspace = () => "workspace-a";
    const service = new OrchestrationService(
      root,
      bootId,
      {
        control: async () => ({}),
        live: async () => ({}),
        events: async () => [],
        session: () => ({ agent: "claude-code", workspaceId: currentWorkspace(), title: null }),
        workspaces: () => [],
        leadTransferred,
        reportTransfer: { queued: async () => [], check },
      },
      () => true,
      sent,
      () => 0,
      () => false,
      changed,
    );
    const handoff: LeadTransferHandoff = {
      authority: {
        deviceId,
        allowedWorkspaces: ["workspace-a"],
        hasGrant: () => true,
        assertCurrent: () => {},
      },
      sourceWorkspaceId: "workspace-a",
      targetWorkspaceId: "workspace-a",
      currentWorkspace,
      probeTarget: vi.fn(async () => ({ workspaceId: "workspace-a", assertCurrent: () => {} })),
    };
    const request = input();
    const transfer = () => service.transferLeadReports(request, handoff, briefEvidence);
    try {
      wake.mockImplementationOnce(() => {
        throw new Error("interrupted after commit");
      });
      await expect(transfer()).rejects.toThrow("interrupted after commit");
      expect(lead(source)).toBeUndefined();
      expect(lead(target)).toMatchObject({ previousLeadSessionId: source });
      expect(sent).not.toHaveBeenCalled();
      expect(leadTransferred).not.toHaveBeenCalled();
      expect(changed).not.toHaveBeenCalled();
      expect(check).toHaveBeenCalledTimes(1);

      wake.mockClear();
      const result = await transfer();
      expect(result).toMatchObject({ accepted: true, createdAt: lead(target)?.createdAt });
      expect(wake).toHaveBeenCalledWith(source);
      expect(leadTransferred).toHaveBeenCalledExactlyOnceWith(source, target);
      expect(changed).toHaveBeenCalled();
      expect(sent).toHaveBeenCalledTimes(1);
      expect(sent.mock.calls[0]?.[0]).toBe(target);
      expect(check).toHaveBeenCalledTimes(2);
      expect(handoff.probeTarget).toHaveBeenCalledOnce();

      registry.remove(target);
      registry.create({
        sessionId: target,
        deviceId,
        createdAt: new Date(Date.parse(result.createdAt) + 1000).toISOString(),
        scope: defaultLeadScope(["workspace-a"]),
      });
      wake.mockClear();
      leadTransferred.mockClear();
      changed.mockClear();
      sent.mockClear();
      check.mockClear();
      await expect(transfer()).resolves.toEqual(result);
      expect(wake).not.toHaveBeenCalled();
      expect(leadTransferred).not.toHaveBeenCalled();
      expect(changed).not.toHaveBeenCalled();
      expect(sent).not.toHaveBeenCalled();
      expect(check).not.toHaveBeenCalled();
    } finally {
      wake.mockRestore();
      await service.close();
    }
  });

  it("fences whole batches before old-side withdrawal and rechecks the original target after restart", async () => {
    const group = { id: "report-1", text: "Combined", mergedIds: ["report-2"] };
    const uncertain = { id: "report-3", text: "Unconfirmed" };
    const delivered = { id: "report-4", text: "Already sent" };
    let state: LeadReportTransferState = "withdrawable";
    const verify = vi.fn<LeadReportTransferAdapter["check"]>(
      async (original, id, device, withdraw) => {
        expect(original).toMatchObject({ sessionId: source, requestId: id });
        expect(device).toBe(deviceId);
        if (id === delivered.id) return "delivered";
        if (id === uncertain.id) return "unknown";
        if (!withdraw) return state;
        expect(lead(source)).toBeUndefined();
        expect(
          lead(target)?.reportDeliveries?.find(({ reportId }) => reportId === group.id),
        ).toMatchObject({
          verifyTarget: {
            sessionId: source,
            requestId: group.id,
            reportIds: [group.id, "report-2"],
          },
        });
        state = "clear";
        // Simulate losing the result after the withdrawal committed at the old target.
        return "unknown";
      },
    );
    const adapter = { queued: async () => [group, uncertain, delivered], check: verify };
    const transfers = new LeadReportTransfers(registry, adapter, vi.fn());
    seedLeadFixture(registry, source, (current) => {
      current.reportDeliveries = [
        { reportId: "sealed", text: "Last coalesced report", notBefore: Date.now() + 60_000 },
      ];
    });
    const request = input();
    expect(
      (
        await transfers.transfer(
          new LeadReportPumps(),
          request,
          context(),
          briefEvidence,
          () => true,
        )
      ).accepted,
    ).toBe(true);
    expect(verify.mock.calls.some((args) => args[3])).toBe(false);
    expect(lead(target)?.reportDeliveries?.map(({ reportId, kind }) => kind ?? reportId)).toEqual([
      "lead-briefing",
      "sealed",
      group.id,
      uncertain.id,
    ]);
    await transfers.recheck(lead(target)!);
    const restarted = new LeadReportTransfers(
      new LeadRegistry(root, "after-restart"),
      adapter,
      vi.fn(),
    );
    await restarted.recheck(lead(target)!);
    const next = lead(target)!;
    const moved = next.reportDeliveries!.find(({ reportId }) => reportId === group.id)!;
    expect(moved.verifyTarget).toBeUndefined();
    expect(
      next.reportDeliveries!.find(({ reportId }) => reportId === uncertain.id)?.verifyTarget,
    ).toMatchObject({ sessionId: source, requestId: uncertain.id });
    const derived = leadReportRequestId(group.id, next);
    expect(derived).not.toBe(group.id);
    expect(leadReportDispatchOptions(root, next, moved)).toEqual([
      { requestId: derived, reportIds: [group.id, "report-2"] },
    ]);
    expect(verify.mock.calls.filter((args) => args[3])).toHaveLength(1);
    expect(
      await restarted.transfer(
        new LeadReportPumps(),
        request,
        context(),
        briefEvidence,
        () => true,
      ),
    ).toMatchObject({ requestId: request.requestId, targetSessionId: target });
  });

  it("keeps the original receipt target for an attempted report after transfer", async () => {
    const before = registry.get(source)!;
    seedLeadFixture(registry, source, (current) => {
      current.reportDeliveries = [
        { reportId: "maybe-sent", text: "In flight", attempted: true },
        { reportId: "sent", text: "Already sent", attempted: true },
        { reportId: "unsent", text: "Never left", attempted: true },
      ];
    });
    const check = vi.fn<LeadReportTransferAdapter["check"]>(async (_target, id) =>
      id === "sent" ? "delivered" : id === "unsent" ? "clear" : "unknown",
    );
    const transfers = new LeadReportTransfers(registry, { queued: async () => [], check }, vi.fn());
    await transfers.transfer(new LeadReportPumps(), input(), context(), briefEvidence, () => true);

    expect(check).toHaveBeenCalledTimes(3);
    expect(
      check.mock.calls.map(([{ sessionId, requestId }, id, device, withdraw]) => [
        sessionId,
        requestId,
        id,
        device,
        withdraw,
      ]),
    ).toEqual(
      ["maybe-sent", "sent", "unsent"].map((id) => [
        source,
        leadReportRequestId(id, before),
        id,
        deviceId,
        false,
      ]),
    );
    const moved = lead(target)!.reportDeliveries!;
    expect(moved.find(({ reportId }) => reportId === "sent")).toBeUndefined();
    const unsent = moved.find(({ reportId }) => reportId === "unsent");
    expect(unsent).toMatchObject({ reportId: "unsent" });
    expect(unsent).not.toHaveProperty("attempted");
    expect(unsent).not.toHaveProperty("verifyTarget");
    expect(moved.find(({ reportId }) => reportId === "maybe-sent")).toMatchObject({
      verifyTarget: { sessionId: source, requestId: leadReportRequestId("maybe-sent", before) },
    });
  });

  it("only selects a fenced report after its old target is confirmed clear", async () => {
    const fenced: ReportDelivery = {
      reportId: "fenced",
      text: "Unconfirmed report",
      attempted: true,
      verifyTarget: { sessionId: source, requestId: "old-request" },
    };
    const ordinary = { reportId: "ordinary", text: "Ready report" };
    registry.transfer(input(), context());
    seedLeadFixture(registry, target, (next) => {
      next.paused = false;
      next.reason = null;
      next.reportDeliveries = [fenced, ordinary];
    });
    const nextReport = () =>
      selectLeadReportForDispatch(registry.get(target)!, {
        now: 10,
        usageReady: false,
        regular: true,
        enabled: () => true,
        upgrading: () => false,
      });
    expect(nextReport()).toMatchObject(ordinary);
    seedLeadFixture(registry, target, (next) => {
      next.reportDeliveries = next.reportDeliveries?.filter(
        ({ reportId }) => reportId !== ordinary.reportId,
      );
    });
    expect(nextReport()).toBeUndefined();

    const check = vi
      .fn<LeadReportTransferAdapter["check"]>()
      .mockResolvedValueOnce("unknown")
      .mockResolvedValueOnce("clear");
    const ready = vi.fn();
    const transfers = new LeadReportTransfers(registry, { queued: async () => [], check }, ready);
    await transfers.recheck(registry.get(target)!);
    expect(nextReport()).toBeUndefined();
    expect(ready).not.toHaveBeenCalled();

    await transfers.recheck(registry.get(target)!);
    expect(nextReport()).toMatchObject({ reportId: fenced.reportId, text: fenced.text });
    expect(ready).toHaveBeenCalledExactlyOnceWith(target);
  });

  it("keeps the original AGY lead when it still owns a queued report", async () => {
    const queued = { id: "old-queued-report", text: "Still held by the original queue" };
    const check = vi.fn<LeadReportTransferAdapter["check"]>(async () => "withdrawable");
    const ready = vi.fn();
    const transfers = new LeadReportTransfers(
      registry,
      { isAntigravity: () => true, queued: async () => [queued], check },
      ready,
    );
    const before = lead(source);

    await expect(
      transfers.transfer(new LeadReportPumps(), input(), context(), briefEvidence, () => true),
    ).rejects.toThrow("control-outcome-unconfirmed");

    expect(lead(source)).toEqual(before);
    expect(lead(target)).toBeUndefined();
    expect(check.mock.calls.map((call) => call[3])).toEqual([false]);
    expect(ready).not.toHaveBeenCalled();
  });

  it("never withdraws or wakes a fenced AGY report after reopening, while an independent one can proceed", async () => {
    const old = {
      reportId: "old-queued-report",
      text: "The original report",
      attempted: true,
      verifyTarget: { sessionId: source, requestId: "original-request" },
    } satisfies ReportDelivery;
    const independent = {
      reportId: "ordinary-report",
      text: "An independent report",
      attempted: true,
      verifyTarget: { sessionId: source, requestId: "independent-request" },
    } satisfies ReportDelivery;
    registry.transfer(input(), context());
    seedLeadFixture(registry, target, (next) => {
      next.reportDeliveries = [old, independent];
    });
    const check = vi.fn<LeadReportTransferAdapter["check"]>(
      async (_target, id, _device, withdraw, _expected, _mayWithdraw, witness) => {
        if (id === independent.reportId || withdraw) {
          witness?.(() => true);
          return "clear";
        }
        return "withdrawable";
      },
    );
    const ready = vi.fn();
    const adapter = { isAntigravity: () => true, queued: async () => [], check };
    await new LeadReportTransfers(registry, adapter, ready).recheck(lead(target)!);
    await new LeadReportTransfers(new LeadRegistry(root, "after-restart"), adapter, ready).recheck(
      lead(target)!,
    );

    expect(lead(target)?.reportDeliveries).toEqual([
      old,
      { reportId: independent.reportId, text: independent.text },
    ]);
    expect(check.mock.calls.map((call) => call[3])).toEqual([false, false, false]);
    expect(ready).toHaveBeenCalledExactlyOnceWith(target);
  });

  it.each([
    ["an already attempted report", false, "revision"],
    ["an enumerated queued report", true, "revision"],
    ["an attempted report with a removed receipt", false, "missing"],
    ["an enumerated report with a removed receipt", true, "missing"],
    ["an attempted report with unchanged evidence", false, "healthy"],
    ["an enumerated report with unchanged evidence", true, "healthy"],
    ["an attempted report with a newly added hard hold", false, "hold"],
    ["an enumerated report with a newly added hard hold", true, "hold"],
  ] as const)(
    "revalidates the first AGY transfer commit for %s",
    async (_name, enumerated, evidence) => {
      const report = {
        reportId: randomUUID(),
        text: "Preserve this version",
        attempted: true,
      } as const;
      if (!enumerated)
        seedLeadFixture(registry, source, (entry) => {
          entry.reportDeliveries = [report];
        });
      const { reportId, text } = report;
      const workspaceId = "workspace-a";
      const original = {
        operation: "send",
        sessionId: source,
        requestId: reportId,
        text,
        deviceId,
        expectedRevision: 4,
        runtimeBootId: bootId,
        experimentalEnabled: true,
      };
      rememberWorkerReport(root, source, report);
      expect(
        bindWorkerReportMessage(root, source, { type: "request", id: reportId }, [reportId], text),
      ).toBe(true);
      claimManagedCommand(
        root,
        reportId,
        source,
        agyReportControlFingerprint(original, workspaceId),
        deviceId,
        {
          operation: original.operation,
          executionMode: "antigravity-acp-managed",
          workspaceId,
          runtimeBootId: bootId,
          expectedRevision: original.expectedRevision,
          projectAgentLeadCreatedAt: createdAt,
        },
      );
      finishManagedCommand(root, reportId, {
        accepted: true,
        completed: true,
        controlOutcome: "accepted",
        sessionId: source,
        requestId: reportId,
        runtimeBootId: bootId,
      });
      const nativeControl = vi.fn(async () => ({ accepted: true }));
      const reports = new MessageLeadReports({
        dataDir: () => root,
        live: async () => ({}),
        queue: async () => ({
          data: enumerated ? [{ id: "stale-row", clientUserMessageId: reportId, input: text }] : [],
          total: enumerated ? 1 : 0,
        }),
        control: nativeControl,
      });
      const adapter = leadReportTransferAdapter(() => ({
        kind: "message",
        reports,
        antigravity: true,
      }));
      const transfers = new LeadReportTransfers(registry, adapter, vi.fn());
      const before = lead(source)!;
      const plan = await transfers.plan(before, () => undefined);
      expect(enumerated ? plan.batches[0]?.state : plan.attempted.get(reportId)?.state).toBe(
        "delivered",
      );
      if (evidence === "revision")
        database
          .prepare(
            "UPDATE managed_commands SET evidence=json_set(evidence,'$.expectedRevision',5) WHERE request_id=?",
          )
          .run(reportId);
      else if (evidence === "missing")
        database.prepare("DELETE FROM managed_commands WHERE request_id=?").run(reportId);
      else if (evidence === "hold") {
        registry.create({
          sessionId: "other-lead",
          deviceId,
          createdAt,
          scope: defaultLeadScope([workspaceId]),
          paused: false,
          reason: null,
        });
        seedLeadFixture(registry, "other-lead", (other) => {
          other.providerParkedReports = [
            {
              ...report,
              verifyTarget: { sessionId: source, requestId: reportId },
              failure: { phase: "confirmation", code: "legacy-outcome-unknown" },
            },
          ];
        });
      }
      const transfer = () =>
        registry.transfer(input(), context(), (original, next, snapshot) =>
          transfers.prepare(plan, original, next, snapshot),
        );
      if (enumerated && evidence === "hold") {
        expect(transfer).toThrow("control-outcome-unconfirmed");
        expect(lead(source)).toEqual(before);
        expect(lead(target)).toBeUndefined();
        expect(nativeControl).not.toHaveBeenCalled();
        return;
      }
      expect(transfer()).toMatchObject({ accepted: true });
      expect(lead(source)).toBeUndefined();

      expect(lead(target)?.reportDeliveries).toEqual(
        evidence === "healthy"
          ? []
          : [
              expect.objectContaining({
                reportId,
                text,
                verifyTarget: { sessionId: source, requestId: reportId },
                failure: { phase: "confirmation", code: "legacy-outcome-unknown" },
              }),
            ],
      );
      expect(nativeControl).not.toHaveBeenCalled();
    },
  );

  it("keeps an AGY hard hold when a later read would clear the old ordinary target", async () => {
    registry.transfer(input(), context());
    seedLeadFixture(registry, target, (next) => {
      next.reportDeliveries = [
        {
          reportId: "held",
          text: "Kept for verification",
          attempted: true,
          verifyTarget: { sessionId: source, requestId: "claimed-request" },
        },
      ];
    });
    const current = lead(target)!;
    const check = vi.fn<LeadReportTransferAdapter["check"]>(
      async (_target, _id, _device, _withdraw, _expected, _mayWithdraw, witness) => {
        witness?.(() => true);
        seedLeadFixture(registry, target, (next) => {
          next.reportDeliveries![0]!.failure = { phase: "confirmation", code: "outcome-unknown" };
        });
        return "clear";
      },
    );
    const ready = vi.fn();
    const transfers = new LeadReportTransfers(
      registry,
      { isAntigravity: () => true, queued: async () => [], check },
      ready,
    );
    await transfers.recheck(current);
    await transfers.recheck(lead(target)!);

    expect(ready).not.toHaveBeenCalled();
    expect(check).toHaveBeenCalledOnce();
    expect(lead(target)?.reportDeliveries).toEqual([
      {
        ...current.reportDeliveries![0]!,
        failure: { phase: "confirmation", code: "outcome-unknown" },
      },
    ]);
  });

  it("keeps the briefing and fenced report intact ahead of the reordered quota backlog", () => {
    const current = registry.get(source)!;
    const earlier: ReportPart = {
      text: "Earlier ordinary report",
      occurredAt: 10,
      sourceLaneIds: [lane.id],
    };
    const later: ReportPart = {
      text: "Later ordinary report",
      occurredAt: 20,
      sourceLaneIds: [lane.id],
    };
    current.reason = "usage-limit";
    current.reportDeliveries = [
      { reportId: "briefing", text: "Transfer briefing", kind: "lead-briefing", occurredAt: 30 },
      {
        reportId: "fenced",
        text: "Unconfirmed report",
        occurredAt: 40,
        verifyTarget: { sessionId: source, requestId: "old-request" },
        failure: { phase: "confirmation", code: "control-outcome-unconfirmed" },
      },
    ];
    const standalone = structuredClone(current.reportDeliveries);
    current.pendingReports = [later.text, earlier.text];
    current.pendingReportParts = [[later], [earlier]];

    orderUsageBacklog(current, () => true);

    expect(current.reportDeliveries).toEqual([
      ...standalone,
      expect.objectContaining({
        text: `${earlier.text}\n\n${later.text}`,
        parts: [earlier, later],
      }),
    ]);
    expect(current.pendingReports).toEqual([]);
  });

  it("leaves the provider queue untouched when authorization changes before commit", async () => {
    const report = { id: "waiting", text: "Keep in old queue" };
    const adapter = {
      queued: async () => [report],
      check: vi.fn<LeadReportTransferAdapter["check"]>(async () => "withdrawable"),
    };
    const transfers = new LeadReportTransfers(registry, adapter, vi.fn());
    const denied = context();
    denied.assertCurrent
      .mockImplementationOnce(() => undefined)
      .mockImplementation(() => {
        throw new Error("workspace-not-authorized");
      });
    await expect(
      transfers.transfer(new LeadReportPumps(), input(), denied, briefEvidence, () => true),
    ).rejects.toThrow("workspace-not-authorized");
    expect(lead(source)).toBeDefined();
    expect(lead(target)).toBeUndefined();
    expect(adapter.check.mock.calls.every((args) => args[3] === false)).toBe(true);
  });

  it("checks manage and send and requires organize only for delete preflight", async () => {
    const transfers = new LeadReportTransfers(
      registry,
      { queued: async () => [], check: async () => "clear" },
      vi.fn(),
    );
    const pumps = new LeadReportPumps();
    const request = input();
    const grants = new Set<string>(["manage"]);
    const authority = {
      deviceId: "initiating-device",
      allowedWorkspaces: ["workspace-a", "workspace-b"],
      hasGrant: (value: string) => grants.has(value),
      assertCurrent: vi.fn(),
    };
    const readDeleteCapability = vi.fn(async () => ({ available: false, reason: "session-busy" }));
    const probeTarget = vi.fn(async () => ({ workspaceId: "workspace-b", assertCurrent: vi.fn() }));
    const handoff = {
      authority,
      sourceWorkspaceId: "workspace-a",
      targetWorkspaceId: "workspace-b",
      currentWorkspace: (id: string) => (id === source ? "workspace-a" : "workspace-b"),
      probeTarget,
    };
    const transfer = (extra = {}) =>
      transfers.handoff(pumps, request, { ...handoff, ...extra }, briefEvidence, () => true);
    await expect(transfer()).rejects.toThrow("session_control_not_allowed");
    grants.add("send");
    await expect(transfer({ readDeleteCapability })).rejects.toThrow("session_control_not_allowed");
    expect(readDeleteCapability).not.toHaveBeenCalled();
    grants.add("organize");
    await expect(transfer({ readDeleteCapability })).rejects.toThrow("session-busy");
    expect(probeTarget).not.toHaveBeenCalled();
    expect(lead(source)).toBeDefined();
    grants.delete("organize");
    const result = await transfer();
    expect(result).toMatchObject({
      replayed: false,
      result: { accepted: true, targetSessionId: target },
    });
    expect(lead(target)?.deviceId).toBe(deviceId);
    expect(lead(target)?.scope).toEqual(defaultLeadScope(["workspace-a"]));
    // Lost response after the source was removed. No target probe or new write.
    await expect(transfer()).resolves.toEqual({ ...result, replayed: true });
    expect(probeTarget).toHaveBeenCalledOnce();
    expect(lead(target)?.reportDeliveries).toHaveLength(1);
    expect(registry.transferredLeadTarget(source, (id) => id === target)).toBe(target);
    expect(registry.transferredLeadTarget(source, () => false)).toBeNull();
    expect(registry.missingLeadToolReason(source)).toBe("lead-transferred");
  });

  it("checks the source workspace and rechecks grants at commit", async () => {
    const check = vi.fn(async () => "clear" as const);
    const transfers = new LeadReportTransfers(registry, { queued: async () => [], check }, vi.fn());
    const grants = new Set<string>(["manage", "send"]);
    const authority = {
      deviceId,
      allowedWorkspaces: ["workspace-b"],
      hasGrant: (value: string) => grants.has(value),
      assertCurrent: vi.fn(),
    };
    const probeTarget = vi.fn(async () => ({
      workspaceId: "workspace-b",
      assertCurrent: () => {
        grants.delete("send");
      },
    }));
    const handoff = {
      authority,
      sourceWorkspaceId: "workspace-a",
      targetWorkspaceId: "workspace-b",
      currentWorkspace: (id: string) => (id === source ? "workspace-a" : "workspace-b"),
      probeTarget,
    };
    const transfer = () =>
      transfers.handoff(new LeadReportPumps(), input(), handoff, briefEvidence, () => true);
    await expect(transfer()).rejects.toThrow("workspace_not_authorized");
    expect(probeTarget).not.toHaveBeenCalled();
    authority.allowedWorkspaces.push("workspace-a");
    await expect(transfer()).rejects.toThrow("session_control_not_allowed");
    expect(lead(source)).toBeDefined();
    expect(lead(target)).toBeUndefined();
    expect(check).not.toHaveBeenCalled();
  });

  describe("handoff workspace and delete checks", () => {
    const handoffFor = (allowedWorkspaces: string[]) => ({
      authority: { deviceId, allowedWorkspaces, hasGrant: () => true, assertCurrent: vi.fn() },
      sourceWorkspaceId: "workspace-a",
      targetWorkspaceId: "workspace-b",
      currentWorkspace: (id: string) => (id === source ? "workspace-a" : "workspace-b"),
      probeTarget: vi.fn(async () => ({ workspaceId: "workspace-b", assertCurrent: vi.fn() })),
    });
    const transfer = (handoff: LeadTransferHandoff, request = input()) =>
      new LeadReportTransfers(
        registry,
        { queued: async () => [], check: async () => "clear" },
        vi.fn(),
      ).handoff(new LeadReportPumps(), request, handoff, briefEvidence, () => true);

    it("rejects a team scope that includes a workspace the device cannot access", async () => {
      registry.update(source, (current) => {
        current.scope = defaultLeadScope(["workspace-a", "workspace-c"]);
      });
      const handoff = handoffFor(["workspace-a", "workspace-b"]);
      await expect(transfer(handoff)).rejects.toThrow("workspace_not_authorized");
      expect(handoff.probeTarget).not.toHaveBeenCalled();
      expect(lead(source)).toBeDefined();
      expect(lead(target)).toBeUndefined();
    });

    it("rejects a registered Worker outside the device's workspaces", async () => {
      registry.registerWorkers(
        source,
        () => [
          {
            ...lane,
            id: "lane-c",
            name: "worker-c",
            sessionId: "worker-c",
            agent: "claude-code",
            workspaceId: "workspace-c",
          },
        ],
        null,
      );
      expect(registry.get(source)?.lanes.map(({ workspaceId }) => workspaceId)).toEqual([
        "workspace-c",
      ]);
      const handoff = handoffFor(["workspace-a", "workspace-b"]);
      await expect(transfer(handoff)).rejects.toThrow("workspace_not_authorized");
      expect(handoff.probeTarget).not.toHaveBeenCalled();
      expect(lead(source)).toBeDefined();
      expect(lead(target)).toBeUndefined();
    });

    it("checks the raw workspace of an unsupported Worker and moves its record intact", async () => {
      const unsupported = { ...lane, agent: "future-agent", workspaceId: "workspace-c" };
      seedLeadFixture(registry, source, (current) => {
        current.lanes = [unsupported as Lane];
      });
      const stored = lead(source)!;
      expect(registry.get(source)?.lanes).toEqual([]);

      await expect(transfer(handoffFor(["workspace-a", "workspace-b"]))).rejects.toThrow(
        "workspace_not_authorized",
      );
      expect(lead(source)).toEqual(stored);
      expect(lead(target)).toBeUndefined();

      await expect(
        transfer(handoffFor(["workspace-a", "workspace-b", "workspace-c"])),
      ).resolves.toMatchObject({ result: { accepted: true } });
      expect(lead(source)).toBeUndefined();
      const { temporaryTeamCover: _cover, ...movedWorker } = unsupported;
      expect(lead(target)?.lanes).toEqual([movedWorker]);
    });

    it.each(["workspace-a", "workspace-b"])(
      "rejects replay when the device has access only to %s",
      async (keptWorkspace) => {
        const request = input();
        await expect(
          transfer(handoffFor(["workspace-a", "workspace-b"]), request),
        ).resolves.toMatchObject({
          result: { accepted: true },
          replayed: false,
        });
        const handoff = handoffFor([keptWorkspace]);
        await expect(transfer(handoff, request)).rejects.toThrow("workspace_not_authorized");
        expect(handoff.probeTarget).not.toHaveBeenCalled();
      },
    );

    it("rejects delete preflight when the delete capability cannot be read", async () => {
      const handoff = handoffFor(["workspace-a", "workspace-b"]);
      const readDeleteCapability = vi.fn(async () => undefined);
      await expect(transfer({ ...handoff, readDeleteCapability })).rejects.toThrow(
        "capability_unavailable",
      );
      expect(readDeleteCapability).toHaveBeenCalledOnce();
      expect(handoff.probeTarget).not.toHaveBeenCalled();
      expect(lead(source)).toBeDefined();
      expect(lead(target)).toBeUndefined();
    });
  });

  it("never commits a transfer after the old report queue read times out", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const waiting = Promise.withResolvers<[]>();
    const reading = Promise.withResolvers<void>();
    const queued = vi.fn(() => {
      reading.resolve();
      return waiting.promise;
    });
    const pumps = new LeadReportPumps();
    const transfers = new LeadReportTransfers(
      registry,
      { queued, check: async () => "clear" },
      vi.fn(),
    );
    const request = input();
    const transfer = () => transfers.transfer(pumps, request, context(), briefEvidence, () => true);
    const refused = vi.fn();
    const completed = vi.fn();
    const observing = transfer().then(completed, (error: Error) => refused(error.message));
    try {
      await reading.promise;
      expect(pumps.transferring(source)).toBe(true);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(refused).toHaveBeenCalledExactlyOnceWith("operation_busy");
      expect(completed).not.toHaveBeenCalled();
      expect(pumps.busy(source)).toBe(false);
      expect(pumps.busy(target)).toBe(false);

      waiting.resolve([]);
      await vi.advanceTimersByTimeAsync(0);
      expect(lead(source)).toBeDefined();
      expect(lead(target)).toBeUndefined();
      expect(readControlReceipt(root, { requestId: request.requestId, deviceId })).toMatchObject({
        found: false,
      });
      await expect(transfer()).resolves.toMatchObject({ accepted: true });
    } finally {
      waiting.resolve([]);
      await observing;
      vi.useRealTimers();
    }
  });

  it("starts with a sealed, stable briefing before ordinary and quit reports after quota sorting", () => {
    seedLeadFixture(registry, source, (current) => {
      current.reportDeliveries = [
        { reportId: "regular", text: "Waiting", occurredAt: 9 },
        { reportId: "quit", text: "Quit", quitLaneId: lane.id, occurredAt: 8 },
      ];
    });
    const previous = lead(source)!;
    const request = input();
    const result = registry.transfer(request, context(), (original, next, db, todos) => {
      const evidence = {
        cutoffAt: 10,
        tasks: [
          { text: "Task before fork", at: 9 },
          { text: "Task after fork", at: 11 },
        ],
        reviews: [{ text: "Review in progress" }],
        pendingReports: 2,
        unconfirmedReports: [],
      };
      prependLeadTransferBriefing(next, request.requestId, original, evidence, db, todos);
      const briefing = next.reportDeliveries[0]!;
      prependLeadTransferBriefing(next, request.requestId, original, evidence, db, todos);
      const replay = structuredClone(next);
      orderUsageBacklog(replay, () => true);
      expect(replay.reportDeliveries![0]).toEqual(briefing);
      expect(next.reportDeliveries).toHaveLength(3);
      expect(briefing.kind).toBe("lead-briefing");
      expect(briefing.text).toContain("Task after fork");
      expect(briefing.text).not.toContain("Task before fork");
      expect(nextLeadReport(next.reportDeliveries, () => true, true)).toEqual(briefing);
      const due = {
        now: 10,
        usageReady: false,
        regular: false,
        enabled: () => true,
        upgrading: () => false,
      };
      expect(selectLeadReportForDispatch(next, due)).toBe(briefing);
      const replayedBriefing = replay.reportDeliveries![0]!;
      replayedBriefing.retryAt = 11;
      expect(selectLeadReportForDispatch(replay, { ...due, regular: true })).toBeUndefined();
      expect(selectLeadReportForDispatch(replay, { ...due, now: 11 })).toBe(replayedBriefing);
      expect(
        nextLeadReport(next.reportDeliveries, ({ kind }) => kind !== "lead-briefing", true),
      ).toBeUndefined();
    });
    expect(registry.transfer(request, context(), vi.fn())).toEqual(result);
    expect(lead(target)?.lanes).toEqual(previous.lanes);
  });
});

it("lets the current report attempt settle while fencing both sessions from new attempts", async () => {
  const pumps = new LeadReportPumps();
  pumps.start("source");
  const proceed = vi.fn();
  const work = pumps.quiesce("source", "target", proceed);
  expect(pumps.transferring("source")).toBe(true);
  expect(pumps.busy("target")).toBe(true);
  expect(pumps.busy("unrelated")).toBe(false);
  await expect(pumps.quiesce("target", "other", vi.fn())).rejects.toThrow("operation_busy");
  expect(proceed).not.toHaveBeenCalled();
  pumps.finish("source");
  await work;
  expect(proceed).toHaveBeenCalledOnce();
  expect(pumps.busy("source")).toBe(false);
  expect(pumps.busy("target")).toBe(false);
});

it("releases the transfer fence at the deadline while a report is still sending", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const pumps = new LeadReportPumps();
  pumps.start("source");
  const proceed = vi.fn();
  const refused = vi.fn();
  const observing = pumps
    .quiesce("source", "target", proceed)
    .catch((error: Error) => refused(error.message));
  try {
    await vi.advanceTimersByTimeAsync(5_000);
    expect(refused).toHaveBeenCalledExactlyOnceWith("operation_busy");
    expect(pumps.transferring("source")).toBe(false);
    expect(pumps.busy("source")).toBe(true);
    expect(pumps.busy("target")).toBe(false);

    pumps.finish("source");
    await vi.advanceTimersByTimeAsync(0);
    expect(proceed).not.toHaveBeenCalled();
  } finally {
    pumps.finish("source");
    await observing;
    vi.useRealTimers();
  }
});
