import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import {
  REMOTE_ERROR_CODES as codes,
  projectArchiveWorkerReceipts,
  projectPublicHistoryText,
  projectPublicToolOutput,
} from "@agentkib/runtime-protocol";
import {
  TOOL_DETAIL_LIMITS,
  claudeToolDetail,
  claudeToolResult,
  codexItemTool,
  acpToolCall,
} from "../../../packages/backend/src/conversation-tools";
import {
  OrchestrationService,
  type LaneHost,
} from "../../../packages/backend/src/orchestration-service";
import { projectSearchRecord } from "../../../packages/backend/src/history-search-source-records";
import {
  renderHandoff,
  sanitizeHandoffExport,
} from "../../../packages/backend/src/session-handoff";
import type { SessionDocument } from "../../../packages/backend/src/session-model";
import { projectWorkerDispatchTool } from "../../../packages/session-ui/src/agents/worker-dispatch-presentation";

const archiveId = "0c708abb-e4ed-45e7-9578-bd40afe97e59";
const requestId = "61e41a96-8c5f-4e09-a21d-35c4c4fd5549";
const archiveTool = "mcp__agentkib__session_search";
const workerTool = "mcp__agentkib_workers__worker_send";
const reason = "control-outcome-unconfirmed";
const refusal = JSON.stringify({
  accepted: false,
  requestId,
  controlOutcome: "not-dispatched",
  reason,
  operation: "send",
});
const chunk = (i: number, block_type: string, content: string, part = 1, parts = 1) => ({
  chunk_id: `chunk-${String(i).padStart(6, "0")}`,
  block_id: `block-${String(i + 1 - part).padStart(6, "0")}`,
  turn_id: "turn-2",
  role: "tool",
  timestamp: null,
  block_type,
  part,
  parts,
  content,
});
const call = (name = workerTool) =>
  chunk(1, "tool-call", JSON.stringify({ call_id: "call-1", name, input: "{}" }));
const result = (output = refusal) =>
  chunk(2, "tool-result", JSON.stringify({ call_id: "call-1", output, is_error: true }));
const search = (...hits: ReturnType<typeof chunk>[]) => ({
  archive_id: archiveId,
  chunk_count: hits.length,
  hits: hits.map((hit) => ({ ...hit, snippet: hit.content.slice(0, 500) })),
});

it("projects a verified receipt and preserves the adjacent text that quotes the same code", () => {
  const body = `Runbook: ${reason}`;
  const projected = JSON.parse(
    projectArchiveWorkerReceipts(search(call(), result(), chunk(3, "text", body)))!,
  );
  expect(projected.hits[1]).toMatchObject({
    content: "Not sent · Continuation paused",
    snippet: "Not sent · Continuation paused",
  });
  expect(projected.hits[2]).toMatchObject({ content: body, snippet: body });
  expect(projectArchiveWorkerReceipts(result())).toBeUndefined();
});

it("keeps ordinary split tool results and status-like user text without replacement", () => {
  const output = JSON.stringify({ accepted: false, reason }) + "Ordinary tool notes";
  const payload = JSON.stringify({ call_id: "call-1", output, is_error: false });
  const splitAt = payload.indexOf("Ordinary tool notes") + 8;
  const first = chunk(2, "tool-result", payload.slice(0, splitAt), 1, 2);
  const last = chunk(3, "tool-result", payload.slice(splitAt), 2, 2);
  expect(
    projectArchiveWorkerReceipts(search(call("mcp__notes__read"), first, last)),
  ).toBeUndefined();
  expect(projectArchiveWorkerReceipts(first)).toBeUndefined();
  expect(projectArchiveWorkerReceipts(last)).toBeUndefined();
});

it("keeps a note even when its body is shaped like a receipt", () => {
  expect(projectArchiveWorkerReceipts(search(call("mcp__notes__read"), result()))).toBeUndefined();
  expect(
    projectArchiveWorkerReceipts(
      result(JSON.stringify({ accepted: false, controlOutcome: "not-dispatched", reason })),
    ),
  ).toBeUndefined();
  expect(
    projectArchiveWorkerReceipts(
      result(JSON.stringify({ ...JSON.parse(refusal), report: "Discuss the simulated refusal" })),
    ),
  ).toBeUndefined();
});

it("projects long archive hits before producing Claude, Codex and ACP tool details", () => {
  const input = JSON.stringify(
    search(chunk(3, "text", "Detailed notes. ".repeat(480)), call(), result()),
  );
  const nativeResult = [{ type: "text", text: input }];
  const raw = claudeToolResult(undefined, nativeResult);
  const claude = claudeToolDetail(archiveTool, {}, raw);
  const codex = codexItemTool({
    type: "mcpToolCall",
    server: "agentkib",
    tool: "session_search",
    status: "completed",
    result: { content: nativeResult },
  })?.detail;
  const acp = acpToolCall(
    { content: nativeResult.map((content) => ({ type: "content", content })) },
    {},
    archiveTool,
  ).detail;

  for (const detail of [claude, codex, acp]) {
    const output = detail?.content?.find((item) => item.type === "text" && item.label === "output");
    expect(output).toMatchObject({ type: "text", truncated: true });
    expect(output && output.type === "text" && Buffer.byteLength(output.text)).toBeLessThanOrEqual(
      TOOL_DETAIL_LIMITS.outputBytes,
    );
    expect(JSON.stringify(detail)).not.toContain(reason);
    expect(JSON.stringify(detail)).not.toContain(requestId);
    expect(JSON.stringify(detail)).toContain("dispatch details");
    expect(JSON.stringify(detail)).toContain("Detailed notes.");
  }
  expect(claudeToolDetail("mcp__notes__read", {}, raw)?.content).not.toEqual(claude?.content);
  expect(nativeResult[0]?.text).toBe(input);
});

it("projects only identifiable legacy tail records, retaining a near-match in text", () => {
  const note = "Runbook examples about " + reason + ": " + JSON.stringify(result());
  // Earlier hosts emitted a sorted, pretty-printed JSON tail without the enclosing search object.
  const report = JSON.stringify(
    search(chunk(4, "text", "Intro"), chunk(3, "text", note), call(), result()),
    null,
    2,
  );
  const tail = report.slice(report.indexOf('      "turn_id"'));
  const shown = projectPublicToolOutput(tail, { kind: "archive" }, { completeness: "fragment" });
  expect(shown.kind).toBe("omitted");
  expect(shown.text).toContain("Not sent · Continuation paused");
  expect(shown.text).toContain(JSON.stringify(note).slice(1, -1));
  expect(shown.text).not.toContain(result().content);
  expect(shown.text).toContain("Internal dispatch details omitted.");
});

it("keeps ambiguous, unrelated and incomplete archive call identities from claiming a receipt", () => {
  const wrong = call("mcp__notes__read");
  wrong.chunk_id = "chunk-000003";
  wrong.block_id = "block-000003";
  expect(projectArchiveWorkerReceipts(search(call(), wrong, result()))).toBeUndefined();

  const full = result().content;
  const first = chunk(2, "tool-result", full.slice(0, 94), 1, 2);
  const second = chunk(3, "tool-result", full.slice(94), 2, 2);
  expect(projectArchiveWorkerReceipts(search(call(), first))).toBeUndefined();
  expect(projectArchiveWorkerReceipts(search(call(), first, second))).toContain(
    "Continuation paused",
  );
});

function workerStatus(index: number, blocked: boolean) {
  return {
    worker: "Fixture " + index,
    agent: "antigravity",
    session: "fixture-session-" + index,
    status: blocked ? "unsupported" : "idle",
    ...(blocked && { reason }),
    title: "Worker title retained",
    settings: {
      editable: false,
      model: null,
      reasoningEffort: null,
      speed: null,
      ...(blocked && { reason }),
    },
    lastReport: { text: "Latest worker report", receivedAt: 2000 + index },
  };
}

function workerToolPreviews(
  input: string,
  operation: string,
  server = "agentkib_workers",
  render = false,
) {
  const nativeResult = [{ type: "text", text: input }];
  const name = `mcp__${server}__${operation}`;
  const results = [
    claudeToolDetail(name, {}, claudeToolResult(undefined, nativeResult)),
    codexItemTool({
      type: "mcpToolCall",
      server,
      tool: operation,
      status: "completed",
      result: { content: nativeResult },
    })?.detail,
    acpToolCall(
      {
        status: "completed",
        content: nativeResult.map((content) => ({ type: "content", content })),
      },
      {},
      name,
    ).detail,
  ];
  expect(nativeResult[0]?.text).toBe(input);
  return results.map((nativeDetail) => {
    const detail = render
      ? projectWorkerDispatchTool(
          {
            id: "fixture-call",
            kind: "tool-summary",
            content: "",
            attachment_count: 0,
            truncated: false,
            tool_name: name,
            tool_status: "completed",
            tool: nativeDetail,
          },
          "en-US",
        ).tool
      : nativeDetail;
    const output = detail?.content?.find(
      (item) => item.type === "text" && (item.label === "output" || (render && !item.label)),
    );
    if (output?.type !== "text") throw new Error("worker tool preview missing");
    return output;
  });
}

it.each([12, 15, 16, 20, 26])(
  "projects Worker list fields before bounding a %i-row provider preview",
  (workerCount) => {
    const input = JSON.stringify({
      paused: false,
      workers: Array.from({ length: workerCount }, (_, index) =>
        workerStatus(index, index === 0 || index === workerCount - 1),
      ),
    });

    for (const output of workerToolPreviews(input, "worker_list")) {
      expect(output.truncated).toBe(true);
      expect(output.text).not.toContain(reason);
      expect(output.text).toContain("Outcome unconfirmed");
      expect(output.text).toContain("Worker title retained");
      expect(Buffer.byteLength(output.text)).toBeLessThanOrEqual(TOOL_DETAIL_LIMITS.outputBytes);
    }
    for (const output of workerToolPreviews(input, "worker_list", "notes")) {
      expect(output.text).toContain(reason);
      expect(output.text).not.toContain("Outcome unconfirmed");
    }
  },
);

it("projects long Worker state details and preserves replies mentioning the same reason", () => {
  const phrase = `Worker-authored note about ${reason}.`;
  const input = JSON.stringify({
    ...workerStatus(1, true),
    replies: [{ turn: null, text: phrase.repeat(160) }],
    waitingForUser: [],
  });
  for (const output of workerToolPreviews(input, "worker_read")) {
    expect(output.truncated).toBe(true);
    expect(output.text).toContain(phrase);
    expect(output.text).toContain("Outcome unconfirmed");
    expect(output.text).not.toContain(`"reason": "${reason}"`);
  }
});

const reviewCases = [
  ["worker_list", codes.controlOutcomeUnconfirmed],
  ["worker_list", codes.sessionUnavailable],
  ["worker_review", codes.controlOutcomeUnconfirmed],
  ["worker_review", codes.sessionUnavailable],
  ["worker_settings", codes.workerSettingsUnavailable],
] as const;

it.each(reviewCases)("projects the host-owned reason in %s (%s)", async (operation, code) => {
  const data = await mkdtemp(path.join(tmpdir(), "agentkib-review-display-"));
  const target = "fixture-reviewer";
  const subject = "Review changes";
  let status = "idle";
  const control = vi.fn(async () => ({ accepted: true }));
  const host: LaneHost = {
    projectAgentPlatform: "darwin",
    antigravityAcpEnabled: true,
    control,
    async live(sessionId) {
      const blocked = sessionId === target && status !== "idle";
      return {
        sessionId,
        status: blocked ? status : "idle",
        revision: blocked && status === "unsupported" ? 0 : 3,
        runtimeBootId: "fixture-boot",
        turnId: null,
        sendEnabled: !blocked,
        stopEnabled: false,
        approvals: [],
        questions: [],
        workspaceId: "fixture-workspace",
        ...(blocked && { executionMode: "acp-managed", reason: code }),
      };
    },
    events: async () => [],
    session: (id) => ({
      agent: id === "lead" ? "claude-code" : "antigravity",
      workspaceId: "fixture-workspace",
      title: null,
    }),
    managed: async () => true,
    workspaces: () => [{ id: "fixture-workspace", name: "Fixture" }],
    sessionSettings: async () => ({ available: false }),
  };
  const service = new OrchestrationService(
    data,
    "fixture-boot",
    host,
    () => true,
    () => false,
  );
  try {
    await service.assignWorkers({
      sessionId: "lead",
      deviceId: "desktop-local",
      workspaceId: "fixture-workspace",
      workers: [target, "fixture-author"],
    });
    const [reviewer, author] = service.status("lead")!.lanes;
    let input: Record<string, string> = { worker: reviewer!.name };
    if (operation !== "worker_settings") {
      status = code === codes.controlOutcomeUnconfirmed ? "outcome-unknown" : "unsupported";
      const opened = await service.call("lead", "worker_review", {
        reviewer: reviewer!.name,
        author: author!.name,
        subject,
        text: "Review this fixture.",
        first: "reviewer",
      });
      expect(opened.isError).toBeFalsy();
      const { exchange } = JSON.parse(opened.text);
      expect(exchange).toMatch(/^x-[a-f0-9]{8}$/);
      await service.catchUp();
      input = operation === "worker_list" ? {} : { exchange };
    }
    const reply = await service.call("lead", operation, input);
    expect(reply.isError).toBeFalsy();
    expect(control).not.toHaveBeenCalled();
    const raw = JSON.parse(reply.text);
    const review = operation === "worker_list" ? raw.reviews[0] : raw;
    if (operation === "worker_settings") expect(raw.settings.reason).toBe(code);
    else expect(review).toMatchObject({ deliveryRefusalReason: code, subject, status: "pending" });

    const name = `mcp__agentkib_workers__${operation}`;
    const record = {
      recordId: "fixture",
      kind: "tool-output" as const,
      toolName: name,
      timestamp: null,
      content: reply.text,
    };
    const searchable = projectSearchRecord(record, name, undefined).text;
    expect(searchable).toBeDefined();
    const projected = JSON.parse(searchable!);
    const visibleReview = operation === "worker_list" ? projected.reviews[0] : projected;
    const shortPhrase =
      code === codes.controlOutcomeUnconfirmed
        ? "Outcome unconfirmed"
        : code === codes.workerSettingsUnavailable
          ? "Settings unavailable"
          : "State unverified";
    if (operation === "worker_settings") expect(projected.settings.reason).toBe(shortPhrase);
    else {
      expect(visibleReview).toEqual({ ...review, deliveryRefusalReason: shortPhrase });
      expect(searchable).toContain(subject);
    }
    expect(searchable).not.toContain(code);
    expect(projectSearchRecord(record, "mcp__notes__read", undefined).text).toContain(code);

    for (const output of workerToolPreviews(reply.text, operation, "agentkib_workers", true)) {
      expect(output.text).not.toContain(code);
      expect(output.text).toContain(
        code === codes.sessionUnavailable ? "Disconnected" : shortPhrase,
      );
    }
    for (const output of workerToolPreviews(reply.text, operation, "notes", true))
      expect(output.text).toContain(code);

    if (operation !== "worker_settings") {
      const longReview = { ...review, subject: subject.repeat(300) };
      const long = JSON.stringify(
        operation === "worker_list" ? { ...raw, reviews: [longReview] } : longReview,
      );
      for (const output of workerToolPreviews(long, operation)) {
        expect(output.truncated).toBe(true);
        expect(output.text).not.toContain(code);
        expect(output.text).toContain(subject);
      }
    }

    const document: SessionDocument = {
      schema_version: 1,
      source: { agent: "claude-code", workspace_id: "fixture-workspace" },
      turns: [
        {
          id: "fixture-turn",
          role: "assistant",
          blocks: [
            { type: "tool-call", call_id: "c", name, input: "{}" },
            { type: "tool-result", call_id: "c", output: reply.text, is_error: false },
          ],
        },
      ],
      losses: [],
      redaction_count: 0,
    };
    for (const format of ["markdown", "json"] as const) {
      const visible = sanitizeHandoffExport(
        renderHandoff(document, "codex", format, "2026-12-15", "Fixture"),
        format,
      );
      expect(visible).not.toContain(code);
      expect(visible).toContain(shortPhrase);
      expect(visible).toContain("Internal dispatch details omitted.");
    }

    const messageData =
      operation === "worker_settings"
        ? { ...raw, options: { ...raw.options, models: [{ id: "synthetic-model", label: code }] } }
        : operation === "worker_list"
          ? { ...raw, reviews: [{ ...review, subject: code }] }
          : { ...raw, subject: code };
    expect(
      projectSearchRecord({ ...record, content: JSON.stringify(messageData) }, name, undefined)
        .text,
    ).toContain(JSON.stringify(code));
    expect(JSON.parse(reply.text)).toEqual(raw);
  } finally {
    await service.close();
    await rm(data, { recursive: true, force: true });
  }
});

it("projects a successful send waiting for the owner and preserves accepted receipt fields", () => {
  const operation = "worker_send";
  const name = `mcp__agentkib_workers__${operation}`;
  const code = codes.codexWaitingForOwner;
  const receipt = {
    accepted: true,
    requestId,
    controlOutcome: "accepted",
    operation: "send",
    status: "waiting-for-owner",
    reason: code,
  };
  const input = JSON.stringify(receipt);
  const record = {
    recordId: "fixture",
    kind: "tool-output" as const,
    toolName: name,
    timestamp: null,
    content: input,
  };
  const sentence = "Waiting for ChatGPT to release the conversation";
  const searchable = projectSearchRecord(record, name, undefined).text;
  expect(searchable).toBeDefined();
  expect(JSON.parse(searchable!)).toEqual({ ...receipt, reason: sentence });
  for (const output of workerToolPreviews(input, operation, "agentkib_workers", true)) {
    expect(output.text).toContain(sentence);
    expect(output.text).not.toContain(code);
  }
  const ordinaryStatus = { ...receipt, status: "ordinary-note" };
  expect(
    projectSearchRecord({ ...record, content: JSON.stringify(ordinaryStatus) }, name, undefined)
      .text,
  ).toContain(code);
});

it.each(["worker_list", "worker_review"])(
  "projects the delivery field in old %s search excerpts",
  (operation) => {
    const source = {
      agent: "claude-code",
      kind: "tool-output",
      toolName: `mcp__agentkib_workers__${operation}`,
      content: `… "subject":"Review changes","deliveryRefusalReason":"${reason}"…`,
    };
    const visible = projectPublicHistoryText(source);
    expect(visible).toMatchObject({ kind: "omitted", changed: true, referenceable: false });
    expect(projectPublicHistoryText({ ...source, content: visible.text })).toMatchObject({
      changed: false,
      referenceable: false,
    });
    expect(visible.text).toContain("Review changes");
    expect(visible.text).not.toContain(reason);
    expect(projectPublicHistoryText({ ...source, toolName: "mcp__notes__read" }).changed).toBe(
      false,
    );
    const authored = `Review, "deliveryRefusalReason":"${reason}"`;
    const excerpt = projectPublicHistoryText({
      ...source,
      content: '… "subject":' + JSON.stringify(authored),
    });
    expect(excerpt.text).toContain(authored);
    expect(
      projectPublicHistoryText({
        ...source,
        content: JSON.stringify({ deliveryRefusalReason: reason }),
      }).changed,
    ).toBe(false);
  },
);

it("does not prefer one conflicting ACP result or publish an intermediate Worker result", () => {
  const tool_name = "Run mcp_agentkib_workers_worker_send";
  const rawOutput = JSON.parse(refusal);
  const conflict = JSON.stringify({
    rawOutput,
    contentText: JSON.stringify({ ...rawOutput, controlOutcome: "unknown" }),
  });
  const original = {
    id: "antigravity-update-2",
    kind: "tool-summary" as const,
    content: conflict,
    attachment_count: 0,
    truncated: false,
    tool_name,
    tool_status: "in_progress",
  };
  const pending = projectWorkerDispatchTool(original, "en-US");
  expect(pending.content).toContain("Internal dispatch details omitted.");
  expect(pending.content).not.toContain(reason);
  const complete = projectWorkerDispatchTool(
    { ...original, id: "antigravity-update-3-result", tool_status: "completed" },
    "en-US",
  );
  expect(complete.content).toContain("Internal dispatch details omitted.");
  expect(complete.content).not.toContain("Outcome unconfirmed");
  expect(complete.content).not.toContain("Not sent");
  expect(complete.content).not.toContain(reason);
  expect(original.content).toBe(conflict);
});

it("protects nested credentials in both public handoff formats without altering source records", () => {
  const secret = "SyntheticNestedHandoffCredential";
  const raw = JSON.stringify({
    nested: JSON.stringify({ token: secret, phrase: "Keep fixture phrase" }),
  });
  const document: SessionDocument = {
    schema_version: 1,
    source: { agent: "claude-code", workspace_id: "fixture-workspace" },
    turns: [
      {
        id: "fixture-turn",
        role: "assistant",
        blocks: [
          { type: "tool-call", call_id: "fixture", name: "mcp__notes__read", input: raw },
          { type: "tool-result", call_id: "fixture", output: raw, is_error: false },
        ],
      },
    ],
    losses: [],
    redaction_count: 0,
  };
  const original = JSON.stringify(document);
  for (const format of ["markdown", "json"] as const) {
    const visible = renderHandoff(document, "codex", format, "2026-12-15", "Fixture");
    expect(visible).not.toContain(secret);
    expect(visible).toContain("[REDACTED]");
    expect(visible).toContain("Keep fixture phrase");
  }
  expect(JSON.stringify(document)).toBe(original);
});
