// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { leadReportTransferAdapter } from "../../../packages/backend/src/agents/lead-report-transfer-adapter";
import { readControlReceipt } from "../../../packages/backend/src/control-receipt";
import {
  claimManagedCommand,
  openManagedLedger,
  finishManagedCommand,
} from "../../../packages/backend/src/managed-ledger";
import {
  leadReportTransferReceiptReader,
  MessageLeadReports,
} from "../../../packages/backend/src/message-lead-reports";
import {
  defaultLeadScope,
  LeadRegistry,
  type Lane,
} from "../../../packages/backend/src/orchestration-registry";
import {
  attributeTurnReport,
  workerReport,
} from "../../../packages/backend/src/orchestration-report-content";
import { OrchestrationService } from "../../../packages/backend/src/orchestration-service";
import { leadReportRequestId } from "../../../packages/backend/src/orchestration/lead-report-identities";
import { LeadReportPumps } from "../../../packages/backend/src/orchestration/lead-report-pumps";
import { LeadReportTransfers } from "../../../packages/backend/src/orchestration/lead-report-transfer";
import { recordReports, sealReportBatch } from "../../../packages/backend/src/report-delivery";
import {
  bindWorkerReportMessage,
  projectWorkerReports,
  hasWorkerReportRequest,
  readWorkerReportMessageIds,
  rememberWorkerReport,
} from "../../../packages/backend/src/worker-report-ledger";
import { workerReportPart } from "../../../packages/backend/src/worker-report-parts";

const source = "old-lead";
const target = "new-lead";
const deviceId = "owner";
const workspaceId = "workspace";
const createdAt = "2026-12-01T00:00:00Z";
const lanes: Lane[] = ["B", "A", "C"].map((name) => ({
  id: "lane-" + name,
  name,
  sessionId: "worker-" + name,
  agent: "codex",
  workspaceId,
  policyId: null,
  title: null,
  createdAt,
  reportedTurns: [],
  lastReport: null,
}));
function completion(lane: Lane, i: number) {
  const occurredAt = Date.parse(createdAt) + (60 + i) * 1000;
  const reply = "Result from " + lane.name;
  return {
    occurredAt,
    sourceLaneIds: [lane.id],
    ...attributeTurnReport(
      lane,
      workerReport(lane, "turn ended: completed", reply),
      workerReportPart(lane, occurredAt, { kind: "turn-ended", outcome: "completed", reply }),
      "turn-" + lane.name + "-" + i,
      [],
    ),
  };
}
const parts = lanes.map(completion);
const remaining = parts.slice(0, 2);
const originalText = parts.map(({ text }) => text).join("\n\n");
const remainingText = remaining.map(({ text }) => text).join("\n\n");

describe("Worker report projection after Lead transfer", () => {
  let root: string;
  let registry: LeadRegistry;
  let reportId: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ak-worker-report-transfer-"));
    registry = new LeadRegistry(root, "boot");
    registry.create({
      sessionId: source,
      deviceId,
      createdAt,
      scope: defaultLeadScope([workspaceId]),
      paused: false,
      reason: null,
    });
    registry.registerWorkers(source, () => lanes, null);
    reportId = randomUUID();
    registry.update(source, (lead) => {
      recordReports(lead, reportId, parts, false, parts[0]!.occurredAt);
      sealReportBatch(lead.reportDeliveries![0]!);
    });
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function removeC(id: string) {
    registry.update(id, (lead) => {
      lead.lanes = lead.lanes.filter((lane) => lane.id !== "lane-C");
    });
  }

  function attempt() {
    const delivery = registry.get(source)!.reportDeliveries![0]!;
    registry.beginReportAttempt(source, delivery, registry.get(source)!);
    rememberWorkerReport(root, source, delivery);
    expect(
      bindWorkerReportMessage(
        root,
        source,
        { type: "request", id: reportId },
        [reportId],
        delivery.text,
      ),
    ).toBe(true);
    claimManagedCommand(root, reportId, source, "fixture", deviceId, { operation: "send" });
  }

  function refuse() {
    finishManagedCommand(root, reportId, { accepted: false, controlOutcome: "not-dispatched" });
  }

  function transfersFor(current: LeadRegistry) {
    const reports = new MessageLeadReports({
      dataDir: () => root,
      transferReceipt: leadReportTransferReceiptReader(() => root),
      live: async () => ({}),
      control: async () => {
        throw new Error("unexpected dispatch during transfer");
      },
      queue: async () => ({ data: [] }),
    });
    const adapter = leadReportTransferAdapter(() => ({ kind: "message", reports }));
    return new LeadReportTransfers(current, adapter, vi.fn());
  }

  async function transfer(from = source, to = target) {
    const lead = registry.get(from)!;
    const transfers = transfersFor(registry);
    const plan = await transfers.plan(lead, vi.fn());
    registry.transfer(
      {
        operation: "lead-transfer",
        sessionId: from,
        targetSessionId: to,
        requestId: randomUUID(),
        expectedRevision: lead.revision,
        expectedLeadCreatedAt: lead.createdAt,
      },
      {
        deviceId,
        sourceWorkspaceId: workspaceId,
        targetWorkspaceId: workspaceId,
        assertCurrent: vi.fn(),
      },
      (previous, next, db) => transfers.prepare(plan, previous, next, db),
    );
    return leadReportRequestId(reportId, registry.get(to)!);
  }

  function project(id: string, requestId: string, content: string) {
    return projectWorkerReports(root, id, {
      id: "native-message",
      kind: "user-message",
      worker_report_request_id: requestId,
      content,
    });
  }

  async function dispatch(
    queued?: { id: string; part: (typeof parts)[number] },
    destination = target,
  ) {
    const calls: Record<string, unknown>[] = [];
    const queue: Record<string, unknown>[] = [];
    const reports = new MessageLeadReports({
      dataDir: () => root,
      live: async () => ({ status: queued ? "running" : "idle", executionMode: "codex-managed" }),
      receipt: (requestId, deviceId) => readControlReceipt(root, { requestId, deviceId }),
      queue: async () => ({ data: queue }),
      control: async (value, report) => {
        report?.beforeDispatch();
        calls.push(value);
        if (value.operation === "queue-add")
          queue.push({ id: "row", clientUserMessageId: value.requestId, input: value.text });
        return { accepted: true };
      },
    });
    if (queued) {
      const { id, part } = queued;
      rememberWorkerReport(root, target, { reportId: id, text: part.text, parts: [part] });
      await reports.send(target, deviceId, part.text, () => true, id);
    }
    const service = new OrchestrationService(
      root,
      "restarted",
      {
        control: async () => ({}),
        live: async () => ({}),
        events: async () => [],
        session: () => ({ agent: "codex", workspaceId, title: null }),
        workspaces: () => [{ id: workspaceId, name: "Fixture" }],
      },
      () => true,
      (id, device, text, guard, batch, _timing, options) =>
        reports.send(id, device, text, guard, batch, options),
    );
    const settled = Promise.withResolvers<void>();
    const finish = LeadReportPumps.prototype.finish;
    const pump = vi
      .spyOn(LeadReportPumps.prototype, "finish")
      .mockImplementation(function (this: LeadReportPumps, id) {
        finish.call(this, id);
        if (id === destination) settled.resolve();
      });
    try {
      service.terminalLeadAttached(destination);
      await settled.promise;
      return calls;
    } finally {
      pump.mockRestore();
      await service.close();
    }
  }

  it.each([
    { remove: true, lost: null },
    { remove: false, lost: null },
    { remove: false, lost: "source row" },
    { remove: false, lost: "source table" },
    { remove: false, lost: "target row" },
    { remove: false, lost: "target table" },
  ] as const)(
    "delivers the committed permutation when remove=$remove, lost=$lost",
    async ({ remove, lost }) => {
      const loseView = (id: string) => {
        const database = openManagedLedger(root, true)!;
        try {
          if (lost?.endsWith("table")) database.exec("DROP TABLE worker_report_deliveries");
          else
            database
              .prepare("DELETE FROM worker_report_deliveries WHERE session_id=? AND report_id=?")
              .run(id, reportId);
        } finally {
          database.close();
        }
      };
      const rows = parts.map((p, i) =>
        i === 1 ? { ...completion(lanes[1]!, -1), occurredAt: p.occurredAt } : p,
      );
      registry.update(source, (lead) => {
        const batch = lead.reportDeliveries![0]!;
        batch.parts = rows;
        batch.text = rows.map((p) => p.text).join("\n\n");
        registry.reportOrder.observe(
          lead,
          rows,
          rows.map(() => reportId),
          rows.map((p) => ({
            turnId: p.meta!.workerTurnId!,
            outcome: "completed",
            atMs: Date.parse(p.meta!.occurredAt),
            precisionMs: 1,
            source: "native",
          })),
        );
      });
      const lead = registry.get(source)!;
      const { delivery } = registry.beginReportAttempt(source, lead.reportDeliveries![0]!, lead)!;
      const ordered = [rows[1]!, rows[0]!, rows[2]!];
      const text = ordered.map((p) => p.text).join("\n\n");
      expect(delivery.text).toBe(text);
      expect(
        bindWorkerReportMessage(root, source, { type: "request", id: reportId }, [reportId], text),
      ).toBe(true);
      claimManagedCommand(root, reportId, source, "fixture", deviceId, { operation: "send" });
      refuse();
      const originalReceipt = readControlReceipt(root, { requestId: reportId, deviceId });
      if (lost?.startsWith("source")) loseView(source);
      const requestId = await transfer();
      if (lost?.startsWith("target")) loseView(target);
      if (remove) removeC(target);
      const expected = remove ? rows.slice(0, 2) : ordered;
      const body = expected.map((p) => p.text).join("\n\n");
      const calls = await dispatch();
      expect(calls).toHaveLength(1);
      expect(calls).toMatchObject([{ operation: "send", requestId, text: body }]);
      const projected = project(target, requestId, body);
      if (lost) {
        expect(projected).not.toHaveProperty("worker_reports");
        expect(readWorkerReportMessageIds(root, target, requestId, body)).toEqual([]);
      } else {
        expect(projected).toMatchObject({ worker_reports: { parts: expected.map((p) => p.meta) } });
        expect(projected).not.toHaveProperty("worker_reports.omittedDetails");
        expect(project(source, reportId, text)).toMatchObject({
          worker_reports: { parts: ordered.map((p) => p.meta) },
        });
      }
      expect(readControlReceipt(root, { requestId: reportId, deviceId })).toEqual(originalReceipt);
    },
  );

  it.each([
    { removal: "before", attempted: false },
    { removal: "before", attempted: true },
    { removal: "after", attempted: false },
    { removal: "after", attempted: true },
  ])(
    "removes C $removal transfer with attempted=$attempted and reopens the ledger",
    async ({ removal, attempted }) => {
      if (removal === "before") removeC(source);
      if (attempted) {
        attempt();
        refuse();
      }
      const receipt = readControlReceipt(root, { requestId: reportId, deviceId });
      const requestId = await transfer();
      const transferredText = removal === "before" ? remainingText : originalText;
      const transferredParts = removal === "before" ? remaining : parts;
      const originalView = { reportId, parts: transferredParts.map(({ meta }) => meta) };
      const oldIds = readWorkerReportMessageIds(root, target, requestId, transferredText);
      if (removal === "after") removeC(target);
      expect(registry.get(target)?.reportDeliveries).toMatchObject([
        { reportId, text: remainingText, sourceLaneIds: ["lane-B", "lane-A"] },
      ]);
      const calls = await dispatch();
      expect(calls).toMatchObject([{ operation: "send", requestId, text: remainingText }]);
      expect(registry.get(target)?.reportDeliveries).toEqual([]);
      expect(oldIds).toEqual([reportId]);
      expect(readWorkerReportMessageIds(root, target, requestId, transferredText)).toEqual(oldIds);
      expect(readControlReceipt(root, { requestId: reportId, deviceId })).toEqual(receipt);
      if (attempted) {
        expect(receipt).toMatchObject({ found: true, status: "not-dispatched", sessionId: source });
        expect(readWorkerReportMessageIds(root, source, reportId, transferredText)).toEqual([
          reportId,
        ]);
        expect(project(source, reportId, transferredText)).toMatchObject({
          worker_reports: originalView,
        });
      }
      expect(project(target, requestId, remainingText)).toMatchObject({
        worker_reports: { reportId, parts: remaining.map(({ meta }) => meta) },
      });
    },
  );

  function fault(sql: string) {
    const db = openManagedLedger(root, true)!;
    try {
      db.exec(sql);
    } finally {
      db.close();
    }
  }

  it.each(["missing", "wrong", "joined", "update", "table", "insert"])(
    "delivers the surviving body once without a stale card when transfer proof fails (%s)",
    async (mode) => {
      if (mode === "insert") {
        attempt();
        refuse();
        fault(
          "CREATE TRIGGER reject_proof BEFORE INSERT ON worker_report_messages BEGIN SELECT RAISE(ABORT, 'proof'); END",
        );
      }
      const requestId = await transfer();
      if (mode === "insert") fault("DROP TRIGGER reject_proof");
      if (mode === "missing" || mode === "joined") fault("DELETE FROM worker_report_messages");
      if (mode === "wrong") fault(`UPDATE worker_report_messages SET report_ids='["other"]'`);
      if (mode === "update")
        fault(
          "CREATE TRIGGER reject_view BEFORE UPDATE ON worker_report_deliveries BEGIN SELECT RAISE(ABORT, 'view'); END",
        );
      if (mode === "table") fault("DROP TABLE worker_report_deliveries");
      removeC(target);
      const queued =
        mode === "joined" ? { id: randomUUID(), part: completion(lanes[0]!, -1) } : undefined;
      const text = queued ? queued.part.text + "\n\n" + remainingText : remainingText;
      const calls = await dispatch(queued);
      expect(calls).toHaveLength(queued ? 2 : 1);
      expect(calls.at(-1)).toMatchObject({
        requestId,
        text,
        operation: queued ? "queue-update" : "send",
      });
      expect(registry.get(target)?.reportDeliveries).toEqual([]);
      const db = openManagedLedger(root, true)!;
      try {
        expect(hasWorkerReportRequest(db, target, queued?.id ?? requestId)).toBe(true);
      } finally {
        db.close();
      }
      const projected = project(target, queued?.id ?? requestId, text);
      if (mode === "table") {
        // A newly built view may be available, but no stale segment can survive.
        if ("worker_reports" in projected)
          expect(projected).toMatchObject({
            worker_reports: { parts: remaining.map((p) => p.meta) },
          });
      } else expect(projected).not.toHaveProperty("worker_reports");
      if (queued)
        expect(project(target, queued.id, queued.part.text)).toMatchObject({
          worker_reports: { parts: [queued.part.meta] },
        });
    },
  );

  it("never sends when a rollback also loses the mandatory attempt", async () => {
    await transfer();
    removeC(target);
    fault(
      "CREATE TRIGGER abort_attempt BEFORE UPDATE ON worker_report_deliveries BEGIN SELECT RAISE(ROLLBACK, 'attempt'); END",
    );
    expect(await dispatch()).toEqual([]);
    expect(registry.get(target)?.reportDeliveries).toHaveLength(1);
  });

  it("does not overwrite the original lead's card when a batch returns in a later generation", async () => {
    attempt();
    refuse();
    const oldReceipt = readControlReceipt(root, { requestId: reportId, deviceId });
    const first = await transfer();
    const back = await transfer(target, source);
    expect(new Set([reportId, first, back]).size).toBe(3);
    removeC(source);
    expect(await dispatch(undefined, source)).toMatchObject([
      { operation: "send", text: remainingText, requestId: back },
    ]);
    expect(readControlReceipt(root, { requestId: reportId, deviceId })).toEqual(oldReceipt);
    expect(readWorkerReportMessageIds(root, source, reportId, originalText)).toEqual([reportId]);
    expect(project(source, reportId, originalText)).toMatchObject({
      worker_reports: { reportId, parts: parts.map((p) => p.meta) },
    });
    expect(project(source, back, remainingText)).not.toHaveProperty("worker_reports");
  });

  it("keeps an unconfirmed attempt isolated after restart until its source confirms refusal", async () => {
    attempt();
    const requestId = await transfer();
    removeC(target);
    const restarted = new LeadRegistry(root, "reopened");
    const transfers = transfersFor(restarted);
    await transfers.recheck(restarted.get(target));
    expect(await dispatch()).toEqual([]);
    expect(restarted.get(target)?.reportDeliveries).toMatchObject([
      {
        reportId,
        attempted: true,
        text: originalText,
        verifyTarget: { sessionId: source, requestId: reportId },
      },
    ]);
    refuse();
    await transfers.recheck(restarted.get(target));
    expect(await dispatch()).toMatchObject([{ operation: "send", requestId, text: remainingText }]);
    expect(restarted.get(target)?.reportDeliveries).toEqual([]);
    expect(project(target, requestId, remainingText)).toMatchObject({
      worker_reports: { reportId, parts: remaining.map(({ meta }) => meta) },
    });
  });

  it.each([true, false])(
    "joins only the remaining body to the queued row (complete evidence=%s)",
    async (complete) => {
      if (!complete) {
        registry.update(source, (lead) => {
          delete lead.reportDeliveries![0]!.parts![0]!.meta;
        });
      }
      const requestId = await transfer();
      removeC(target);
      const queued = { id: randomUUID(), part: completion(lanes[0]!, -1) };
      const text = queued.part.text + "\n\n" + remainingText;
      expect(await dispatch(queued)).toMatchObject([
        { operation: "queue-add", requestId: queued.id, text: queued.part.text },
        { operation: "queue-update", requestId, queuedSubmissionId: "row", text },
      ]);
      expect(registry.get(target)?.reportDeliveries).toEqual([]);
      expect(project(target, queued.id, queued.part.text)).toMatchObject({
        worker_reports: { reportId: queued.id, parts: [queued.part.meta] },
      });
      const joined = project(target, queued.id, text);
      if (complete) {
        expect(joined).toMatchObject({
          worker_reports: {
            reportId: queued.id,
            parts: [queued.part, ...remaining].map(({ meta }) => meta),
          },
        });
      } else {
        // A card for just the earlier queue item would hide the unstructured remainder.
        expect(joined).toEqual({ id: "native-message", kind: "user-message", content: text });
      }
    },
  );

  it("rebuilds a lost view with omitted details when the formatter actually cut the body", async () => {
    const long = { ...parts[0]!, text: parts[0]!.text + "\n" + "x".repeat(16_001) };
    registry.update(source, (lead) => {
      lead.reportDeliveries = [];
      recordReports(lead, reportId, [long], false, long.occurredAt);
      sealReportBatch(lead.reportDeliveries[0]!);
    });
    const body = registry.get(source)!.reportDeliveries![0]!.text;
    expect(body).toContain("Some report details were omitted.");
    expect(body).not.toContain("x".repeat(32));
    const requestId = await transfer();
    const database = openManagedLedger(root, true)!;
    try {
      database
        .prepare("DELETE FROM worker_report_deliveries WHERE session_id=? AND report_id=?")
        .run(target, reportId);
    } finally {
      database.close();
    }
    const calls = await dispatch();
    expect(calls).toHaveLength(1);
    expect(calls).toMatchObject([{ operation: "send", requestId, text: body }]);
    expect(project(target, requestId, body)).toMatchObject({
      worker_reports: { parts: [long.meta], omittedDetails: true },
    });
  });

  it("delivers only the remaining text when a surviving part lacks metadata", async () => {
    registry.update(source, (lead) => {
      delete lead.reportDeliveries![0]!.parts![0]!.meta;
    });
    const requestId = await transfer();
    removeC(target);
    expect(await dispatch()).toMatchObject([{ operation: "send", requestId, text: remainingText }]);
    expect(registry.get(target)?.reportDeliveries).toEqual([]);
    expect(project(target, requestId, remainingText)).toEqual({
      id: "native-message",
      kind: "user-message",
      content: remainingText,
    });
  });
});
