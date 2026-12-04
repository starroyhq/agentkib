// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectAgentLeadTransferInput } from "@agentkib/runtime-protocol";
import { readControlReceipt } from "../../../packages/backend/src/control-receipt";
import { openManagedLedger } from "../../../packages/backend/src/managed-ledger";
import {
  LeadRegistry,
  defaultLeadScope,
  type Lane,
  type Lead,
} from "../../../packages/backend/src/orchestration-registry";
import { WorkerReviewLedger } from "../../../packages/backend/src/worker-review/ledger";
import { activationWorkTable } from "../../../packages/backend/src/sessions/provider-activation-work";
import { LeadReportPumps } from "../../../packages/backend/src/orchestration/lead-report-pumps";
import { prependLeadTransferBriefing } from "../../../packages/backend/src/orchestration/lead-transfer-briefing";
import { LeadReportTransfers } from "../../../packages/backend/src/orchestration/lead-report-transfer";
import {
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
  selectLeadReportForDispatch,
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

  const input = (): ProjectAgentLeadTransferInput => ({
    operation: "lead-transfer",
    sessionId: source,
    targetSessionId: target,
    requestId: randomUUID(),
    expectedRevision: registry.get(source)!.revision,
    expectedLeadCreatedAt: createdAt,
  });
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
          expect(payload.reply).toEqual({ requestId: "todo-reply", operation: "send", deviceId });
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

  const briefEvidence = {
    tasks: [],
    reviews: [],
    pendingReports: 0,
    unconfirmedReports: [],
    todos: [],
  };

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
    const request = input();
    const seal = () =>
      registry.update(source, (current) => {
        current.reportDeliveries = [{ reportId: "sealed", text: "Last coalesced report" }];
      });
    expect(
      (
        await transfers.transfer(
          new LeadReportPumps(),
          request,
          context(),
          briefEvidence,
          seal,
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
        vi.fn(),
        () => true,
      ),
    ).toMatchObject({ requestId: request.requestId, targetSessionId: target });
  });

  it("leaves the provider queue untouched when authorization changes before commit", async () => {
    const report = { id: "waiting", text: "Keep in old queue" };
    const adapter = {
      queued: async () => [report],
      check: vi.fn<LeadReportTransferAdapter["check"]>(async () => "withdrawable"),
    };
    const transfers = new LeadReportTransfers(registry, adapter, vi.fn());
    const denied = context();
    const seal = () =>
      denied.assertCurrent.mockImplementation(() => {
        throw new Error("workspace-not-authorized");
      });
    await expect(
      transfers.transfer(new LeadReportPumps(), input(), denied, briefEvidence, seal, () => true),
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
      transfers.handoff(
        pumps,
        request,
        { ...handoff, ...extra },
        briefEvidence,
        vi.fn(),
        () => true,
      );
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

  it("checks the source, target and every assigned workspace and rechecks grants at commit", async () => {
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
      transfers.handoff(
        new LeadReportPumps(),
        input(),
        handoff,
        briefEvidence,
        vi.fn(),
        () => true,
      );
    await expect(transfer()).rejects.toThrow("workspace_not_authorized");
    expect(probeTarget).not.toHaveBeenCalled();
    authority.allowedWorkspaces.push("workspace-a");
    await expect(transfer()).rejects.toThrow("session_control_not_allowed");
    expect(lead(source)).toBeDefined();
    expect(lead(target)).toBeUndefined();
    expect(check).not.toHaveBeenCalled();
  });

  it("starts with a sealed, stable briefing before ordinary and quit reports after quota sorting", () => {
    const previous = lead(source)!;
    const request = input();
    const result = registry.transfer(request, context(), (original, next) => {
      next.reportDeliveries = [
        { reportId: "regular", text: "Waiting", occurredAt: 9 },
        { reportId: "quit", text: "Quit", quitLaneId: lane.id, occurredAt: 8 },
      ];
      const evidence = {
        cutoffAt: 10,
        tasks: [
          { text: "Task before fork", at: 9 },
          { text: "Task after fork", at: 11 },
        ],
        reviews: [{ text: "Review in progress" }],
        pendingReports: 2,
        unconfirmedReports: [],
        todos: [{ text: "Decision accepted" }],
      };
      prependLeadTransferBriefing(next, request.requestId, original, evidence);
      const briefing = next.reportDeliveries[0]!;
      prependLeadTransferBriefing(next, request.requestId, original, evidence);
      orderUsageBacklog(next, () => true);
      expect(next.reportDeliveries[0]).toEqual(briefing);
      expect(next.reportDeliveries).toHaveLength(3);
      expect(briefing.kind).toBe("lead-briefing");
      expect(briefing.text).toContain("Task after fork");
      expect(briefing.text).not.toContain("Task before fork");
      expect(briefing.text).toContain("Decision accepted");
      expect(nextLeadReport(next.reportDeliveries, () => true, true)).toEqual(briefing);
      const due = {
        now: 10,
        usageReady: false,
        regular: false,
        enabled: () => true,
        upgrading: () => false,
      };
      expect(selectLeadReportForDispatch(next, due)).toBe(briefing);
      briefing.retryAt = 11;
      expect(selectLeadReportForDispatch(next, { ...due, regular: true })).toBeUndefined();
      expect(selectLeadReportForDispatch(next, { ...due, now: 11 })).toBe(briefing);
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
