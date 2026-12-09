import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  conversationAddresses,
  mergeNativeCoverage,
  mergeOrderedPersistedHistory,
  normalizeHistoryPage,
  rememberLiveObservations,
  type NativeCoverage,
} from "@agentkib/conversation-state";
import { ManagedCodexHistory } from "../../../packages/backend/src/agents/codex/history-reader";
import { projectItem } from "../../../packages/backend/src/agents/codex/managed-codex-item";
import { openManagedLedger } from "../../../packages/backend/src/managed-ledger";
import type { ConversationEvent } from "../../../packages/backend/src/session-events";

function cacheFixture(root: string, history: ManagedCodexHistory, kind = "agent-message") {
  const scope = { id: "host", workspace_id: "w", native_id: "thread", home: root, cwd: root };
  const row = {
    id: "event-offset",
    kind,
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
  return { scope, read, first, row };
}

function addPreview(
  history: ManagedCodexHistory,
  scope: ReturnType<typeof cacheFixture>["scope"],
  i: number,
) {
  history.preview({ ...scope, id: `other-host-${i}` }, { itemId: "other", turnId: "other" });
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

it.each(["agent-message", "user-message"])(
  "reconciles an evicted %s alias at its loaded position",
  (kind) => {
    const root = mkdtempSync(join(tmpdir(), "ak-cache-test-"));
    try {
      const history = new ManagedCodexHistory();
      const { scope, read, first, row } = cacheFixture(root, history, kind);
      const older = { ...row, id: "older", content: "Read on an earlier page" };
      const pending = { ...row, id: "pending", content: "Still live" };
      delete older.codexManagedMessage;
      delete pending.codexManagedMessage;
      for (let i = 0; i < 4096; i++) addPreview(history, scope, i);

      const item = history.liveItem(scope, {
        ...row,
        id: "earlier-item",
      }) as unknown as ConversationEvent;
      const merged = mergeNativeCoverage([older, ...first, pending], {
        items: [item],
        authoritativeTurnIds: [],
        removedTurnIds: [],
        preserveItemsOutsideCoverage: true,
      });
      expect(merged.map(({ id }) => id)).toEqual(["older", "earlier-item", "pending"]);
      const fresh = read();
      expect(fresh.map(({ id }) => id)).toEqual(["earlier-item"]);
      expect(
        mergeOrderedPersistedHistory([older, ...first, pending], fresh, "latest", true).map(
          ({ id }) => id,
        ),
      ).toEqual(["older", "earlier-item", "pending"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it("retains rollout image references when a user message changes wire IDs after alias eviction", () => {
  const root = mkdtempSync(join(tmpdir(), "ak-cache-image-test-"));
  try {
    const history = new ManagedCodexHistory();
    const scope = { id: "host", workspace_id: "w", native_id: "thread", home: root, cwd: root };
    const images = [{ id: "opaque-image", mimeType: "image/png" }];
    const row = {
      id: "event-offset",
      kind: "user-message",
      content: "Synthetic image input",
      turn_id: "earlier-turn",
      attachment_count: 1,
      images,
      codexManagedMessage: { itemId: "earlier-item", turnId: "earlier-turn" },
    } as ConversationEvent;
    const first = history.rows(root, scope, [row]);
    expect(first[0]).toMatchObject({ id: "event-offset", images });
    for (let i = 0; i < 4096; i++) addPreview(history, scope, i);

    const native = projectItem(
      {
        id: "earlier-item",
        type: "userMessage",
        content: [
          { type: "text", text: row.content },
          { type: "localImage", path: join(root, "synthetic.png") },
        ],
      },
      row.turn_id!,
    )!;
    const liveItem = history.liveItem(scope, native) as unknown as ConversationEvent;
    expect(liveItem).toMatchObject({ id: "earlier-item", attachment_count: 1 });
    expect(liveItem).not.toHaveProperty("images");
    const coverage: NativeCoverage = {
      items: [],
      authoritativeTurnIds: [],
      removedTurnIds: [],
      preserveItemsOutsideCoverage: true,
    };
    const loaded = normalizeHistoryPage(coverage, { events: first, warnings: [] });
    coverage.items = conversationAddresses(coverage).rows([liveItem]);
    rememberLiveObservations(coverage, [], coverage.items, undefined, false);
    const merged = mergeNativeCoverage(loaded.events, coverage);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ id: "event-offset", images });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
