import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { projectArchiveWorkerReceipts } from "@agentkib/runtime-protocol";
import {
  buildSessionArchive,
  readSessionArchiveChunk,
  searchSessionArchive,
} from "../../../packages/backend/src/session-archive";
import {
  renderHandoff,
  sanitizeHandoffExport,
} from "../../../packages/backend/src/session-handoff";
import type { SessionDocument } from "../../../packages/backend/src/session-model";

const archiveId = "0c708abb-e4ed-45e7-9578-bd40afe97e59";
const workspaceId = "sample-workspace";
const reason = "control-outcome-unconfirmed";
const requestId = "61e41a96-8c5f-4e09-a21d-35c4c4fd5549";
const unavailable = {
  worker: "Fixture",
  agent: "antigravity",
  status: "unsupported",
  reason,
};
const review = {
  exchange: "x-00000001",
  subject: "Review fixture",
  author: "Author",
  reviewer: "Reviewer",
  round: 1,
  maxRounds: 3,
  waitingFor: "Reviewer",
  createdAt: "2026-12-15T00:00:00.000Z",
  status: "pending",
  deliveryRefusalReason: reason,
};
const results = [
  ["worker_send", { accepted: false, controlOutcome: "not-dispatched", reason }, true],
  ["worker_list", { paused: false, workers: [{ ...unavailable, session: "example" }] }, false],
  ["worker_read", { ...unavailable, waitingForUser: [], replies: [] }, false],
  ["worker_list", { paused: false, workers: [], reviews: [review] }, false],
  ["worker_review", review, false],
  [
    "worker_settings",
    {
      agent: "antigravity",
      settings: { editable: false, reason },
      writable: { modelId: false, reasoningEffort: false, serviceTierId: false },
      options: { models: [], serviceTiers: [] },
    },
    false,
  ],
  [
    "worker_read",
    {
      ...unavailable,
      waitingForUser: [],
      replies: [{ turn: "earlier", text: "Authored reply. ".repeat(1200) }],
    },
    false,
  ],
  [
    "notes",
    { accepted: false, controlOutcome: "not-dispatched", reason, operation: "send", requestId },
    true,
  ],
] as const;

function archiveFixture(data: string, operation: string, result: unknown, isError: boolean) {
  const output = JSON.stringify([{ type: "text", text: JSON.stringify(result) }]);
  const document: SessionDocument = {
    schema_version: 1,
    source: { agent: "claude-code", workspace_id: workspaceId },
    turns: [
      {
        id: "call",
        role: "assistant",
        blocks: [
          {
            type: "tool-call",
            call_id: "example",
            name:
              operation === "notes" ? "mcp__notes__read" : `mcp__agentkib_workers__${operation}`,
            input: "{}",
          },
        ],
      },
      {
        id: "result",
        role: "user",
        blocks: [
          {
            type: "tool-result",
            call_id: "example",
            output,
            is_error: isError,
          },
        ],
      },
    ],
    losses: [],
    redaction_count: 0,
  };
  const bundle = buildSessionArchive(document, workspaceId, archiveId, "fingerprint");
  const workspaceHash = createHash("sha256").update(workspaceId).digest("hex").slice(0, 32);
  const directory = path.join(data, "continuations", workspaceHash, archiveId);
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, "manifest.json"), bundle.manifest_content);
  writeFileSync(path.join(directory, "document.json"), bundle.document_content);
  const chunksPath = path.join(directory, "chunks.jsonl");
  writeFileSync(chunksPath, bundle.chunks_content);
  return { output, bundle, chunksPath };
}

it.each(results)(
  "retains verified %s provenance after lookup returns result blocks alone",
  (operation, result, isError) => {
    const data = mkdtempSync(path.join(realpathSync(os.tmpdir()), "agentkib-archive-provenance-"));
    try {
      const { output, bundle, chunksPath } = archiveFixture(data, operation, result, isError);
      const search = searchSessionArchive(data, workspaceId, archiveId, "tool-result", 20);
      expect(search.hits.length).toBeGreaterThan(0);
      expect(search.hits.every(({ block_type }) => block_type === "tool-result")).toBe(true);
      expect(JSON.parse(search.hits.map(({ content }) => content).join("")).output).toBe(output);
      const chunk = readSessionArchiveChunk(data, workspaceId, archiveId, search.hits[0]!.chunk_id);
      expect(chunk.content).toBe(search.hits[0]!.content);
      expect(readFileSync(chunksPath, "utf8")).toBe(bundle.chunks_content);
      for (const result of [search, chunk]) {
        const visible = projectArchiveWorkerReceipts(result);
        if (operation === "notes") expect(visible).toBeUndefined();
        else {
          expect(visible).not.toBeUndefined();
          expect(visible).not.toContain(reason);
          expect(visible).toMatch(/Continuation paused|Outcome unconfirmed/);
        }
      }
      for (const [name, content] of [
        ["session_search", search],
        ["session_read_chunk", chunk],
      ] as const) {
        const document: SessionDocument = {
          schema_version: 1,
          source: { workspace_id: workspaceId, agent: "claude-code" },
          turns: [
            {
              id: "archive",
              role: "assistant",
              blocks: [
                {
                  type: "tool-call",
                  call_id: "archive",
                  name: `mcp__agentkib__${name}`,
                  input: "{}",
                },
                {
                  type: "tool-result",
                  call_id: "archive",
                  output: JSON.stringify(content),
                  is_error: false,
                },
              ],
            },
          ],
          losses: [],
          redaction_count: 0,
        };
        for (const format of ["markdown", "json"] as const) {
          const preview = renderHandoff(document, "codex", format, "2026-12-15", "Fixture");
          const copied = sanitizeHandoffExport(preview, format);
          if (operation === "notes") {
            expect(copied).toContain(reason);
            expect(copied).not.toContain("Internal dispatch details omitted.");
          } else {
            expect(copied).not.toContain(reason);
            expect(copied).not.toContain("tool_result_display");
            expect(copied).not.toContain("Internal dispatch details omitted.");
            expect(copied).toMatch(/Not sent|Continuation paused|Outcome unconfirmed|State unverified/);
          }
        }
      }
      if (search.hits.length > 1) {
        const visible = JSON.parse(projectArchiveWorkerReceipts(search)!);
        const text = visible.hits.map(({ content }: { content: string }) => content).join("");
        expect(JSON.parse(text).replies[0].text).toBe("Authored reply. ".repeat(1200));
      }
    } finally {
      rmSync(data, { recursive: true, force: true });
    }
  },
);

it.each(["markdown", "json"] as const)(
  "omits an unbound result from the public %s handoff while retaining an ordinary note",
  (format) => {
    const output = JSON.stringify({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason,
      requestId,
    });
    const ordinary = "An ordinary tool result without its call";
    const document: SessionDocument = {
      schema_version: 1,
      source: { agent: "claude-code", workspace_id: workspaceId },
      turns: [
        {
          id: "results",
          role: "user",
          blocks: [
            { type: "tool-result", call_id: "missing-machine", output, is_error: true },
            { type: "tool-result", call_id: "missing-note", output: ordinary, is_error: false },
          ],
        },
      ],
      losses: [{ code: "orphan-tool-result", count: 2 }],
      redaction_count: 0,
    };
    const visible = sanitizeHandoffExport(
      renderHandoff(document, "codex", format, "2026-12-15", "Fixture"),
      format,
    );
    expect(visible).not.toContain(requestId);
    expect(visible).not.toContain(reason);
    expect(visible).toContain("Internal dispatch details omitted.");
    expect(visible).toContain(ordinary);
    expect(visible).toContain("orphan-tool-result");
    expect(document.turns[0]?.blocks[0]).toMatchObject({ output });
  },
);
