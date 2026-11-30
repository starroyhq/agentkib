import type { SessionStreamEvent } from "@agentkib/runtime-protocol";
import { expect, it, vi } from "vitest";
import { SessionStreamHub } from "../../../packages/backend/src/session-stream";

type OldRow = { id: string; content: string; ephemeral?: boolean };
type OldFrame =
  | {
      type: "snapshot";
      seq: number;
      payload: {
        live: { status: string; streamText: string };
        items: OldRow[];
        removedItemIds?: string[];
      };
    }
  | {
      type: "text-delta";
      seq: number;
      payload: { itemId: string; text: string; offset: number; ephemeral?: boolean };
    };

// The v2 reader before block identity (4ba298fdd). Only the snapshot and item delta
// paths used here are frozen. Do not use the current reducer or strip new wire fields.
function oldReader() {
  let seq = -1;
  let live: { status: string; streamText: string } | undefined;
  let items: OldRow[] = [];
  const retired = new Set<string>();
  return {
    read(events: SessionStreamEvent[]) {
      for (const event of events) {
        const frame = JSON.parse(JSON.stringify(event)) as OldFrame;
        if (frame.type === "snapshot") {
          if (frame.seq < seq) continue;
          const payload = frame.payload;
          live = payload.live;
          items = [...new Map(payload.items.map((item) => [item.id, item])).values()];
          for (const id of payload.removedItemIds ?? []) retired.add(id);
        } else {
          expect(frame.type).toBe("text-delta");
          expect(frame.seq).toBe(seq + 1);
          const { itemId, text, offset, ephemeral } = frame.payload;
          const index = items.findIndex((item) => item.id === itemId);
          const previous = items[index]?.content ?? "";
          expect(offset).toBeLessThanOrEqual(previous.length);
          const overlap = Math.min(text.length, previous.length - offset);
          expect(previous.slice(offset, offset + overlap)).toBe(text.slice(0, overlap));
          const item = { id: itemId, ephemeral, content: previous + text.slice(overlap) };
          if (index >= 0) items[index] = item;
          else items.push(item);
        }
        seq = frame.seq;
      }
      return {
        aggregate: live?.status === "idle" ? undefined : live?.streamText,
        items: items.filter((item) => !retired.has(item.id)),
      };
    },
  };
}

it("an old v2 reader receives the aggregate, contiguous deltas and preview removal from a new host", async () => {
  vi.useFakeTimers();
  const live = {
    sessionId: "synthetic-session",
    executionMode: "claude-managed",
    status: "running",
    turnId: "synthetic-turn",
    blockIdentityProjection: true,
    streamText: "Synthetic draft",
  };
  const identity = { scope: "a".repeat(22), message: "b".repeat(22), index: 0, kind: "text" };
  const preview = {
    id: "preview",
    kind: "agent-message",
    turn_id: live.turnId,
    content: live.streamText,
    attachment_count: 0,
    truncated: false,
    ephemeral: true,
    block_identity: identity,
  };
  const published: SessionStreamEvent[] = [];
  const hub = new SessionStreamHub(
    "synthetic-boot",
    async () => ({ live, items: [preview], completeItems: false }),
    (event) => published.push(event),
  );
  try {
    const old = oldReader();
    const initial = await hub.subscribe(live.sessionId);
    expect(old.read(initial.events)).toMatchObject({
      aggregate: "Synthetic draft",
      items: [{ id: "preview", content: "Synthetic draft" }],
    });
    const draft = "Synthetic draft continues";
    hub.publish(
      live.sessionId,
      "text-delta",
      {
        itemId: preview.id,
        turnId: live.turnId,
        offset: preview.content.length,
        text: " continues",
        ephemeral: true,
        block_identity: null,
      },
      { ...live, streamText: draft },
    );
    await vi.advanceTimersByTimeAsync(20);
    expect(published).toHaveLength(1);
    expect(published[0]?.payload.block_identity).toBeNull();
    expect(old.read(published.splice(0)).items).toEqual([
      { id: "preview", content: draft, ephemeral: true },
    ]);

    const native = { ...preview, id: "native-answer", content: draft, ephemeral: false };
    hub.publish(live.sessionId, "snapshot", {
      live: { ...live, status: "idle", streamText: "" },
      items: [native],
      completeItems: true,
    });
    expect(published).toHaveLength(1);
    expect(published[0]?.payload.removedItemIds).toEqual(["preview"]);
    expect(old.read(published)).toEqual({ aggregate: undefined, items: [native] });
  } finally {
    hub.close();
    vi.useRealTimers();
  }
});
