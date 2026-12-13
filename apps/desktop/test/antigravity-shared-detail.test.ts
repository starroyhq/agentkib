// @vitest-environment node
import { PassThrough } from "node:stream";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  createConversationStore,
  mergeNativeCoverage,
  type SessionStreamEvent,
} from "@agentkib/conversation-state";
import {
  AntigravityAcp,
  type AcpEvent,
} from "../../../packages/backend/src/agents/antigravity/antigravity-acp";
import { AntigravityManagedRunner } from "../../../packages/backend/src/agents/antigravity/antigravity-managed-runner";
import { AntigravityPaging } from "../../../packages/backend/src/agents/antigravity/antigravity-paging";
import type { AntigravitySharedProcess } from "../../../packages/backend/src/agents/antigravity/shared-process";
import { snapshotHistoryFromPage } from "../../../packages/backend/src/session-snapshot-history";
import { SessionStreamHub } from "../../../packages/backend/src/session-stream";
import {
  ActiveTurnHistoryBusy,
  streamHistoryForLive,
} from "../../../packages/backend/src/session-stream-reconciliation";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
  vi.useRealTimers();
});

const id = "brisk-otter";
const session = { id, workspace: "/synthetic", title: null, created_at: null, updated_at: null };
const chunk = (role: "user" | "agent", text: string, messageId?: string) => ({
  sessionUpdate: role + "_message_chunk",
  ...(messageId && { messageId }),
  content: { type: "text", text },
});

async function resident(prior = 0) {
  vi.useFakeTimers();
  const dataDir = mkdtempSync(path.join(tmpdir(), "ak-shared-detail-"));
  cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const project = (page: unknown) => snapshotHistoryFromPage(page, dataDir, id);
  type Attachment = Awaited<ReturnType<AntigravitySharedProcess["connect"]>>;
  let publish: ((event: AcpEvent) => void) | undefined;
  let active: Parameters<Attachment["onTurnItems"]>[0] | undefined;
  let restored: Parameters<Attachment["onRestored"]>[0] | undefined;
  let request = 2n;
  let scope = "binding";
  let hub: SessionStreamHub | undefined;
  const owner = {
    connect: async (target: Parameters<AntigravitySharedProcess["connect"]>[0]) => {
      publish = target.onEvent;
      const inbound = new PassThrough();
      const client = new AntigravityAcp(inbound, new PassThrough());
      cleanup.push(() => client.shutdown());
      const init = await client.initialize();
      inbound.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: Number(init),
          result: {
            protocolVersion: 1,
            agentInfo: { name: "Antigravity ACP Server", version: "1.5.27" },
            agentCapabilities: {
              loadSession: true,
              sessionCapabilities: { resume: {}, close: {} },
            },
          },
        }) + "\n",
      );
      expect(await client.nextEvent()).toMatchObject({ type: "response", id: init });
      return Object.assign(client, {
        nativeId: id,
        configuration: {},
        onTurnItems: (read) => {
          active = read;
        },
        onRestored: (notify) => {
          restored = notify;
        },
        onTransportClosed: () => () => false,
        prompt: async (_input, verify) => {
          verify?.();
          return ++request;
        },
        close: async () => {},
      } satisfies Partial<Attachment>);
    },
  };
  const runner = await AntigravityManagedRunner.connect(
    "/mock/agy",
    session.workspace,
    id,
    {},
    (type, payload, live) => hub?.publish(id, type, payload, live),
    undefined,
    0,
    undefined,
    { shared: { owner: owner as unknown as AntigravitySharedProcess, slotId: "slot" } },
  );
  cleanup.push(() => runner.close());
  runner.bindSharedMessages(scope);
  const history = Array.from({ length: prior }, (_, index) =>
    chunk(index % 2 ? "agent" : "user", "older" + index, "older" + index),
  );
  const replay = vi.fn(async () => ({
    session: { ...session, messageScope: scope },
    updates: history,
  }));
  const paging = new AntigravityPaging({
    executable: () => "mock",
    resolve: async () => ({ ...session, messageScope: scope }),
    replay,
  });
  const page = (cursor: string | null = null) => paging.readEvents(id, cursor, 100);
  const store = createConversationStore(id);
  let last: Extract<SessionStreamEvent, { type: "snapshot" }>["payload"] | undefined;
  const dispatch = (event: SessionStreamEvent) => {
    if (event.type === "snapshot") last = event.payload;
    store.dispatch(event);
  };
  const read = async () => {
    const live = runner.snapshot();
    const snap = await streamHistoryForLive(
      live,
      async () => {
        if (typeof live.turnId === "string")
          throw new ActiveTurnHistoryBusy(live.turnId, false, active);
        await restored?.({}, async () => {});
        return project(await page());
      },
      project,
    );
    return { ...snap, live };
  };
  const subscribe = async () => {
    const stream = new SessionStreamHub("boot", read, (event) =>
      dispatch(event as SessionStreamEvent),
    );
    hub = stream;
    cleanup.push(() => stream.close());
    for (const event of (await stream.subscribe(id)).events) dispatch(event as SessionStreamEvent);
  };
  const visible = async () => {
    const snapshot = store.getSnapshot();
    const native = (await page()).events.map(
      ({ id, kind, content, turn_id, attachment_count, truncated }) => ({
        id,
        kind,
        content: content ?? undefined,
        turn_id,
        attachment_count,
        truncated,
      }),
    );
    const items = mergeNativeCoverage(native, {
      items: snapshot.items,
      authoritativeTurnIds: last?.authoritativeTurnIds ?? [],
      removedTurnIds: last?.removedTurnIds ?? [],
      removedItemIds: last?.removedItemIds,
      preserveItemsOutsideCoverage: last?.preserveItemsOutsideCoverage,
    });
    return items.filter((item) => !item.content?.startsWith("older")).map((item) => item.content);
  };
  return {
    history,
    replay,
    page,
    subscribe,
    read,
    visible,
    replaceSource: () => {
      scope = "replacement";
    },
    send: (text: string) => runner.send(text, Number(runner.snapshot().revision)),
    push: (update: ReturnType<typeof chunk>) =>
      publish!({ type: "session-update", sessionId: id, update }),
    end: () =>
      publish!({
        type: "response",
        method: "session/prompt",
        id: request,
        result: { stopReason: "end_turn" },
      }),
    live: () => store.getSnapshot().items,
  };
}

it("does not republish a completed shared turn after reopening and sending again", async () => {
  const f = await resident();
  await f.send("Q1");
  f.push(chunk("agent", "A1", "m1"));
  f.end();
  f.history.push(chunk("user", "Q1", "m0"), chunk("agent", "A1", "m1"));
  await f.subscribe();
  const idleReads = f.replay.mock.calls.length;
  await f.send("Q2");
  f.push(chunk("agent", "A2", "m3"));
  await vi.advanceTimersByTimeAsync(300);
  const busy = await f.read();
  expect(busy).toMatchObject({ stateOnly: true, completeItems: false });
  expect(busy.items.map((item) => item.content)).toEqual(["Q2", "A2"]);
  expect(f.replay).toHaveBeenCalledTimes(idleReads);
  expect(f.live().map((item) => item.content)).toEqual(["Q1", "A1", "Q2", "A2"]);
  f.end();
  f.history.push(chunk("user", "Q2", "m2"), chunk("agent", "A2", "m3"));
  await vi.advanceTimersByTimeAsync(300);
  expect(await f.visible()).toEqual(["Q1", "A1", "Q2", "A2"]);
});

for (const prior of [98, 99, 100]) {
  it.each(["echo", "reply-only", "neither"])(
    "reconciles only proven messages after " + prior + " prior records (%s)",
    async (proof) => {
      const f = await resident(prior);
      await f.subscribe();
      await f.send("Q");
      const prompt = chunk("user", "Q", proof === "neither" ? undefined : "prompt");
      const answer = chunk("agent", "A", proof === "neither" ? undefined : "answer");
      if (proof === "echo") f.push(prompt);
      f.push(answer);
      expect(
        f
          .live()
          .slice(-2)
          .map((item) => item.content),
      ).toEqual(["Q", "A"]);
      f.history.push(prompt, answer);
      f.end();
      await vi.advanceTimersByTimeAsync(500);
      const unresolved =
        prior === 98 || proof === "echo" ? [] : proof === "reply-only" ? ["Q"] : ["Q", "A"];
      expect(await f.visible()).toEqual(["Q", "A", ...unresolved]);
    },
  );
}

it("keeps a reply absent from a partial read and never matches another reply by text", async () => {
  const f = await resident(100);
  await f.subscribe();
  await f.send("Q");
  const prompt = chunk("user", "Q", "prompt");
  f.push(prompt);
  f.push(chunk("agent", "A", "pending"));
  f.history.push(prompt, chunk("agent", "A", "different"));
  f.end();
  await vi.advanceTimersByTimeAsync(500);
  expect(await f.visible()).toEqual(["Q", "A", "A"]);
});

it("does not reuse a native address or cursor after a verified binding replacement", async () => {
  const f = await resident(101);
  const first = await f.page();
  const head = await f.page(first.next_cursor);
  expect(head.events).toHaveLength(1);
  expect(f.replay).toHaveBeenCalledTimes(1);
  f.replaceSource();
  await expect(f.page(first.next_cursor)).rejects.toThrow("Invalid Antigravity event cursor");
  const fresh = await f.page();
  expect(fresh.events.at(-1)?.id).not.toBe(first.events.at(-1)?.id);
});

it("does not treat repeated native IDs in a new live turn as edits to earlier messages", async () => {
  const f = await resident();
  await f.send("Q1");
  f.push(chunk("agent", "A1", "same"));
  f.end();
  f.history.push(chunk("user", "Q1", "prompt"), chunk("agent", "A1", "same"));
  await f.subscribe();
  await f.send("Q2");
  f.push(chunk("agent", "A2", "same"));
  expect(f.live().map((item) => item.content)).toEqual(["Q1", "A1", "Q2", "A2"]);
});

it("separates unverified messages when a new connection reuses the native request number", async () => {
  const preview = async () => {
    const f = await resident();
    await f.subscribe();
    await f.send("Q");
    f.push(chunk("agent", "A"));
    return f.live().map((item) => item.id);
  };
  const original = await preview();
  expect(original).toHaveLength(2);
  const next = await preview();
  expect(next).not.toContain(original[0]);
  expect(next).not.toContain(original[1]);
});
