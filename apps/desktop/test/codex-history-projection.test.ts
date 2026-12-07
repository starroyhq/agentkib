import {
  appendFileSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  projectCodexHistory,
  readCodexProjectionJump,
} from "../../../packages/backend/src/agents/codex/history-projection";
import { SessionPaging } from "../../../packages/backend/src/session-paging";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const sessionId = "indexed-thread",
  nativeId = "native-thread";
const timestamp = "2026-12-07T08:00:00.000Z";
const event = (payload: Record<string, unknown>) => ({ type: "event_msg", timestamp, payload });
const item = (payload: Record<string, unknown>) => ({ type: "response_item", timestamp, payload });
function turn(turnId: string, text: string, extra: object[] = []) {
  return [
    event({ type: "task_started", turn_id: turnId }),
    event({ type: "user_message", turn_id: turnId, message: text }),
    ...extra,
    event({ type: "agent_message", turn_id: turnId, message: "Reply " + text }),
    event({ type: "task_complete", turn_id: turnId }),
  ];
}
function fixture(rows: object[]) {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "codex-history-projection-")));
  roots.push(workspace);
  const transcript = join(workspace, "rollout.jsonl");
  const header = { type: "session_meta", timestamp, payload: { id: nativeId, cwd: workspace } };
  const put = (rows: object[]) =>
    writeFileSync(
      transcript,
      [header, ...rows].map((row) => JSON.stringify(row)).join("\n") + "\n",
    );
  const append = (rows: object[]) =>
    appendFileSync(transcript, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  put(rows);
  return {
    transcript,
    workspace,
    workspaceId: "workspace-id",
    nativeId,
    secret: "fixture-host-secret",
    put,
    append,
  };
}
async function outline(source: ReturnType<typeof fixture>) {
  const result = await projectCodexHistory({
    ...source,
    request: { operation: "history-outline", sessionId },
  });
  if (!("items" in result)) throw new Error("Expected outline");
  return result;
}

describe("Codex native history projection", () => {
  it("counts only confirmed legacy patches and completed fileChange items", async () => {
    const call = (id: string) =>
      item({
        type: "custom_tool_call",
        name: "apply_patch",
        call_id: id,
        input: "*** Begin Patch\n*** Add File: " + id + ".ts\n+one\n+two\n*** End Patch",
        status: "completed",
      });
    const legacy = (id: string, success: boolean) =>
      event({
        type: "patch_apply_end",
        call_id: id,
        success,
      });
    const modern = (id: string, status?: string) =>
      event({
        type: "item_completed",
        turn_id: "turn-one",
        item: {
          id,
          type: "FileChange",
          status,
          changes: { [id + ".ts"]: { type: "update", unified_diff: "@@ -1 +1 @@\n-a\n+b\n" } },
        },
      });
    const source = fixture(
      turn("turn-one", "Edit", [
        call("legacy"),
        legacy("legacy", true),
        call("failure"),
        legacy("failure", false),
        call("unconfirmed"),
        item({ type: "custom_tool_call_output", call_id: "unconfirmed", output: "ok" }),
        modern("native", "completed"),
        modern("unknown"),
      ]),
    );
    const result = await projectCodexHistory({
      ...source,
      request: { operation: "history-summary", sessionId },
    });
    if (!("changes" in result)) throw new Error("Expected changes");
    expect(result.changes.total).toBe(2);
    expect(result.changes.rows.flatMap((row) => row.fileRows)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "legacy.ts", added: 2 }),
        expect.objectContaining({ path: "native.ts", added: 1, removed: 1 }),
      ]),
    );
    expect(result.warnings).toContain("edit-result-unverified");
  });

  it("projects linked search actions without their URL credentials", async () => {
    const source = fixture(
      turn("turn-one", "Search", [
        item({
          type: "web_search_call",
          status: "completed",
          action: { type: "search", queries: ["search one", "search two"] },
        }),
        item({
          type: "web_search_call",
          status: "completed",
          action: {
            type: "open_page",
            url: "https://name:password@example.test/a?token=secret#fragment",
          },
        }),
      ]),
    );
    const result = await projectCodexHistory({
      ...source,
      request: { operation: "history-summary", sessionId },
    });
    if (!("sources" in result)) throw new Error("Expected sources");
    expect(result.sources.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "search", title: "search one, search two" }),
        expect.objectContaining({ kind: "link", url: "https://example.test/a" }),
      ]),
    );
    const link = result.sources.rows.find((row) => row.kind === "link")!;
    const page = await readCodexProjectionJump({
      ...source,
      sessionId,
      cursor: link.anchor.pageCursor,
      limit: 30,
    });
    expect(page.events.at(-1)).toMatchObject({ id: link.anchor.eventId, tool_name: "web_search" });
  });

  it("reuses native history events and preserves signed anchors after an append", async () => {
    const source = fixture(turn("one", "First"));
    const before = await outline(source);
    expect(before.items).toMatchObject([{ userPreview: "First", assistantPreview: "Reply First" }]);
    const anchor = before.items[0]!;
    const pager = new SessionPaging();
    try {
      const native = await pager.readTranscript(
        source.transcript,
        null,
        50,
        "codex",
        { workspace: source.workspace },
        false,
      );
      source.append(turn("two", "Second"));
      const page = await readCodexProjectionJump({
        ...source,
        sessionId,
        cursor: anchor.pageCursor,
        limit: 50,
      });
      expect(page.events.at(-1)).toEqual(
        native.events.find((event) => event.id === anchor.eventId),
      );
      await expect(
        readCodexProjectionJump({
          ...source,
          sessionId,
          cursor: anchor.pageCursor,
          limit: 50,
          workspaceId: "other",
        }),
      ).rejects.toThrow("history-source-stale");
      renameSync(source.transcript, join(source.workspace, "other.jsonl"));
      source.put(turn("one", "First"));
      await expect(
        readCodexProjectionJump({
          ...source,
          sessionId,
          cursor: anchor.pageCursor,
          limit: 50,
        }),
      ).rejects.toThrow("history-source-stale");
    } finally {
      pager.clear();
    }
  });

  it("invalidates an older branch and reports the proven suffix after rollback", async () => {
    const source = fixture(turn("old", "Removed"));
    const before = await outline(source);
    source.append([event({ type: "thread_rolled_back", num_turns: 1 }), ...turn("new", "Kept")]);
    const after = await outline(source);
    expect(after.complete).toBe(false);
    expect(after.items).toMatchObject([{ userPreview: "Kept" }]);
    await expect(
      readCodexProjectionJump({
        ...source,
        sessionId,
        cursor: before.items[0]!.pageCursor,
        limit: 50,
      }),
    ).rejects.toThrow("history-source-stale");
  });

  it("binds the jump to invisible records in the verified prefix", async () => {
    const rows = turn("one", "First");
    const source = fixture([...rows, { type: "reasoning", timestamp, payload: {} }]);
    const { items } = await outline(source);
    source.put(rows);
    await expect(
      readCodexProjectionJump({
        ...source,
        sessionId,
        cursor: items[0]!.pageCursor,
        limit: 50,
      }),
    ).rejects.toThrow("history-source-stale");
  });

  it("reconstructs an old jump outside the current projection budget after append", async () => {
    const source = fixture(turn("one", "First"));
    const { items } = await outline(source);
    const records = Array.from({ length: 200 }, (_, index) =>
      event({
        type: "agent_message",
        turn_id: "late",
        message: `${index} ${"y".repeat(180_000)}`,
      }),
    );
    source.append(records);
    const after = await outline(source);
    expect(after.complete).toBe(false);
    expect(after.items).toEqual([]);
    const page = await readCodexProjectionJump({
      ...source,
      sessionId,
      cursor: items[0]!.pageCursor,
      limit: 10,
    });
    expect(page.events.at(-1)).toMatchObject({ id: items[0]!.eventId, content: "First" });
  });
});
