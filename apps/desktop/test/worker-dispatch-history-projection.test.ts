import {
  appendClaudeQueuedInput,
  claudeWorkerControlInput,
} from "../../../packages/backend/src/agents/claude/claude-host-control-input";
import { ClaudeHostStateStore } from "../../../packages/backend/src/agents/claude/claude-host-state";
import { parseAntigravityReplay } from "../../../packages/backend/src/agents/antigravity/antigravity-replay";
import {
  claimManagedCommand,
  openManagedLedger,
} from "../../../packages/backend/src/managed-ledger";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  readRecordedWorkerDispatch,
  WorkerDispatchLedger,
} from "../../../packages/backend/src/orchestration/worker-dispatch-ledger";
import { LeadRegistry, type Lane } from "../../../packages/backend/src/orchestration-registry";
import { SessionSentAttachments } from "../../../packages/backend/src/session-sent-attachments";
import {
  acpToolCall,
  codexItemTool,
  claudeToolDetail,
  claudeToolResult,
} from "../../../packages/backend/src/conversation-tools";
import { projectWorkerDispatches } from "../../../packages/backend/src/orchestration/worker-dispatch-projection";
import { workerDispatchProof } from "../../../packages/backend/src/orchestration/worker-dispatch-proof";
import { snapshotHistoryFromPage } from "../../../packages/backend/src/session-snapshot-history";

import { readCodexDocument } from "../../../packages/backend/src/session-document-providers";
import { renderHandoffPreview } from "../../../packages/backend/src/session-handoff";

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

it.each(["codex", "devin", "deepseek-harness"] as const)(
  "keeps the %s provider generation independent from the host boot in strict admission",
  (agent) => {
    const dataDir = mkdtempSync(join(tmpdir(), `ak-dispatch-${agent}-generation-`));
    const providerLane = { ...lane, agent };
    const registry = new LeadRegistry(dataDir, "registry-boot");
    registry.registerWorkers(
      leadId,
      () => [providerLane],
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
    const lead = registry.get(leadId)!;
    const ledger = new WorkerDispatchLedger(registry, undefined, true);
    try {
      const request = {
        requestId: randomUUID(),
        operation: "send" as const,
        text: `${agent} generation`,
        sessionId: providerLane.sessionId,
        deviceId: lead.deviceId,
        laneId: providerLane.id,
        workspaceId: providerLane.workspaceId,
        runtimeBootId: `${agent}-connection-generation`,
      };
      const remember = ledger.registerTask(
        lead,
        providerLane,
        request,
        undefined,
        request.text.length,
        undefined,
      );
      expect(remember).toBeDefined();
      remember!();
      const database = openManagedLedger(dataDir, false)!;
      try {
        expect(
          database
            .prepare("SELECT request_id FROM worker_dispatches WHERE request_id=?")
            .get(request.requestId),
        ).toEqual({ request_id: request.requestId });
      } finally {
        database.close();
      }
    } finally {
      ledger.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  },
);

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

it("fences a retained dispatch when its lane generation is missing", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "ak-dispatch-lane-fence-"));
  const { lead, ledger } = dispatchFixture(dataDir);
  try {
    const request = { requestId: randomUUID(), operation: "send" as const, text: "generation" };
    ledger.registerTask(lead, lane, request, undefined, request.text.length, undefined)!();
    const database = openManagedLedger(dataDir, true)!;
    try {
      database
        .prepare("UPDATE worker_dispatches SET lane_id=NULL WHERE request_id=?")
        .run(request.requestId);
    } finally {
      database.close();
    }
    expect(readRecordedWorkerDispatch(dataDir, lead, lane, request.requestId)).toBeUndefined();
  } finally {
    ledger.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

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
      operation: "queue-add",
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

it("routes a queue dispatch outcome through the registered settlement root", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "ak-dispatch-projection-settlement-"));
  const worker = { ...lane, agent: "claude-code" as const };
  const { lead, ledger } = dispatchFixture(dataDir, worker);
  const store = new ClaudeHostStateStore(dataDir, lead.bootId);
  try {
    const request = { requestId, operation: "queue-add" as const, text: "Settle projection" };
    ledger.registerTask(lead, worker, request, undefined, request.text.length, undefined)!();
    const control = claudeWorkerControlInput({
      ...request,
      deviceId: lead.deviceId,
      runtimeBootId: store.bootId,
      expectedRevision: store.peek(worker.sessionId)?.revision ?? 0,
    });
    expect(
      store.command(worker.sessionId, control, worker.workspaceId, (state, database) =>
        appendClaudeQueuedInput(control, state, database, worker.sessionId, [], () => request.text),
      ),
    ).toMatchObject({ accepted: true });
    ledger.initial(request, { controlOutcome: "accepted" }, "queued");
    const workId = store.peek(worker.sessionId)?.work[0]?.id;
    expect(workId).toEqual(expect.any(String));
    ledger.started(worker.sessionId, requestId, workId);
    expect(ledger.hasUnknown(leadId, lane.sessionId)).toBe(false);
    const projected = projectWorkerDispatches(dataDir, leadId, {
      events: [result(requestId)],
    }).events[0] as Record<string, unknown>;
    expect(projected.worker_dispatch).toMatchObject({
      dispatchId: requestId,
      status: "sent",
    });

    const withheldId = forwardedId;
    const withheldRequest = {
      requestId: withheldId,
      operation: "queue-add" as const,
      text: "Withhold projection",
    };
    ledger.registerTask(
      lead,
      worker,
      withheldRequest,
      undefined,
      withheldRequest.text.length,
      undefined,
    )!();
    const withheldControl = claudeWorkerControlInput({
      ...withheldRequest,
      deviceId: lead.deviceId,
      runtimeBootId: store.bootId,
      expectedRevision: store.peek(worker.sessionId)?.revision ?? 0,
    });
    expect(
      store.command(worker.sessionId, withheldControl, worker.workspaceId, (state, database) =>
        appendClaudeQueuedInput(
          withheldControl,
          state,
          database,
          worker.sessionId,
          [],
          () => withheldRequest.text,
        ),
      ),
    ).toMatchObject({ accepted: true });
    ledger.initial(withheldRequest, { controlOutcome: "unknown" }, undefined);
    const withheldWorkId = store.peek(worker.sessionId)?.work.at(-1)?.id;
    expect(withheldWorkId).toEqual(expect.any(String));
    const withheldProjected = projectWorkerDispatches(dataDir, leadId, {
      events: [
        result(withheldId, {
          accepted: false,
          controlOutcome: "unknown",
          requestId: withheldId,
          operation: "queue-add",
        }),
      ],
    }).events[0] as Record<string, unknown>;
    expect(withheldProjected.worker_dispatch).toMatchObject({
      dispatchId: withheldId,
      status: "unknown",
    });
  } finally {
    ledger.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

it("keeps a mapped queue card synchronized through the settlement root", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "ak-dispatch-projection-sync-"));
  const worker = { ...lane, agent: "claude-code" as const };
  const { lead, ledger } = dispatchFixture(dataDir, worker);
  const store = new ClaudeHostStateStore(dataDir, lead.bootId);
  try {
    const request = { requestId, operation: "queue-add" as const, text: "Sync projection" };
    ledger.registerTask(lead, worker, request, undefined, request.text.length, undefined)!();
    const control = claudeWorkerControlInput({
      ...request,
      deviceId: lead.deviceId,
      runtimeBootId: store.bootId,
      expectedRevision: store.peek(worker.sessionId)?.revision ?? 0,
    });
    expect(
      store.command(worker.sessionId, control, worker.workspaceId, (state, database) =>
        appendClaudeQueuedInput(control, state, database, worker.sessionId, [], () => request.text),
      ),
    ).toMatchObject({ accepted: true });
    ledger.initial(request, { controlOutcome: "accepted" }, "queued");
    const workId = store.peek(worker.sessionId)?.work[0]?.id;
    expect(workId).toEqual(expect.any(String));
    ledger.started(worker.sessionId, requestId, workId);
    const projected = projectWorkerDispatches(dataDir, leadId, {
      events: [result(requestId)],
    }).events[0] as Record<string, unknown>;
    expect(projected.worker_dispatch).toMatchObject({
      dispatchId: requestId,
      status: "sent",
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
      operation: "queue-add",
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

it("projects an unconfirmed dispatch card without settling it", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "ak-dispatch-unknown-card-"));
  const { lead, ledger } = dispatchFixture(dataDir);
  try {
    const request = { requestId, operation: "send" as const, text: "Unconfirmed" };
    ledger.registerTask(lead, lane, request, undefined, request.text.length, undefined)!();
    ledger.initial(
      request,
      { controlOutcome: "unknown", reason: "control-outcome-unconfirmed" },
      undefined,
    );
    const event = result(requestId, {
      accepted: false,
      controlOutcome: "unknown",
      requestId,
      operation: "send",
    });
    const projected = projectWorkerDispatches(dataDir, leadId, { events: [event] }).events[0];
    expect(projected).toMatchObject({
      worker_dispatch: {
        dispatchId: requestId,
        status: "unknown",
        requestId,
      },
    });
  } finally {
    ledger.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

it("runs unknown preservation through the production response projection chain", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "ak-dispatch-response-chain-"));
  const { lead, ledger } = dispatchFixture(dataDir);
  try {
    const request = { requestId, operation: "send" as const, text: "Response chain draft" };
    claimManagedCommand(
      dataDir,
      requestId,
      lane.sessionId,
      "worker-send-response-chain",
      "desktop",
      {
        operation: "send",
        workspaceId: lane.workspaceId,
        runtimeBootId: "boot",
      },
    );
    ledger.registerTask(lead, lane, request, undefined, request.text.length, undefined)!();
    ledger.initial(request, { controlOutcome: "unknown" }, undefined);
    const database = openManagedLedger(dataDir)!;
    try {
      database.prepare("UPDATE managed_commands SET result=? WHERE request_id=?").run(
        JSON.stringify({
          accepted: false,
          controlOutcome: "unknown",
          workerUnknownPreserved: true,
          preservationState: "unknown-unproven",
          draftProjection: { text: request.text, items: [] },
          evidenceVersion: "response-chain-v1",
        }),
        requestId,
      );
    } finally {
      database.close();
    }
    const raw = result(requestId, {
      accepted: false,
      controlOutcome: "unknown",
      requestId,
      operation: "send",
    });
    const response = await new SessionSentAttachments(dataDir, {}).response(
      { operation: "events", sessionId: leadId },
      { events: [raw], next_cursor: null },
    );
    expect(response).toMatchObject({
      events: [
        {
          worker_dispatch: {
            operation: "send",
            requestId,
            preservationState: "unknown-unproven",
            draftProjection: { text: request.text, items: [] },
          },
        },
      ],
    });
  } finally {
    ledger.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

it("projects an existing unknown preservation envelope through the read-only history path", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "ak-dispatch-preservation-projection-"));
  const { lead, ledger } = dispatchFixture(dataDir);
  try {
    const request = { requestId, operation: "send" as const, text: "Preserve this draft" };
    claimManagedCommand(dataDir, requestId, lane.sessionId, "worker-send-fixture", "desktop", {
      operation: "send",
      workspaceId: lane.workspaceId,
      runtimeBootId: "boot",
    });
    ledger.registerTask(lead, lane, request, undefined, request.text.length, undefined)!();
    ledger.initial(request, { controlOutcome: "unknown" }, undefined);
    const database = openManagedLedger(dataDir)!;
    try {
      database.prepare("UPDATE managed_commands SET result=? WHERE request_id=?").run(
        JSON.stringify({
          accepted: false,
          controlOutcome: "unknown",
          workerUnknownPreserved: true,
          preservationState: "unknown-fenced",
          reason: "control-outcome-unconfirmed",
          preservationReason: "source-changed",
          capabilityReason: "shallow-support-operation-disabled",
          preservationSource: "antigravity-acp",
          observationWindow: "commit-to-receipt",
          readCompleteness: "complete",
          unknownSince: 1700000000123,
          evidenceVersion: "ev-7",
          observationSequence: 7,
          draftProjection: {
            text: request.text,
            items: [
              {
                id: "attachment-1",
                label: "screenshot.png",
                kind: "attachment",
                mime: "image/png",
                size: 42,
                version: "v1",
                hash: "sha256:fixture",
              },
              { id: "attachment-unsafe", label: "/Users/private/secret.txt", kind: "attachment" },
              { id: "attachment-drive-relative", label: "C:relative", kind: "attachment" },
            ],
          },
          relatedContentProjection: [
            { id: "reference-1", label: "prior context", kind: "reference", observed: false },
            { id: "reference-missing", label: "no observation" },
            { id: "attachment-unsafe", label: "../secret.txt", kind: "attachment", observed: true },
          ],
        }),
        requestId,
      );
    } finally {
      database.close();
    }

    const event = result(requestId, {
      accepted: false,
      controlOutcome: "unknown",
      requestId,
      operation: "send",
    });
    const projected = snapshotHistoryFromPage(
      { events: [event], next_cursor: null },
      dataDir,
      lead.sessionId,
    ).items[0]!;
    expect(projected.worker_dispatch).toMatchObject({
      dispatchId: requestId,
      status: "unknown",
      requestId,
      preservationState: "unknown-fenced",
      preservationReason: "source-changed",
      capabilityReason: "shallow-support-operation-disabled",
      preservationSource: "antigravity-acp",
      observationWindow: "commit-to-receipt",
      readCompleteness: "complete",
      unknownSince: 1700000000123,
      evidenceVersion: "ev-7",
      observationSequence: 7,
      draftProjection: {
        text: request.text,
        items: [
          expect.objectContaining({
            id: "attachment-1",
            label: "screenshot.png",
            kind: "attachment",
            mime: "image/png",
            size: 42,
            version: "v1",
            hash: "sha256:fixture",
          }),
        ],
      },
      relatedContentProjection: [
        { id: "reference-1", label: "prior context", kind: "reference", observed: false },
      ],
    });
    const card = projected.worker_dispatch as Record<string, unknown>;
    expect((card.draftProjection as { items: unknown[] }).items).toHaveLength(1);
    expect(card.relatedContentProjection).toEqual([
      { id: "reference-1", label: "prior context", kind: "reference", observed: false },
    ]);
  } finally {
    ledger.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

it("does not borrow preservation fields from malformed or neighboring records", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "ak-dispatch-preservation-gaps-"));
  const { lead, ledger } = dispatchFixture(dataDir);
  const missingDraftId = "9c0d6a8a-71dc-4c54-b3ef-7029d62a91c1";
  const seed = (id: string, encoded: string) => {
    claimManagedCommand(dataDir, id, lane.sessionId, `worker-send-${id}`, "desktop", {
      operation: "send",
      workspaceId: lane.workspaceId,
      runtimeBootId: "boot",
    });
    const request = { requestId: id, operation: "send" as const, text: id };
    ledger.registerTask(lead, lane, request, undefined, request.text.length, undefined)!();
    ledger.initial(request, { controlOutcome: "unknown" }, undefined);
    const database = openManagedLedger(dataDir)!;
    try {
      database.prepare("UPDATE managed_commands SET result=? WHERE request_id=?").run(encoded, id);
    } finally {
      database.close();
    }
  };
  try {
    seed(forwardedId, "{broken");
    seed(
      missingDraftId,
      JSON.stringify({
        accepted: false,
        controlOutcome: "unknown",
        workerUnknownPreserved: true,
        preservationState: "unknown-fenced",
      }),
    );
    const projected = projectWorkerDispatches(dataDir, leadId, {
      events: [
        result(forwardedId, {
          accepted: false,
          controlOutcome: "unknown",
          requestId: forwardedId,
          operation: "send",
        }),
        result(missingDraftId, {
          accepted: false,
          controlOutcome: "unknown",
          requestId: missingDraftId,
          operation: "send",
        }),
        { id: "neighbor", kind: "user-message", content: "neighbor must not supply a draft" },
      ],
    });
    const malformedCard = (projected.events[0] as Record<string, unknown>)
      .worker_dispatch as Record<string, unknown>;
    const missingCard = (projected.events[1] as Record<string, unknown>).worker_dispatch as Record<
      string,
      unknown
    >;
    expect(malformedCard).not.toHaveProperty("preservationState");
    expect(missingCard).toMatchObject({ preservationState: "unknown-fenced" });
    expect(missingCard).not.toHaveProperty("draftProjection");
    expect(projected.events[2]).toEqual({
      id: "neighbor",
      kind: "user-message",
      content: "neighbor must not supply a draft",
    });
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
    const control = claudeWorkerControlInput({
      ...request,
      deviceId: lead.deviceId,
      runtimeBootId: store.bootId,
      expectedRevision: store.peek(worker.sessionId)?.revision ?? 0,
    });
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
      ).toEqual([{ dispatch_id: next }, { dispatch_id: requestId }, { dispatch_id: forwardedId }]);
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
      expect(projection.projectConversation(leadId, projectedOld)).toMatchObject({
        worker_dispatch: { dispatchId: requestId, status: "queued" },
      });
      expect(
        snapshotHistoryFromPage(
          { events: [projectedOld, retained], next_cursor: null },
          dataDir,
          leadId,
        ).items,
      ).toEqual([
        expect.objectContaining({
          worker_dispatch: expect.objectContaining({ dispatchId: requestId, status: "queued" }),
        }),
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

it.each([false, true])(
  "projects a Claude dispatch refusal for display with escaped fields=%s",
  (escaped) => {
    const receipt = {
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "operation_busy",
      reasonDetail: "session-retiring",
      requestId,
      operation: "send",
      token: "dispatch-credential-canary",
    };
    const output = escaped
      ? JSON.stringify(receipt)
          .replace("reasonDetail", "reason\\u0044etail")
          .replace("session-retiring", "session\\u002dretiring")
      : JSON.stringify(receipt);
    const mcp = "mcp__agentkib-bridge__worker_send";
    const tool = claudeToolDetail(
      mcp,
      {},
      claudeToolResult(undefined, [{ type: "text", text: output }]),
    );
    const event = {
      id: "synthetic-result",
      kind: "tool-summary",
      tool_name: mcp,
      tool_status: "failed",
      tool,
    };
    const ordinary = { id: "ordinary", kind: "user-message", content: output };
    const page = projectWorkerDispatches(undefined, leadId, { events: [event, ordinary] });
    const shown = JSON.stringify(page.events[0]);
    expect(shown).toContain("Not sent");
    expect(shown).not.toMatch(/session-retiring|reasonDetail|dispatch-credential-canary/);
    expect(workerDispatchProof(page.events[0]!)).toEqual({ operation: "send", requestId });
    expect(page.events[1]).toEqual(ordinary);
    expect(JSON.parse(output)).toEqual(receipt);
  },
);

it.each(["missing", "unreadable", "contradictory", "matching"] as const)(
  "projects a replay envelope with a %s alternate result",
  (alternate) => {
    const receipt = {
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "operation_busy",
      reasonDetail: "session-retiring",
      requestId,
      operation: "send",
    };
    const encoded = JSON.stringify(receipt).replace("session-retiring", "session\\u002dretiring");
    const other = {
      missing: "",
      unreadable: '{"reasonDetail":"session-ret',
      contradictory: JSON.stringify({ ...receipt, controlOutcome: "unknown" }),
      matching: encoded,
    }[alternate];
    const { events, turns } = parseAntigravityReplay([
      {
        sessionUpdate: "tool_call",
        toolCallId: "synthetic-call",
        title: "mcp_agentkib_workers_worker_send",
        status: "in_progress",
        rawInput: { note: "literal session-retiring in input" },
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "synthetic-call",
        status: "in_progress",
        rawOutput: JSON.parse(encoded),
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "synthetic-call",
        status: "failed",
        content: [{ type: "content", content: { type: "text", text: other } }],
      },
    ]);
    expect(events[0]?.content).toContain("literal session-retiring in input");
    expect(events[1]?.content).toBe("Dispatch result unavailable.");
    const result = events.at(-1)!;
    if (alternate === "matching") {
      expect(result.content).toContain("Not sent");
      expect(JSON.parse(result.content!).requestId).toBe(requestId);
    } else expect(result.content).toBe("Dispatch result unavailable.");
    expect(result.content).not.toMatch(/session-retiring|reasonDetail/);
    expect(JSON.stringify(turns.at(-1))).toContain("reasonDetail");
  },
);

it("uses the public result for a worker MCP call with an ACP shell kind", () => {
  const receipt = {
    accepted: false,
    controlOutcome: "not-dispatched",
    reason: "operation_busy",
    reasonDetail: "session-retiring",
    requestId,
    operation: "send",
  };
  const output = JSON.stringify(receipt);
  const projected = acpToolCall(
    { kind: "execute", rawInput: { command: "echo Private" } },
    { status: "failed", content: [{ type: "content", content: { type: "text", text: output } }] },
    "mcp__agentkib-bridge__worker_send",
  );
  expect(JSON.stringify(projected)).toContain("Not sent");
  expect(JSON.stringify(projected)).not.toMatch(/session-retiring|reasonDetail/);
});

it("hides an archived machine result in ordinary details and preserves a same-text archive note", () => {
  const reasonDetail = "session-retiring";
  const raw = {
    archive_id: requestId,
    chunk_count: 2,
    hits: [
      {
        block_type: "tool-result",
        chunk_id: "chunk-000001",
        part: 1,
        parts: 1,
        content: JSON.stringify({
          call_id: "original-call",
          output: JSON.stringify({ reasonDetail, controlOutcome: "not-dispatched" }),
          is_error: true,
        }),
        snippet: "reasonDetail",
      },
      {
        block_type: "text",
        chunk_id: "chunk-000002",
        part: 1,
        parts: 1,
        content: "ordinary-note session-retiring",
      },
    ],
  };
  const original = JSON.stringify(raw);
  const tool = claudeToolDetail(
    "mcp__agentkib__session_search",
    {},
    claudeToolResult(undefined, [{ type: "text", text: original }]),
  );
  const output = JSON.stringify(tool);
  expect(output).toContain("Dispatch result unavailable.");
  expect(output).not.toContain("reasonDetail");
  expect(output.match(/session-retiring/g)).toHaveLength(1);
  expect(output).toContain("ordinary-note session-retiring");
  expect(JSON.stringify(raw)).toBe(original);
});

it("omits an incomplete archive envelope even when its retirement reason is escaped", () => {
  const original = JSON.stringify({
    rawOutput: {
      chunk_id: "chunk-000001",
      block_type: "tool-result",
      content: '{"reasonDetail":"session\\u002dretiring","controlOutcome":"not-dispatched"}',
    },
    contentText: "{",
  });
  const tool = claudeToolDetail(
    "mcp__agentkib__session_read_chunk",
    {},
    claudeToolResult(undefined, [{ type: "text", text: original }]),
  );
  const output = JSON.stringify(tool);
  expect(output).toContain("Dispatch result unavailable.");
  expect(output).not.toContain("reasonDetail");
});

const unconfirmedReceipt = {
  accepted: false,
  controlOutcome: "not-dispatched",
  reason: "session-unavailable",
  reasonDetail: "session-retiring",
  requestId,
  operation: "send",
};

it.each(["repeat", "alternate", "rename", "rename-after"] as const)(
  "keeps AGY replay proof and both byte counts on %s",
  (shape) => {
    const body = JSON.stringify(unconfirmedReceipt);
    const update = { sessionUpdate: "tool_call_update", toolCallId: "call", status: "failed" };
    const start = {
      ...update,
      sessionUpdate: "tool_call",
      status: "pending",
      title: "mcp_agentkib_workers_worker_send",
    };
    const first = { ...update, rawOutput: unconfirmedReceipt };
    const follow = {
      repeat: first,
      alternate: {
        ...update,
        content: [{ type: "content", content: { type: "text", text: body } }],
      },
      rename: { ...first, title: "Task failed" },
      "rename-after": { ...update, title: "Task failed" },
    }[shape];
    const replay = parseAntigravityReplay([start, first, follow]);
    const output = replay.events.at(-1)?.content;
    expect(output).toContain("could not confirm");
    expect(output).not.toMatch(/session-retiring|reasonDetail/);
    const raw = replay.turns.at(-1)?.blocks[0];
    expect(raw).toMatchObject({
      type: "tool-result",
      output: expect.stringContaining("session-retiring"),
    });
    expect(replay.toolOutputBytes).toBe(
      Buffer.byteLength(raw?.type === "tool-result" ? raw.output : "") + Buffer.byteLength(output!),
    );
  },
);

it.each(["session_search", "session_read_chunk"])(
  "protects then truncates long ordinary %s",
  (name) => {
    const note = "ordinary-note-" + "n".repeat(5000) + "-readable-tail";
    const block = { block_type: "text", chunk_id: "chunk-000001", content: note };
    const payload = name === "session_search" ? { hits: [block] } : block;
    const tool = claudeToolDetail(
      `mcp__agentkib__${name}`,
      {},
      claudeToolResult(undefined, [{ type: "text", text: JSON.stringify(payload) }]),
    );
    const { events } = projectWorkerDispatches(undefined, leadId, {
      events: [{ kind: "tool-summary", tool_name: name, tool }],
    });
    expect(events[0]?.tool?.content).toContainEqual(
      expect.objectContaining({
        label: "output",
        text: expect.stringContaining("readable-tail"),
        truncated: true,
      }),
    );
  },
);

it("protects secret keys in retained archive fields after interpreting the tool result", () => {
  const payload = {
    hits: [
      {
        chunk_id: "chunk-000001",
        block_type: "tool-result",
        content: JSON.stringify(unconfirmedReceipt),
      },
    ],
    extra: JSON.stringify({ token: "synthetic-archive-secret", label: "keep-ordinary-label" }),
  };
  const tool = codexItemTool({
    type: "mcpToolCall",
    server: "agentkib",
    tool: "session_search",
    status: "completed",
    result: {
      content: [{ type: "text", text: JSON.stringify(payload) }],
      structuredContent: payload,
    },
  });
  expect(JSON.stringify(tool)).toContain("keep-ordinary-label");
  expect(JSON.stringify(tool)).not.toMatch(
    /synthetic-archive-secret|reasonDetail|session-retiring/,
  );
});

it.each(["markdown", "json"] as const)("retains Codex call provenance in %s handoff", (format) => {
  const dataDir = mkdtempSync(join(tmpdir(), "ak-protected-codex-handoff-"));
  try {
    const file = join(dataDir, "rollout.jsonl");
    const row = (payload: Record<string, unknown>) =>
      JSON.stringify({ type: "response_item", payload });
    const archive = JSON.stringify({
      chunk_id: "chunk-000001",
      block_type: "tool-result",
      content: JSON.stringify(unconfirmedReceipt),
    });
    writeFileSync(
      file,
      [
        row({
          type: "function_call",
          call_id: "private",
          namespace: "mcp__agentkib",
          name: "session_read_chunk",
        }),
        row({ type: "function_call_output", call_id: "private", output: archive }),
        row({
          type: "function_call",
          call_id: "ordinary",
          namespace: "mcp__third_party",
          name: "session_read_chunk",
        }),
        row({
          type: "function_call_output",
          call_id: "ordinary",
          output: "ordinary tool-result session-retiring",
        }),
      ].join("\n"),
    );
    const doc = readCodexDocument(
      {
        agent: "codex",
        workspace_id: "workspace",
        title: null,
        created_at: null,
        updated_at: null,
        git_branch: null,
      },
      file,
    );
    const preview = renderHandoffPreview(doc, "codex", format, "2026-12-16T00:00:00Z", "Notice");
    expect(preview.content).not.toContain("reasonDetail");
    expect(preview.content.match(/session-retiring/g)).toHaveLength(1);
    expect(preview.content).toContain("ordinary tool-result session-retiring");
    expect(preview.losses).toContainEqual({ code: "source-content-truncated", count: 1 });
    expect(JSON.stringify(doc)).toContain("reasonDetail");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
