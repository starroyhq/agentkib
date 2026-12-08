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
function dispatchFixture(dataDir: string) {
  const registry = new LeadRegistry(dataDir, "fixture-boot");
  registry.registerWorkers(
    leadId,
    () => [lane],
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
