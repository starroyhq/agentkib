import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { mergeOrderedPersistedHistory } from "@agentkib/conversation-state";
import { ManagedCodexHistory } from "../../../packages/backend/src/agents/codex/history-reader";
import { openManagedLedger } from "../../../packages/backend/src/managed-ledger";
import type { ConversationEvent } from "../../../packages/backend/src/session-events";
import { SessionStreamHub } from "../../../packages/backend/src/session-stream";

function cacheFixture(root: string, history: ManagedCodexHistory) {
  const scope = { id: "host", workspace_id: "w", native_id: "thread", home: root, cwd: root };
  const row = {
    id: "event-offset",
    kind: "agent-message",
    content: "Same completed message",
    turn_id: "earlier-turn",
    attachment_count: 0,
    codexManagedMessage: { itemId: "earlier-item", turnId: "earlier-turn" },
  } as ConversationEvent;
  const read = () => history.rows(root, scope, [row]);
  const first = read();
  expect(first[0]?.id).toBe("event-offset");
  const ledger = openManagedLedger(root, true)!;
  try {
    ledger
      .prepare("INSERT INTO managed_events(session_id,event_id,event) VALUES (?,?,?)")
      .run(scope.id, "earlier-item", JSON.stringify({ turn_id: row.turn_id, kind: row.kind }));
  } finally {
    ledger.close();
  }
  return { scope, read, first };
}

function addPreview(
  history: ManagedCodexHistory,
  scope: ReturnType<typeof cacheFixture>["scope"],
  i: number,
) {
  history.previewItemId({ ...scope, id: `other-host-${i}` }, { itemId: "other", turnId: "other" });
}

it("keeps the identity the reader just used when the cache fills", () => {
  const root = mkdtempSync(join(tmpdir(), "ak-cache-test-"));
  try {
    const history = new ManagedCodexHistory();
    const { scope, read } = cacheFixture(root, history);
    expect(
      history.liveItem(scope, {
        id: "earlier-item",
        turn_id: "earlier-turn",
        kind: "agent-message",
      }).id,
    ).toBe("event-offset");
    for (let i = 0; i < 4095; i++) addPreview(history, scope, i);
    const completedBefore = read();
    expect(completedBefore[0]?.id).toBe("event-offset");
    addPreview(history, scope, 4095);
    const completedAfter = read();
    const merged = mergeOrderedPersistedHistory(completedBefore, completedAfter, "latest", true);
    expect(merged.map((item) => item.id)).toEqual(["event-offset"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("retires an evicted alias without removing unrelated live items", async () => {
  const root = mkdtempSync(join(tmpdir(), "ak-cache-test-"));
  const notify = vi.fn();
  const pending = { id: "unpersisted", content: "Still live" };
  let snapshotItems: Record<string, unknown>[] = [];
  const hub = new SessionStreamHub(
    "fixture-boot",
    async () => ({ live: { status: "running" }, items: snapshotItems, completeItems: false }),
    notify,
  );
  try {
    const history = new ManagedCodexHistory(
      () => (id, type, payload) => hub.publish(id, type, payload),
    );
    const { scope, read, first } = cacheFixture(root, history);
    snapshotItems = [{ ...first[0] }, pending];
    const subscription = await hub.subscribe(scope.id);
    expect(subscription.events[0]?.payload.items).toEqual(snapshotItems);
    for (let i = 0; i < 4096; i++) addPreview(history, scope, i);

    const retirement = notify.mock.calls.at(-1)?.[0];
    expect(retirement).toMatchObject({
      type: "snapshot",
      payload: { items: [pending], historyCacheEpoch: expect.any(String) },
    });
    const fresh = read();
    expect(fresh.map(({ id }) => id)).toEqual(["earlier-item"]);
    hub.unsubscribe(subscription.subscriptionId);
    snapshotItems = [{ ...fresh[0] }, pending];
    const reconnected = await hub.subscribe(scope.id);
    expect(reconnected.events[0]?.payload.historyCacheEpoch).toBe(
      retirement.payload.historyCacheEpoch,
    );
  } finally {
    hub.close();
    rmSync(root, { recursive: true, force: true });
  }
});
