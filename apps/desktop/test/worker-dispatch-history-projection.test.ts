import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { WorkerDispatchLedger } from "../../../packages/backend/src/orchestration/worker-dispatch-ledger";
import type { Lane } from "../../../packages/backend/src/orchestration-registry";
import { SessionSentAttachments } from "../../../packages/backend/src/session-sent-attachments";
import { snapshotHistoryFromPage } from "../../../packages/backend/src/session-snapshot-history";

const lead = { sessionId: "lead", deviceId: "desktop" };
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
const requestId = "b03ed6f8-9328-464e-98d6-dd39a32b77ba";
const forwardedId = "c08064e7-66e8-4303-bb7f-4d23910f821e";
function result(id: string) {
  return {
    id: `dsh-tool:${id}`,
    kind: "tool-summary",
    tool_name: "worker_send",
    tool_status: "completed",
    content: JSON.stringify({ accepted: true, requestId: id }),
  };
}

it("reads the durable status from the sending lead and strips unverified cards", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "ak-dispatch-projection-"));
  const ledger = new WorkerDispatchLedger(dataDir);
  try {
    const request = { requestId, operation: "queue-add" as const, text: "Prepare the fix" };
    ledger.remember(lead, lane, request, "Regression", request.text.length, false);
    ledger.initial(request, { controlOutcome: "accepted" }, "queued");
    ledger.remember(
      lead,
      lane,
      { ...request, requestId: forwardedId },
      undefined,
      request.text.length,
      true,
    );
    const event = result(requestId);
    const forward = result(forwardedId);
    const wrongTool = { ...event, tool_name: "worker_review" };
    const unrelated = { id: "copy", kind: "user-message", content: event.content };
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
