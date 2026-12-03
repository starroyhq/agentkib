// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  claudeUpdateSummariesRequested,
  withoutClaudeUpdateStreamSummary,
  withoutClaudeUpdateSummaries,
  type SessionStreamEvent,
} from "@agentkib/runtime-protocol";
import { SessionPaging } from "../../../packages/backend/src/session-paging";
import { snapshotHistoryFromPage } from "../../../packages/backend/src/session-snapshot-history";
import fixture from "../../../packages/runtime-protocol/test/fixtures/claude-visible-updates.json";

function readNative(rows: unknown[], entrypoint: "cli" | "sdk-cli") {
  const directory = mkdtempSync(join(tmpdir(), "agentkib-visible-update-"));
  const file = join(directory, "transcript.jsonl");
  try {
    writeFileSync(
      file,
      rows.map((row) => JSON.stringify({ ...(row as object), entrypoint })).join("\n") + "\n",
    );
    return new SessionPaging().read(file, null, 50, "claude-code");
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
}

it.each(["cli", "sdk-cli"] as const)(
  "projects only completed, explicitly visible %s summaries in native block order",
  (entrypoint) => {
    const [hidden, visible] = fixture.terminalJsonl.slice(3, 5);
    const signature = visible!.message.content[0]!.signature;
    const alternatives = [
      { ...hidden, staysIfReplyIsCut: true },
      { ...visible, thinkingDisplay: "summarized" },
      { ...visible, isSidechain: true },
      { ...visible, isMeta: true },
      { ...visible, isVirtual: true },
      { ...visible, isSynthetic: true },
      { ...visible, parentToolUseId: "toolu_parent" },
      { ...visible, isCompactSummary: true },
      { ...visible, message: { ...visible!.message, role: "user" } },
      { ...visible, message: { ...visible!.message, model: "<synthetic>" } },
      ...["", "invalid:", signature + "AA", "Eg0KC0IJbmFycmF0aW9u".repeat(3300)].map((invalid) => ({
        ...visible,
        staysIfReplyIsCut: true,
        message: {
          ...visible!.message,
          content: [{ type: "thinking", thinking: "Unverified text", signature: invalid }],
        },
      })),
      {
        ...visible,
        message: { ...visible!.message, content: [{ type: "thinking", thinking: "", signature }] },
      },
      { type: "api-request-blob", message: visible!.message, thinkingDisplay: "updates" },
    ];
    const native = fixture.terminalJsonl.map((row) =>
      row === visible && entrypoint === "sdk-cli" ? { ...row, staysIfReplyIsCut: true } : row,
    );
    const page = readNative([...alternatives, ...native], entrypoint);
    expect(
      page.events.map(({ kind, content }) => (kind === "tool-summary" ? kind : content)),
    ).toEqual([
      "Read the fixture.",
      "tool-summary",
      fixture.expectedSummary.content,
      "tool-summary",
      "The fixture is readable.",
    ]);
    expect(page.events[2]).toMatchObject(fixture.expectedSummary);
    expect(page.events[2]).not.toHaveProperty("block_identity");
    expect(JSON.stringify(page)).not.toMatch(/Private probe text|Unverified text|signature/);
  },
);

it("retains the negotiated field in terminal snapshots and hides it on old pages and replay", () => {
  const page = readNative(fixture.terminalJsonl, "cli");
  const latestPage = { ...page, next_cursor: "another-page" };
  const summary = page.events.find((event) => event.claude_update_summary)!;
  const history = snapshotHistoryFromPage(page, "", "synthetic");
  const snapshot: SessionStreamEvent = {
    protocolVersion: 2,
    runtimeBootId: "boot",
    subscriptionId: "subscription",
    sessionId: "synthetic",
    epoch: "epoch",
    seq: 1,
    cursor: "cursor-1",
    type: "snapshot",
    payload: { live: {}, items: history.items },
  };
  const update: SessionStreamEvent = {
    ...snapshot,
    seq: 2,
    cursor: "cursor-2",
    type: "item-upsert",
    payload: { ...summary },
  };
  const oldPage = withoutClaudeUpdateSummaries(latestPage);
  const oldSnapshot = withoutClaudeUpdateStreamSummary(snapshot);
  expect(oldPage.next_cursor).toBe("another-page");
  expect(oldPage.events).toHaveLength(4);
  expect(oldSnapshot.payload.items).toEqual(oldPage.events);
  expect(snapshot.payload.items).toContainEqual(expect.objectContaining(fixture.expectedSummary));
  expect(withoutClaudeUpdateStreamSummary(update)).toEqual({
    ...update,
    type: "invalidate",
    payload: { domains: [] },
  });
  expect(claudeUpdateSummariesRequested(new URLSearchParams("claudeUpdates=1"))).toBe(true);
  for (const query of ["", "claudeUpdates=2", "claudeUpdates=1&claudeUpdates=0"])
    expect(claudeUpdateSummariesRequested(new URLSearchParams(query))).toBe(false);
});
