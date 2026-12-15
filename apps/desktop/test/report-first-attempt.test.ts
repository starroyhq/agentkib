// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  defaultLeadScope,
  LeadRegistry,
  type Lane,
} from "../../../packages/backend/src/orchestration-registry";
import { attributeTurnReport } from "../../../packages/backend/src/orchestration-report-content";
import { workerReportPart } from "../../../packages/backend/src/worker-report-parts";
import {
  recordReports,
  sealReportBatch,
  orderUsageBacklog,
  type ReportPart,
} from "../../../packages/backend/src/report-delivery";
import { reportDeliveryTiming } from "../../../packages/backend/src/orchestration/lead-report-wait";
import { openManagedLedger } from "../../../packages/backend/src/managed-ledger";
import {
  rememberWorkerReport,
  bindWorkerReportMessage,
  projectWorkerReports,
} from "../../../packages/backend/src/worker-report-ledger";
import type { TerminalClock } from "../../../packages/backend/src/sessions/event-clock";

const t = Date.parse("2026-01-01T10:00:00Z"),
  createdAt = new Date(t).toISOString(),
  id = "project";
const lanes: Lane[] = ["B", "A", "C", "D"].map((name) => ({
  id: name,
  name,
  sessionId: "worker-" + name,
  workspaceId: "workspace",
  agent: "codex",
  policyId: null,
  title: null,
  createdAt,
  reportedTurns: [],
  lastReport: null,
}));
let root: string, registry: LeadRegistry;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ak-first-"));
  registry = new LeadRegistry(root, "boot");
  registry.create({
    sessionId: id,
    deviceId: "owner",
    scope: defaultLeadScope(["workspace"]),
    createdAt,
    paused: false,
    reason: null,
  });
  registry.registerWorkers(id, () => lanes, null);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
function add(
  values = [60000, 59000, 62000],
  options: {
    precisions?: Array<1 | 1000>;
    same?: boolean;
    omit?: number;
    modify?: (part: ReportPart) => void;
  } = {},
) {
  const clocks: (TerminalClock | undefined)[] = [];
  const parts = values.map((offset, i) => {
    const lane = lanes[options.same && i === 1 ? 0 : i]!;
    const turnId = "turn-" + i;
    const clock: TerminalClock = {
      atMs: t + offset,
      source: "native",
      precisionMs: options.precisions?.[i] ?? 1,
      turnId,
      outcome: "completed",
    };
    clocks.push(options.omit === i ? undefined : clock);
    const meta = workerReportPart(lane, clock.atMs, { kind: "turn-ended", outcome: "completed" });
    const part: ReportPart = {
      ...attributeTurnReport(lane, "reply " + i, meta, turnId, []),
      occurredAt: t + 60000 + i * 1000,
      sourceLaneIds: [lane.id],
    };
    if (i === 0) options.modify?.(part);
    return part;
  });
  registry.update(id, (lead) => {
    const ids = recordReports(lead, randomUUID(), parts, false, t + 60000);
    registry.reportOrder.observe(lead, parts, ids, clocks);
    sealReportBatch(lead.reportDeliveries![0]!);
  });
  return parts;
}
const lead = () => registry.get(id)!;
const batch = () => lead().reportDeliveries![0]!;
const begin = () => registry.beginReportAttempt(id, batch(), lead());
const body = (parts: ReportPart[]) => parts.map((p) => p.text).join("\n\n");
const card = (text: string) => {
  const requestId = batch().reportId;
  expect(
    bindWorkerReportMessage(root, id, { type: "request", id: requestId }, [requestId], text),
  ).toBe(true);
  return projectWorkerReports(root, id, {
    kind: "user-message",
    content: text,
    worker_report_request_id: requestId,
  });
};
it("leaves the scheduling order intact through sealing, pruning and the first committed attempt", () => {
  const [b, a, c] = add();
  expect(batch().text).toBe(body([b!, a!, c!]));
  const deadline = batch().batchDeadline;
  registry.update(id, (l) => {
    l.lanes = l.lanes.filter((x) => x.id !== "C");
  });
  const original = batch();
  expect(original.occurredAt).toBe(t + 60000);
  expect(original.sourceLaneIds).toEqual(["B", "A"]);
  const receipt = begin()!;
  expect(receipt.delivery.text).toBe(body([a!, b!]));
  expect(batch()).toEqual({ ...original, attempted: true, text: receipt.delivery.text });
  expect(reportDeliveryTiming(batch())?.since).toBe(deadline);
  expect(card(receipt.delivery.text)).toMatchObject({
    worker_reports: { parts: [a!.meta, b!.meta] },
  });
  expect(card(receipt.delivery.text)).not.toHaveProperty("worker_reports.omittedDetails");
  registry = new LeadRegistry(root, "next");
  const retry = begin()!;
  expect(retry.delivery).toEqual(receipt.delivery);
  expect(retry.priorAttemptsRefused).toBe(false);
  expect(card(retry.delivery.text)).toMatchObject({
    worker_reports: { parts: [a!.meta, b!.meta] },
  });
});
it.each([0, 1, 2])(
  "drops source %i without changing the scheduling position against the released backlog",
  (index) => {
    const parts = add();
    const d = { text: "D", reportId: randomUUID(), occurredAt: t + 60500, sourceLaneIds: ["D"] };
    registry.update(id, (l) => {
      l.lanes = l.lanes.filter((x) => x.id !== lanes[index]!.id);
    });
    registry.update(id, (l) => {
      l.pendingReports = [d.text];
      l.pendingReportParts = [[d]];
      orderUsageBacklog(l, () => false);
    });
    const original = lead().reportDeliveries!.find((x) => x.text !== "D")!;
    const survivors = parts.filter((_, i) => i !== index);
    expect(original.occurredAt).toBe(survivors[0]!.occurredAt);
    expect(original.sourceLaneIds).toEqual(survivors.flatMap((x) => x.sourceLaneIds!));
    expect(batch().text).toBe(index === 0 ? "D" : body(survivors));
  },
);
it("does not offer a stale snapshot after a membership, authorization or generation change", () => {
  add();
  const before = lead(),
    prior = batch();
  registry.update(id, (l) => {
    l.lanes = l.lanes.filter((x) => x.id !== "C");
  });
  expect(registry.beginReportAttempt(id, prior, before)).toBeUndefined();
  expect(batch().attempted).toBeUndefined();
  const next = lead();
  registry.update(id, (l) => {
    l.paused = true;
    l.reason = "authorization-changed";
  });
  expect(registry.beginReportAttempt(id, next.reportDeliveries![0]!, next)).toBeUndefined();
  expect(batch().attempted).toBeUndefined();
});
it("does not sort an ambiguous second by invented milliseconds or reverse one worker's causal order", () => {
  const parts = add([60800, 60000, 59000], { precisions: [1, 1000, 1] });
  expect(begin()!.delivery.text).toBe(body(parts));
});
it("preserves original order within a worker even if the end clock moved backwards", () => {
  const parts = add(undefined, { same: true });
  expect(begin()!.delivery.text).toBe(body(parts));
});
it("uses one precision across a mixed batch and keeps the original displayed milliseconds", () => {
  const [b, a, c] = add([60800, 59000, 61000], { precisions: [1, 1000, 1] });
  expect(begin()!.delivery.text).toBe(body([a!, b!, c!]));
  expect(batch().text).toContain("10:01:00.800Z");
});
it.each([0, 1])(
  "counts UTF-8 bytes including separators at the 16,000-byte limit + %i",
  (extra) => {
    const parts = add();
    const original = batch();
    const padding = 16000 - Buffer.byteLength(body(parts)) + extra;
    parts[0]!.text += "汉".repeat(Math.floor(padding / 3)) + "X".repeat(padding % 3);
    const text = body(parts);
    expect(Buffer.byteLength(text)).toBe(16000 + extra);
    registry.reportOrder.observe(
      lead(),
      parts,
      parts.map(() => original.reportId),
      parts.map(({ meta }) => ({
        source: "native",
        precisionMs: 1,
        atMs: Date.parse(meta!.occurredAt),
        turnId: meta!.workerTurnId!,
        outcome: "completed",
      })),
    );
    const ordered = registry.reportOrder.ordered(lead(), { ...original, text, parts });
    expect(ordered?.text).toBe(extra ? undefined : body([parts[1]!, parts[0]!, parts[2]!]));
  },
);
it.each([true, false])("does not reuse a bound body when pruning after refusal=%s", (refused) => {
  const parts = add();
  const snapshot = lead();
  const other = new LeadRegistry(root, "boot");
  const committed = begin()!;
  expect(other.beginReportAttempt(id, snapshot.reportDeliveries![0]!, snapshot)).toBeUndefined();
  if (refused) registry.noteReportRefusal(committed.delivery);
  registry.update(id, (l) => {
    l.lanes = l.lanes.filter((lane) => lane.id !== "C");
  });
  expect(registry.pruneDepartedReportSources(lead(), batch())).toBe(true);
  if (refused) {
    expect(batch().reportId).not.toBe(committed.delivery.reportId);
    expect(batch().text).toBe(body(parts.slice(0, 2)));
    expect(batch().attempted).toBeUndefined();
  } else {
    expect(lead().reportDeliveries).toEqual([]);
    expect(JSON.stringify(lead())).toContain("control-outcome-unconfirmed");
  }
});
it.each([
  "missing",
  "restart",
  "already-bound",
  "review",
  "urgent",
  "limit",
  "oversize",
  "different body",
])("does not reconstruct %s evidence", (kind) => {
  const parts = add(undefined, {
    omit: kind === "missing" ? 1 : undefined,
    modify: (p) => {
      if (kind === "review") p.meta!.meta = { reviewExchange: "x" };
      if (kind === "urgent") p.urgent = true;
      if (kind === "limit") p.meta!.kind = "usage-limit";
    },
  });
  if (kind === "restart") registry = new LeadRegistry(root, "boot2");
  if (kind === "already-bound") rememberWorkerReport(root, id, batch());
  if (kind === "oversize" || kind === "different body")
    registry.update(id, (l) => {
      const r = l.reportDeliveries![0]!;
      if (kind === "oversize") r.parts![0]!.text += "汉".repeat(5500);
      r.text = body(r.parts!) + (kind === "different body" ? "..." : "");
    });
  const prior = batch();
  expect(begin()!.delivery.text).toBe(prior.text);
  expect(batch().parts).toHaveLength(parts.length);
});
function trigger(table: string) {
  const db = openManagedLedger(root, true)!;
  try {
    db.exec(
      "CREATE TRIGGER fail_once BEFORE " +
        (table === "orchestration_leads" ? "UPDATE" : "INSERT") +
        " ON " +
        table +
        (table === "orchestration_leads"
          ? " WHEN json_extract(NEW.record, '$.reportDeliveries[0].attempted')=1"
          : "") +
        " BEGIN SELECT RAISE(ABORT,'write failed'); END",
    );
  } finally {
    db.close();
  }
}
it("falls back to the original body on view failure but still marks the attempt", () => {
  const parts = add();
  rememberWorkerReport(root, "unused", batch());
  trigger("worker_report_deliveries");
  expect(begin()!.delivery.text).toBe(body(parts));
  expect(batch().attempted).toBe(true);
});
it("rolls back the first view and attempt together when the registry cannot commit", () => {
  add();
  const original = batch();
  rememberWorkerReport(root, "unused", original);
  trigger("orchestration_leads");
  expect(begin).toThrow();
  expect(batch()).toEqual(original);
  const db = openManagedLedger(root, true)!;
  try {
    expect(
      db.prepare("SELECT 1 FROM worker_report_deliveries WHERE session_id=?").get(id),
    ).toBeUndefined();
  } finally {
    db.close();
  }
});
