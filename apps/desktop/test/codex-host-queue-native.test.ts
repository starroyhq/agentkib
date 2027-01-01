// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { CodexAppServerError } from "../../../packages/backend/src/agents/codex/codex-app-server";
import {
  dispatchCodexHostQueue,
  reconcileCodexHostQueue,
} from "../../../packages/backend/src/agents/codex/codex-host-queue-native";

const threadId = "thread";
const requestId = "host-request";
const queuedSubmissionId = "native-item";
const input = [{ type: "text", text: "Waiting in the host queue." }];
const ownRow = { id: queuedSubmissionId, clientUserMessageId: requestId };
const otherRow = { id: "external", clientUserMessageId: "external-request" };
const args = { threadId, queuedSubmissionId };

function nativeError(message: string, code = -32600) {
  return new CodexAppServerError({ message, code });
}

function history(clientId = requestId) {
  return {
    thread: {
      id: threadId,
      turns: [
        {
          id: "external-turn",
          itemsView: "full",
          items: [{ type: "userMessage", clientId: "external-request" }],
        },
        { id: "host-turn", itemsView: "full", items: [{ type: "userMessage", clientId }] },
      ],
    },
  };
}

function session(steps: Array<[string, unknown]>) {
  const frames: Array<[string, unknown]> = [];
  const pending = [...steps];
  const request = vi.fn(async (name: string, params: unknown, onDispatch?: () => void) => {
    onDispatch?.();
    frames.push([name, params]);
    const step = pending.shift();
    expect(name).toBe(step?.[0]);
    if (step?.[1] instanceof Error) throw step[1];
    return step?.[1];
  });
  const beforeAdd = vi.fn();
  const beforeStart = vi.fn();
  const recheckBeforeStart = vi.fn(async () => {});
  return {
    request,
    frames,
    beforeAdd,
    beforeStart,
    recheckBeforeStart,
    dispatch: () =>
      dispatchCodexHostQueue({ request }, threadId, requestId, input, {
        beforeAdd,
        beforeStart,
        recheckBeforeStart,
      }),
    recover: () => reconcileCodexHostQueue({ request }, threadId, requestId),
    recoverRetired: () => reconcileCodexHostQueue({ request }, threadId, requestId, () => true),
  };
}

describe("managed Codex host queue native handoff", () => {
  it("returns the original guard error before the first write", async () => {
    const f = session([]);
    const revoked = new Error("authorization-changed");
    f.beforeAdd.mockImplementation(() => {
      throw revoked;
    });
    await expect(f.dispatch()).rejects.toBe(revoked);
    expect(f.frames).toEqual([]);
    expect(f.beforeStart).not.toHaveBeenCalled();
  });

  it("starts precisely its own item when native automatic dispatch is paused", async () => {
    const turn = { id: "host-turn", status: "inProgress" };
    const f = session([
      ["thread/queue/add", { queuedSubmission: ownRow }],
      ["thread/queue/start", { turn }],
    ]);
    await expect(f.dispatch()).resolves.toEqual({ outcome: "accepted", turnId: turn.id, turn });
    expect(f.frames).toEqual([
      ["thread/queue/add", { threadId, input, clientUserMessageId: requestId }],
      ["thread/queue/start", args],
    ]);
    expect(f.beforeAdd).toHaveBeenCalledOnce();
    expect(f.beforeStart).toHaveBeenCalledOnce();
  });

  it("withdraws the host item when the native pending turn has already occupied the slot", async () => {
    const f = session([
      ["thread/queue/add", { queuedSubmission: ownRow }],
      ["thread/queue/start", nativeError("thread already has an active or pending turn")],
      ["thread/queue/delete", { deleted: true }],
    ]);
    await expect(f.dispatch()).resolves.toEqual({
      outcome: "not-dispatched",
      reason: "worker-busy",
    });
    expect(f.frames.map(([name]) => name)).toEqual([
      "thread/queue/add",
      "thread/queue/start",
      "thread/queue/delete",
    ]);
    expect(f.frames.at(-1)?.[1]).toEqual(args);
  });

  it("withdraws an already added item if authorization changes before the start write", async () => {
    const f = session([
      ["thread/queue/add", { queuedSubmission: ownRow }],
      ["thread/queue/delete", { deleted: true }],
    ]);
    f.beforeStart.mockImplementation(() => {
      throw new Error("authorization-changed");
    });
    await expect(f.dispatch()).resolves.toEqual({
      outcome: "not-dispatched",
      reason: "authorization-changed",
    });
    expect(f.frames.map(([name]) => name)).toEqual(["thread/queue/add", "thread/queue/delete"]);
  });

  it("withdraws only its own item when fresh model evidence fails after add", async () => {
    const f = session([
      ["thread/queue/add", { queuedSubmission: ownRow }],
      ["thread/queue/delete", { deleted: true }],
    ]);
    f.recheckBeforeStart.mockRejectedValueOnce(new Error("model-unverified"));
    await expect(f.dispatch()).resolves.toEqual({
      outcome: "not-dispatched",
      reason: "model-unverified",
    });
    expect(f.beforeStart).not.toHaveBeenCalled();
    expect(f.frames).toEqual([
      ["thread/queue/add", { threadId, input, clientUserMessageId: requestId }],
      ["thread/queue/delete", args],
    ]);
  });

  it("withdraws when Codex rejects invalid start parameters without opening a turn", async () => {
    const f = session([
      ["thread/queue/add", { queuedSubmission: ownRow }],
      ["thread/queue/start", nativeError("invalid start parameters", -32602)],
      ["thread/queue/delete", { deleted: true }],
    ]);
    await expect(f.dispatch()).resolves.toEqual({ outcome: "not-dispatched" });
    expect(f.frames.at(-1)).toEqual(["thread/queue/delete", args]);
  });

  it.each([
    {
      label: "add already woke the item",
      error: nativeError(`queued submission not found: ${queuedSubmissionId}`),
      withdrew: false,
    },
    {
      label: "the other turn finished before withdrawal",
      error: nativeError("thread already has an active or pending turn"),
      withdrew: true,
    },
  ])(
    "recognizes the resulting turn by exact client ID when $label",
    async ({ error, withdrew }) => {
      const result = history();
      const f = session([
        ["thread/queue/add", { queuedSubmission: ownRow }],
        ["thread/queue/start", error],
        ...(withdrew ? [["thread/queue/delete", { deleted: false }] as [string, unknown]] : []),
        ["thread/read", result],
      ]);
      await expect(f.dispatch()).resolves.toEqual({
        outcome: "accepted",
        turnId: "host-turn",
        turn: result.thread.turns[1],
      });
      expect(f.frames.at(-1)).toEqual(["thread/read", { threadId, includeTurns: true }]);
      expect(f.frames.filter(([method]) => method === "thread/queue/add")).toHaveLength(1);
    },
  );

  it("does not infer a start from not found, other IDs, or thread metadata", async () => {
    const result = history("different-request");
    result.thread.turns.push({
      id: requestId,
      itemsView: "full",
      items: [{ type: "agentMessage", clientId: requestId }],
    });
    const f = session([
      ["thread/queue/add", { queuedSubmission: ownRow }],
      ["thread/queue/start", nativeError(`queued submission not found: ${queuedSubmissionId}`)],
      ["thread/read", result],
    ]);
    await expect(f.dispatch()).resolves.toEqual({ outcome: "unknown" });
    expect(f.frames.map(([name]) => name)).not.toContain("thread/queue/delete");
  });

  it("keeps an ambiguous start fenced when cleanup has no recorded turn proof", async () => {
    const f = session([
      ["thread/queue/add", { queuedSubmission: ownRow }],
      ["thread/queue/start", nativeError("queued submission operation failed", -32603)],
      ["thread/queue/delete", { deleted: true }],
      ["thread/read", history("different-request")],
    ]);
    await expect(f.dispatch()).resolves.toEqual({ outcome: "unknown" });
  });

  it("proves accepted when the response is lost after core starts the turn", async () => {
    const result = history();
    const f = session([
      ["thread/queue/add", { queuedSubmission: ownRow }],
      ["thread/queue/start", new Error("connection reset")],
      ["thread/queue/delete", { deleted: false }],
      ["thread/read", result],
    ]);
    await expect(f.dispatch()).resolves.toMatchObject({ outcome: "accepted", turnId: "host-turn" });
  });

  it("recovers when the add response was lost, without starting or deleting another item", async () => {
    const f = session([
      ["thread/queue/add", new Error("lost response")],
      ["thread/queue/list", { data: [otherRow, ownRow], nextCursor: null }],
      ["thread/queue/delete", { deleted: true }],
      ["thread/read", history("different-request")],
    ]);
    await expect(f.dispatch()).resolves.toEqual({ outcome: "not-dispatched" });
    expect(f.frames.map(([name]) => name)).not.toContain("thread/queue/start");
    expect(f.frames.at(-2)).toEqual(["thread/queue/delete", args]);
  });

  it("never uses an unverified native item ID returned by add", async () => {
    const f = session([
      ["thread/queue/add", { queuedSubmission: otherRow }],
      ["thread/queue/list", { data: [otherRow], nextCursor: null }],
      ["thread/read", { thread: { ...history().thread, id: "different-thread" } }],
    ]);
    await expect(f.dispatch()).resolves.toEqual({ outcome: "unknown" });
    expect(f.frames.map(([name]) => name)).toEqual([
      "thread/queue/add",
      "thread/queue/list",
      "thread/read",
    ]);
  });
});

describe("managed Codex host queue native recovery", () => {
  it("finds the exactly matching row before withdrawing it, including on later pages", async () => {
    const f = session([
      ["thread/queue/list", { data: [otherRow], nextCursor: "1" }],
      ["thread/queue/list", { data: [ownRow], nextCursor: null }],
      ["thread/queue/delete", { deleted: true }],
      ["thread/read", history("different-request")],
    ]);
    await expect(f.recover()).resolves.toEqual({ outcome: "not-dispatched" });
    expect(f.frames).toEqual([
      ["thread/queue/list", { threadId, cursor: null, limit: 100 }],
      ["thread/queue/list", { threadId, cursor: "1", limit: 100 }],
      ["thread/queue/delete", args],
      ["thread/read", { threadId, includeTurns: true }],
    ]);
  });

  it("settles an already delivered row without adding it again", async () => {
    const f = session([
      ["thread/queue/list", { data: [], nextCursor: null }],
      ["thread/read", history()],
    ]);
    await expect(f.recover()).resolves.toMatchObject({ outcome: "accepted", turnId: "host-turn" });
    expect(f.frames.map(([method]) => method)).not.toContain("thread/queue/add");
  });

  it("recognizes the prior start when deleting a surviving row succeeds", async () => {
    const f = session([
      ["thread/queue/list", { data: [ownRow], nextCursor: null }],
      ["thread/queue/delete", { deleted: true }],
      ["thread/read", history()],
    ]);
    await expect(f.recover()).resolves.toMatchObject({ outcome: "accepted", turnId: "host-turn" });
    expect(f.frames.map(([method]) => method)).toEqual([
      "thread/queue/list",
      "thread/queue/delete",
      "thread/read",
    ]);
  });

  it.each([
    { label: "unreadable", result: () => new Error("native history unavailable") },
    {
      label: "partial",
      result: () => ({
        thread: {
          id: threadId,
          turns: [{ id: "shown-turn", itemsView: "summary", items: [] }],
        },
      }),
    },
    {
      label: "missing client IDs",
      result: () => ({
        thread: {
          id: threadId,
          turns: [{ id: "shown-turn", itemsView: "full", items: [{ type: "userMessage" }] }],
        },
      }),
    },
  ])("keeps a withdrawn row fenced when positive history is $label", async ({ result }) => {
    const f = session([
      ["thread/queue/list", { data: [ownRow], nextCursor: null }],
      ["thread/queue/delete", { deleted: true }],
      ["thread/read", result()],
    ]);
    await expect(f.recover()).resolves.toEqual({ outcome: "unknown" });
  });

  it.each([
    [{ data: [], nextCursor: null }, history("different-request")],
    [
      { data: [ownRow, { ...ownRow, id: "duplicate-item" }], nextCursor: null },
      history("different-request"),
    ],
    [
      { data: [ownRow, { ...otherRow, id: ownRow.id }], nextCursor: null },
      history("different-request"),
    ],
    [{ data: [{ id: queuedSubmissionId }], nextCursor: null }, history("different-request")],
    [new Error("not connected"), new Error("not connected")],
  ])(
    "holds the fence when neither the queue nor thread proves the outcome %#",
    async (rows, turns) => {
      const f = session([
        ["thread/queue/list", rows],
        ["thread/read", turns],
      ]);
      await expect(f.recover()).resolves.toEqual({ outcome: "unknown" });
      expect(f.frames.map(([method]) => method)).not.toContain("thread/queue/delete");
    },
  );

  it("settles a retired writer's missing add as unconfirmed without making a native write", async () => {
    const f = session([
      ["thread/queue/list", { data: [otherRow], nextCursor: null }],
      ["thread/read", history("different-request")],
    ]);
    await expect(f.recoverRetired()).resolves.toEqual({ outcome: "retired-unconfirmed" });
    expect(f.frames.map(([method]) => method)).toEqual(["thread/queue/list", "thread/read"]);
  });

  it.each([
    [new Error("list unavailable"), history("different-request")],
    [{ data: [{ id: "missing-client-id" }], nextCursor: null }, history("different-request")],
    [
      { data: [], nextCursor: null },
      { thread: { id: threadId, turns: [{ id: "summary", itemsView: "summary", items: [] }] } },
    ],
  ])(
    "keeps a retired writer's fence when the absence evidence is incomplete %#",
    async (rows, turns) => {
      const f = session([
        ["thread/queue/list", rows],
        ["thread/read", turns],
      ]);
      await expect(f.recoverRetired()).resolves.toEqual({ outcome: "unknown" });
    },
  );

  it("keeps the fence when the delete response is lost and no turn is proven", async () => {
    const f = session([
      ["thread/queue/list", { data: [ownRow], nextCursor: null }],
      ["thread/queue/delete", new Error("lost response")],
      ["thread/read", history("different-request")],
    ]);
    await expect(f.recover()).resolves.toEqual({ outcome: "unknown" });
  });
});
