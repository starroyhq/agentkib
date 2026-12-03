// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
  checkQueueMigration,
  cutQueueMigration,
  readQueueMigration,
  supportsQueueMigration,
} from "../../../packages/dsh-bridge-plugin/queue-migration.js";

const owned = (requestId: string, text = requestId) => ({
  id: `inbox-${requestId}`,
  source: { kind: "user", rpcId: requestId },
  content: [{ type: "text", text }] as unknown[],
});

type Item = ReturnType<typeof owned>;
type NativeEvent = { seq: number; type: string; data: Record<string, unknown> };

function fixture(nextTurn: Item[] = [owned("ours")]) {
  const header = { id: "session", cwd: "/test" };
  const events: NativeEvent[] = [];
  let durable: NativeEvent[] = [];
  let generation = "connected";
  const agent = {
    id: header.id,
    status: "running",
    inbox: { nextTurn, nextStep: [] as Item[] },
    session: {
      header,
      get seq() {
        return events.length;
      },
      eventAt: (sequence: number) => events[sequence],
    },
  };
  const updateQueue = vi.fn(({ itemId }: { itemId: string }) => {
    const position = nextTurn.findIndex((item) => item.id === itemId);
    if (position < 0) throw new Error("missing queued item");
    nextTurn.splice(position, 1);
    events.push({ seq: events.length, type: "agent/inbox/spliced", data: { outcome: "canceled" } });
    return Promise.resolve({ accepted: true });
  });
  const markDurable = () => {
    durable = structuredClone(events);
  };
  const flush = vi.fn(async () => markDurable());
  const services = {
    agents: new Map([[header.id, agent]]),
    sessionController: { updateQueue },
    sessionPersistence: {
      flush,
      open: async () => ({
        header,
        read: async (sequence: number, limit: number) => ({
          events: durable.slice(sequence, sequence + limit),
        }),
        close: async () => {},
      }),
    },
  };
  const service = (name: keyof typeof services) => services[name];
  const list = (requestIds = ["ours"]) =>
    readQueueMigration(service, { sessionId: header.id, requestIds });
  const cut = (item = list()![0], connection = generation) =>
    cutQueueMigration(
      service,
      { sessionId: header.id, item, generation: connection },
      () => generation,
    );
  const check = (requestId: string, cursor = 0) =>
    checkQueueMigration(service, { sessionId: header.id, requestId, cursor });
  return {
    service,
    agent,
    list,
    cut,
    check,
    events,
    updateQueue,
    flush,
    markDurable,
    reconnect: () => {
      generation = "reconnected";
    },
  };
}

describe("DSH native queue migration", () => {
  it("reads only unique requested next-turn inputs and preserves native order and attachment references", () => {
    const ours = owned("ours");
    const attachment = {
      attachmentId: "sha256:" + "a".repeat(64),
      mediaType: "image/png",
      size: 12,
    };
    ours.content.push({ type: "image", attachment });
    const later = owned("later");
    const f = fixture([owned("native"), ours, owned("duplicate"), later, owned("duplicate")]);
    f.agent.inbox.nextStep.push(owned("steer"));
    expect(supportsQueueMigration(f.service, "0.2.3-alpha.3")).toBe(true);
    expect(supportsQueueMigration(f.service, "0.2.3-alpha.4")).toBe(false);
    expect(f.list(["later", "ours", "duplicate", "steer"])).toMatchObject([
      { requestId: "ours", position: 1, content: ours.content },
      { requestId: "later", position: 3, content: later.content },
    ]);
    expect(f.updateQueue).not.toHaveBeenCalled();
  });

  it("keeps the original if the entry changes or the connection is replaced after the copy", async () => {
    const f = fixture();
    const copy = f.list()![0];
    f.agent.inbox.nextTurn[0]!.content = [{ type: "text", text: "edited after copy" }];
    expect(await f.cut(copy)).toEqual({ status: "changed" });
    const updated = f.list()![0];
    expect(updated.signature).not.toBe(copy.signature);
    f.reconnect();
    expect(await f.cut(updated, "connected")).toEqual({ status: "unavailable" });
    expect(f.updateQueue).not.toHaveBeenCalled();
  });

  it("cuts while running but waits for the exact durable cancellation before confirming", async () => {
    const f = fixture([owned("native"), owned("ours"), owned("later")]);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    f.flush.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      f.markDurable();
    });
    const cut = f.cut();
    let confirmed = false;
    void cut.then(() => {
      confirmed = true;
    });
    await entered.promise;
    expect(confirmed).toBe(false);
    expect(f.agent.inbox.nextTurn.map(({ id }) => id)).toEqual(["inbox-native", "inbox-later"]);
    release.resolve();
    expect(await cut).toEqual({ status: "removed", cursor: 1 });
  });

  it("reports unknown for a cancellation that was visible in memory but did not survive a flush", async () => {
    const f = fixture();
    f.flush.mockResolvedValueOnce(undefined);
    expect(await f.cut()).toEqual({ status: "unknown" });
    expect(f.updateQueue).toHaveBeenCalledOnce();
  });

  it("recovers a cancellation even if the native controller reports a listener error", async () => {
    const f = fixture();
    const original = f.updateQueue.getMockImplementation()!;
    f.updateQueue.mockImplementationOnce((request) => {
      void original(request);
      throw new Error("native event listener failed after cancellation");
    });
    expect(await f.cut()).toEqual({ status: "removed", cursor: 1 });
  });

  it("keeps the claim window unknown and recognizes the original request when it becomes a user line", async () => {
    const f = fixture();
    const copy = f.list()![0];
    const claimed = f.agent.inbox.nextTurn.shift()!;
    expect(await f.cut(copy)).toEqual({ status: "missing" });
    expect(f.check(copy.requestId, copy.cursor)).toBe("unknown");
    f.events.push({ seq: 0, type: "user/message", data: claimed });
    expect(f.check(copy.requestId, copy.cursor)).toBe("consumed");
    expect(f.updateQueue).not.toHaveBeenCalled();
  });
});
