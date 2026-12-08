import {
  appendClaudeQueuedInput,
  claudeWorkerControlInput,
} from "../../../packages/backend/src/agents/claude/claude-host-control-input";
import { ClaudeHostStateStore } from "../../../packages/backend/src/agents/claude/claude-host-state";
import { openManagedLedger } from "../../../packages/backend/src/managed-ledger";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { WorkerDispatchLedger } from "../../../packages/backend/src/orchestration/worker-dispatch-ledger";
import { LeadRegistry, type Lane } from "../../../packages/backend/src/orchestration-registry";
import { SessionSentAttachments } from "../../../packages/backend/src/session-sent-attachments";
import { snapshotHistoryFromPage } from "../../../packages/backend/src/session-snapshot-history";

const leadId = "lead";
const lane: Lane = {
  id: "lane",
  name: "Worker 1",
  sessionId: "worker",
  workspaceId: "project",
  policyId: null,
  title: null,
  createdAt: "2026-12-08T00:00:00Z",
  reportedTurns: [],
  lastReport: null,
};
function dispatchFixture(dataDir: string, worker = lane) {
  const registry = new LeadRegistry(dataDir, "fixture-boot");
  registry.registerWorkers(
    leadId,
    () => [worker],
    null,
    () => ({
      sessionId: leadId,
      deviceId: "desktop",
      createdAt: lane.createdAt,
      paused: false,
      reason: null,
      scope: { workspaceIds: [lane.workspaceId], policies: [], maxLanes: 1, maxAutoTurns: 1 },
    }),
  );
  return { lead: registry.get(leadId)!, ledger: new WorkerDispatchLedger(registry) };
}

const requestId = "b03ed6f8-9328-464e-98d6-dd39a32b77ba";
const forwardedId = "c08064e7-66e8-4303-bb7f-4d23910f821e";
function result(
  id: string,
  output: Record<string, unknown> = { accepted: true, requestId: id, operation: "queue-add" },
) {
  return {
    id: `codex-tool:${id}`,
    kind: "tool-summary",
    tool_name: "worker_send",
    tool_status: "completed",
    tool: {
      mcp: { server: "agentkib_workers", tool: "worker_send" },
      content: [{ type: "text", label: "output", text: JSON.stringify(output) }],
    },
  };
}

it("reads the durable status from the sending lead and strips unverified cards", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "ak-dispatch-projection-"));
  const { lead, ledger } = dispatchFixture(dataDir);
  try {
    const request = { requestId, operation: "queue-add" as const, text: "Prepare the fix" };
    ledger.registerTask(lead, lane, request, "Regression", request.text.length, undefined)!();
    ledger.initial(request, { controlOutcome: "accepted" }, "queued");
    ledger.registerTask(
      lead,
      lane,
      { ...request, requestId: forwardedId },
      undefined,
      request.text.length,
      undefined,
      () => undefined,
    )!();
    const event = result(requestId);
    const forward = result(forwardedId);
    const wrongTool = {
      ...event,
      tool: { ...event.tool, mcp: { ...event.tool.mcp, tool: "worker_review" } },
    };
    const unrelated = { id: "copy", kind: "user-message", content: requestId };
    const items = [
      event,
      forward,
      wrongTool,
      { ...unrelated, worker_dispatch: { dispatchId: requestId } },
    ];
    const page = { events: items, next_cursor: null };
    const ordinary = [event, forward, wrongTool, unrelated];
    const card = {
      dispatchId: requestId,
      direction: "sent",
      source: "worker-send",
      title: "Regression",
      peer: { label: lane.name, sessionId: lane.sessionId },
    };
    expect(snapshotHistoryFromPage(page, dataDir, lead.sessionId).items).toEqual([
      { ...event, worker_dispatch: { ...card, status: "queued" } },
      ...ordinary.slice(1),
    ]);
    const projection = new SessionSentAttachments(dataDir, {});
    for (const operation of ["events", "desktop-events"]) {
      const input = operation === "events" ? page : { handled: true, page };
      const output = await projection.response({ operation, sessionId: lead.sessionId }, input);
      const expected = {
        ...page,
        events: [
          { ...event, worker_dispatch: { ...card, status: "queued" } },
          ...ordinary.slice(1),
        ],
      };
      expect(output).toEqual(operation === "events" ? expected : { handled: true, page: expected });
    }
    expect(snapshotHistoryFromPage(page, dataDir, "different-lead").items).toEqual(ordinary);
    ledger.started(lane.sessionId, requestId);
    expect(snapshotHistoryFromPage(page, dataDir, lead.sessionId).items[0]).toEqual({
      ...event,
      worker_dispatch: { ...card, status: "sent" },
    });
  } finally {
    ledger.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

it("keeps the original send card off subsequent refusals in history and live updates", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "ak-dispatch-projection-"));
  const { lead, ledger } = dispatchFixture(dataDir);
  try {
    const request = { requestId, operation: "queue-add" as const, text: "Original work" };
    ledger.registerTask(lead, lane, request, undefined, request.text.length, undefined)!();
    ledger.initial(request, { controlOutcome: "accepted" }, "queued");
    const original = result(requestId);
    const refusal = {
      accepted: false,
      controlOutcome: "not-dispatched",
      status: "waiting-for-owner",
      reason: "codex-waiting-for-owner",
      requestId,
    };
    const rejected = [
      result("rejected", refusal),
      result("wrong-operation", { ...refusal, operation: "send" }),
      result("invalid-operation", { ...refusal, operation: "queue-delete" }),
    ].map((event) => ({ ...event, tool_status: "failed" }));
    const card = {
      dispatchId: requestId,
      direction: "sent",
      source: "worker-send",
      peer: { label: lane.name, sessionId: lane.sessionId },
      status: "queued",
    };
    const projectedOriginal = { ...original, worker_dispatch: card };
    const page = { events: [original, ...rejected], next_cursor: null };
    expect(snapshotHistoryFromPage(page, dataDir, lead.sessionId).items).toEqual([
      projectedOriginal,
      ...rejected,
    ]);

    const projection = new SessionSentAttachments(dataDir, {});
    expect(projection.projectConversation(lead.sessionId, original)).toEqual(projectedOriginal);
    for (const event of rejected) {
      expect(projection.projectConversation(lead.sessionId, event)).toEqual(event);
    }
  } finally {
    ledger.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

it("evicts a dispatch card and its mapping without removing the queued work", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "ak-dispatch-retention-"));
  const worker = { ...lane, agent: "claude-code" as const };
  const { lead, ledger } = dispatchFixture(dataDir, worker);
  const store = new ClaudeHostStateStore(dataDir, lead.bootId);
  const enqueue = (id: string) => {
    const request = { requestId: id, operation: "queue-add" as const, text: "Synthetic work" };
    ledger.registerTask(lead, worker, request, undefined, request.text.length, undefined)!();
    const control = claudeWorkerControlInput({ ...request, deviceId: lead.deviceId });
    expect(
      store.command(worker.sessionId, control, worker.workspaceId, (state, database) =>
        appendClaudeQueuedInput(control, state, database, worker.sessionId, [], () => request.text),
      ),
    ).toMatchObject({ accepted: true });
    ledger.initial(request, { controlOutcome: "accepted" }, "queued");
  };
  try {
    const next = "5fadc964-81b7-43b6-aa4f-b1075a935984";
    const oldest = result(requestId);
    const retained = result(forwardedId);
    const projection = new SessionSentAttachments(dataDir, {});
    enqueue(requestId);
    enqueue(forwardedId);
    const projectedOld = projection.projectConversation(leadId, oldest);
    expect(projectedOld).toHaveProperty("worker_dispatch.dispatchId", requestId);

    const db = openManagedLedger(dataDir)!;
    try {
      db.prepare(
        `WITH RECURSIVE fill(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM fill WHERE n<1998)
         INSERT INTO worker_dispatches (
           request_id, lead_id, worker_id, workspace_id, device_id,
           operation, source, label, body_start, body_fingerprint, status
         ) SELECT 'retained-fixture-' || n, ?, ?, ?, ?, 'send',
           'worker-send', 'Worker 1', 0, 'fixture', 'sent' FROM fill`,
      ).run(leadId, worker.sessionId, worker.workspaceId, lead.deviceId);
      enqueue(next);

      expect(
        db
          .prepare("SELECT dispatch_id FROM worker_dispatch_queue_items ORDER BY dispatch_id")
          .all(),
      ).toEqual([{ dispatch_id: next }, { dispatch_id: forwardedId }]);
      expect(
        store.peek(worker.sessionId)?.work.map(({ originRequestId, status }) => ({
          originRequestId,
          status,
        })),
      ).toEqual(
        [requestId, forwardedId, next].map((id) => ({
          originRequestId: id,
          status: "pending",
        })),
      );
      expect(projection.projectConversation(leadId, projectedOld)).toEqual(oldest);
      expect(
        snapshotHistoryFromPage(
          { events: [projectedOld, retained], next_cursor: null },
          dataDir,
          leadId,
        ).items,
      ).toEqual([
        oldest,
        expect.objectContaining({
          worker_dispatch: expect.objectContaining({ dispatchId: forwardedId, status: "queued" }),
        }),
      ]);
    } finally {
      db.close();
    }
  } finally {
    ledger.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
