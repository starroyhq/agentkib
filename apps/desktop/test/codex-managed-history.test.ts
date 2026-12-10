import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import {
  conversationAddresses,
  mergeNativeCoverage,
  mergeOrderedPersistedHistory,
  normalizeHistoryPage,
  rememberLiveObservations,
  type NativeCoverage,
} from "@agentkib/conversation-state";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { readCodexRolloutProof } from "../../../packages/backend/src/agents/codex/codex-rollout-proof";
import { ManagedCodexHistory } from "../../../packages/backend/src/agents/codex/history-reader";
import { projectItem } from "../../../packages/backend/src/agents/codex/managed-codex-item";
import { openManagedLedger } from "../../../packages/backend/src/managed-ledger";
import type { ConversationEvent } from "../../../packages/backend/src/session-events";
import * as sessionLogReader from "../../../packages/backend/src/session-log-reader";
import { SessionImages } from "../../../packages/backend/src/session-images";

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

function rolloutProofFixture() {
  const root = mkdtempSync(join(tmpdir(), "ak-rollout-proof-test-"));
  const file = join(root, "rollout.jsonl");
  const scope = { id: "host", workspace_id: "w", native_id: "thread", home: root, cwd: root };
  const history = new ManagedCodexHistory();
  let next = 1;
  const append = () => appendFileSync(file, JSON.stringify({ index: next++ }) + "\n");
  const read = () => readCodexRolloutProof(file);
  const observe = (proof: Awaited<ReturnType<typeof read>>) =>
    history.observeRollout(scope, proof, []);
  const cleanup = () => rmSync(root, { recursive: true, force: true });
  return { append, read, observe, cleanup };
}

it("reports a temporary history read failure when rollout proof changes before observation", async () => {
  const f = rolloutProofFixture();
  const verify = sessionLogReader.isSessionLogVersion;
  const verifications = vi.spyOn(sessionLogReader, "isSessionLogVersion");
  try {
    f.append();
    const scope = await f.observe(await f.read());
    f.append();
    const earlier = await f.read();
    verifications
      .mockClear()
      .mockImplementationOnce(verify)
      .mockImplementationOnce((...args) => {
        f.append();
        return verify(...args);
      });
    await expect(f.observe(earlier)).rejects.toThrow(REMOTE_ERROR_CODES.historyReadFailed);
    expect(verifications).toHaveBeenCalledTimes(2);
    await expect(f.observe(await f.read())).resolves.toBe(scope);
  } finally {
    verifications.mockRestore();
    f.cleanup();
  }
});

it("reports a temporary history read failure when a concurrent observer installs newer proof", async () => {
  const f = rolloutProofFixture();
  const release = Promise.withResolvers<void>();
  const checked = Promise.withResolvers<void>();
  const verify = sessionLogReader.isSessionLogVersion;
  const verifications = vi.spyOn(sessionLogReader, "isSessionLogVersion");
  try {
    f.append();
    const scope = await f.observe(await f.read());
    f.append();
    const earlier = await f.read();
    verifications.mockImplementationOnce(verify).mockImplementationOnce(async (...args) => {
      const valid = await verify(...args);
      checked.resolve();
      await release.promise;
      return valid;
    });

    const pending = f.observe(earlier).catch((error: unknown) => error);
    // The previous prefix and version have both checked out. Publish a newer
    // proof while returning the older verification to its calling observer.
    await Promise.race([checked.promise, pending]);
    try {
      f.append();
      await expect(f.observe(await f.read())).resolves.toBe(scope);
    } finally {
      release.resolve();
    }
    expect(await pending).toMatchObject({ message: REMOTE_ERROR_CODES.historyReadFailed });
    await expect(f.observe(await f.read())).resolves.toBe(scope);
  } finally {
    release.resolve();
    verifications.mockRestore();
    f.cleanup();
  }
});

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

it("keeps the verified page available during an identity ledger lock", () => {
  const root = mkdtempSync(join(tmpdir(), "ak-ledger-lock-test-"));
  let lock: DatabaseSync | undefined;
  try {
    const { scope, row } = cacheFixture(root, new ManagedCodexHistory());
    lock = new DatabaseSync(join(root, "codex-managed", "executions.sqlite"));
    lock.exec("PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=WAL; BEGIN EXCLUSIVE");
    const start = performance.now();
    expect(new ManagedCodexHistory().rows(root, scope, [row])).toMatchObject([
      { id: "event-offset", content: row.content, block_identity: expect.any(Object) },
    ]);
    expect(performance.now() - start).toBeLessThan(1_000);
  } finally {
    lock?.close();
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

it("does not restore cached rollout images after a newer history observation", () => {
  const root = mkdtempSync(join(tmpdir(), "ak-cache-image-test-"));
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  try {
    const history = new ManagedCodexHistory();
    const scope = { id: "host", workspace_id: "w", native_id: "thread", home: root, cwd: root };
    const references = new SessionImages();
    const transcript = join(root, "history.jsonl");
    const base64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXioAAAAASUVORK5CYII=";
    const frame = {
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: "Synthetic image input" },
          { type: "input_image", image_url: `data:image/png;base64,${base64}` },
        ],
      },
    };
    const bytes = Buffer.from(JSON.stringify(frame));
    writeFileSync(transcript, bytes);
    const register = () => references.register("scope", 0, bytes, frame, "codex", root);
    const images = register();
    expect(references.read("scope", transcript, images[0]!.id)).toMatchObject({ base64 });
    const row = {
      id: "event-offset",
      kind: "user-message",
      content: "Synthetic image input",
      turn_id: "earlier-turn",
      attachment_count: 1,
      images,
      codexManagedMessage: { itemId: "earlier-item", turnId: "earlier-turn" },
    } as ConversationEvent;
    history.rows(root, scope, [row]);
    clock.mockReturnValue(15 * 60 * 1000);
    const refreshed = register();
    expect(refreshed[0]!.id).not.toBe(images[0]!.id);
    expect(references.read("scope", transcript, refreshed[0]!.id)).toMatchObject({ base64 });
    expect(() => references.read("scope", transcript, images[0]!.id)).toThrow(
      "session-image-unavailable",
    );
    const persisted = history.rows(root, scope, [{ ...row, images: refreshed }]);
    expect(persisted[0]?.images).toEqual(refreshed);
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
    expect(native).not.toHaveProperty("images");
    const coverage: NativeCoverage = {
      items: [],
      authoritativeTurnIds: [],
      removedTurnIds: [],
      preserveItemsOutsideCoverage: true,
    };
    const loaded = normalizeHistoryPage(coverage, { events: persisted, warnings: [] });
    const liveItem = history.liveItem(scope, native) as unknown as ConversationEvent;
    expect(liveItem.images).toEqual(refreshed);
    coverage.items = conversationAddresses(coverage).rows([liveItem]);
    rememberLiveObservations(coverage, [], coverage.items, undefined, false);
    const merged = mergeNativeCoverage(loaded.events, coverage);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.images).toEqual(refreshed);

    history.rows(root, scope, [{ ...row, images: [], attachment_count: 0 }]);
    const { images: _images, ...sparse } = row;
    history.rows(root, scope, [sparse]);
    expect(history.liveItem(scope, native).images).toEqual([]);
  } finally {
    clock.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});
