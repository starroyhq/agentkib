// @vitest-environment node
import "@testing-library/jest-dom/vitest";
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { JSDOM } from "jsdom";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  claimManagedCommand,
  openManagedLedger,
} from "../../../packages/backend/src/managed-ledger";
import { WorkerDispatchLedger } from "../../../packages/backend/src/orchestration/worker-dispatch-ledger";
import { LeadRegistry, type Lane } from "../../../packages/backend/src/orchestration-registry";
import { SessionSentAttachments } from "../../../packages/backend/src/session-sent-attachments";
import { UnknownPreservationCard } from "../../../packages/session-ui/src/agents/antigravity/unknown-preservation-card";
import { toUnknownPreservationProjection } from "../../../packages/session-ui/src/agents/antigravity/unknown-preservation-adapter";

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "http://localhost",
});
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  HTMLElement: dom.window.HTMLElement,
  Node: dom.window.Node,
  getComputedStyle: dom.window.getComputedStyle,
});
Object.defineProperty(globalThis, "navigator", {
  value: dom.window.navigator,
  configurable: true,
});

const leadId = "lead";
const requestId = "3c0b8e34-31ea-48a9-9c9e-f2d168e0dc65";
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

afterEach(() => cleanup());

it("renders the Web preservation card from the production response projection", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "ak-unknown-card-chain-"));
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
  const ledger = new WorkerDispatchLedger(registry);
  try {
    const request = { requestId, operation: "send" as const, text: "Projected chain draft" };
    claimManagedCommand(dataDir, requestId, lane.sessionId, "worker-send-card-chain", "desktop", {
      operation: "send",
      workspaceId: lane.workspaceId,
      runtimeBootId: "boot",
    });
    ledger.registerTask(
      registry.get(leadId)!,
      lane,
      request,
      undefined,
      request.text.length,
      undefined,
    )!();
    ledger.initial(request, { controlOutcome: "unknown" }, undefined);
    const database = openManagedLedger(dataDir)!;
    try {
      database.prepare("UPDATE managed_commands SET result=? WHERE request_id=?").run(
        JSON.stringify({
          accepted: false,
          controlOutcome: "unknown",
          workerUnknownPreserved: true,
          preservationState: "unknown-fenced",
          preservationReason: "source-changed",
          capabilityReason: "session-read-only",
          preservationSource: "managed-ledger",
          observationWindow: "commit-to-receipt",
          evidenceVersion: "chain-v1",
          draftProjection: { text: request.text, items: [] },
        }),
        requestId,
      );
    } finally {
      database.close();
    }
    const raw = {
      id: `codex-tool:${requestId}`,
      kind: "tool-summary",
      tool_name: "worker_send",
      tool_status: "completed",
      tool: {
        mcp: { server: "agentkib_workers", tool: "worker_send" },
        content: [
          {
            type: "text",
            label: "output",
            text: JSON.stringify({
              accepted: false,
              controlOutcome: "unknown",
              requestId,
              operation: "send",
            }),
          },
        ],
      },
    };
    const projected = await new SessionSentAttachments(dataDir, {}).response(
      { operation: "events", sessionId: leadId },
      { events: [raw], next_cursor: null },
    );
    const card = projected.events[0]?.worker_dispatch;
    const projection = toUnknownPreservationProjection(card);
    expect(card).toMatchObject({
      operation: "send",
      requestId,
      preservationState: "unknown-fenced",
    });
    expect(projection).toMatchObject({
      requestId,
      state: "unknown-fenced",
      preservationSource: "managed-ledger",
      observationWindow: "commit-to-receipt",
    });

    const view = render(<UnknownPreservationCard projection={projection!} locale="en-US" />);
    expect(view.getByRole("status")).toHaveTextContent("source or host changed");
    expect(view.getByLabelText("Source fact")).toHaveTextContent("managed-ledger");
    expect(view.getByLabelText("Observation window")).toHaveTextContent("commit-to-receipt");
  } finally {
    ledger.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
