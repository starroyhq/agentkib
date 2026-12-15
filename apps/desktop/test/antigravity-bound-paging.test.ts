// @vitest-environment node
import { expect, it, vi } from "vitest";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";

it("keeps an old shared cursor stale after a restarted pager allocates its first snapshot", async () => {
  const replay = (answer: string) => ({
    session: {
      id: "fixture-shared",
      workspace: "/fixture/workspace",
      title: null,
      created_at: null,
      updated_at: null,
    },
    updates: [
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Fixture question" } },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer } },
    ],
  });
  const pager = async (answer: string) => {
    const { AntigravityPaging } =
      await import("../../../packages/backend/src/agents/antigravity/antigravity-paging");
    const response = replay(answer);
    return new AntigravityPaging({
      executable: () => "fixture-slot",
      strictSnapshot: true,
      resolve: async () => response.session,
      replay: async () => response,
    });
  };
  const first = await pager("Before restart");
  const previous = await first.readEvents("fixture-shared", null, 1);
  expect(previous.events).toMatchObject([{ content: "Before restart" }]);
  expect(previous.next_cursor).not.toBeNull();

  vi.resetModules();
  const restarted = await pager("After restart");
  const current = await restarted.readEvents("fixture-shared", null, 1);
  expect(current.events).toMatchObject([{ content: "After restart" }]);
  expect(current.next_cursor).not.toBe(previous.next_cursor);
  await expect(restarted.readEvents("fixture-shared", previous.next_cursor, 1)).rejects.toThrow(
    REMOTE_ERROR_CODES.transcriptCursorStale,
  );
  await expect(
    restarted.readEvents("fixture-shared", current.next_cursor, 1),
  ).resolves.toMatchObject({ events: [{ content: "Fixture question" }] });
});
