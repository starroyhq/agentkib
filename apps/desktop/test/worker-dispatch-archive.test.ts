import { expect, it } from "vitest";
import {
  projectArchiveWorkerReceipts,
  projectClippedArchiveWorkerReceipts,
} from "@agentkib/runtime-protocol";
import {
  TOOL_DETAIL_LIMITS,
  claudeToolDetail,
  claudeToolResult,
  codexItemTool,
  acpToolCall,
} from "../../../packages/backend/src/conversation-tools";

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
  const shown = projectClippedArchiveWorkerReceipts(tail)!;
  expect(shown).toContain("Not sent · Continuation paused");
  expect(shown).toContain(JSON.stringify(note).slice(1, -1));
  expect(shown).not.toContain(result().content);
  expect(projectClippedArchiveWorkerReceipts(shown)).toBeUndefined();
  expect(
    projectClippedArchiveWorkerReceipts(tail.replaceAll('"tool-result"', '"text"')),
  ).toBeUndefined();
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

function workerToolPreviews(input: string, operation: string, server = "agentkib_workers") {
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
  return results.map((detail) => {
    const output = detail?.content?.find((item) => item.type === "text" && item.label === "output");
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
