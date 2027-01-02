// @vitest-environment node
import type { HistoryLocatedRecord, HistorySearchResult } from "@agentkib/runtime-protocol";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { CONTENT_SEARCH_BUDGET } from "../../../packages/backend/src/history-search-store";
import { HistorySearchWorker } from "../../../packages/backend/src/history-search-worker";
import { antigravityBindingReconciliationFixture } from "./fixtures/antigravity-binding-reconciliation";
import {
  antigravityHistorySearchInput,
  saveAntigravityCliHistory,
} from "./fixtures/antigravity-history-search";

it("keeps last verified Antigravity search hits stale during a gap and rechecks every location", async () => {
  const f = antigravityBindingReconciliationFixture();
  const { sessionId, workspaceId, nativeId } = f.binding;
  const environment = {
    HOME: f.home,
    USERPROFILE: f.home,
    PATH: f.home,
    AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "1",
  };
  const file = saveAntigravityCliHistory(f.home, f.workspace, nativeId, [
    [14, "worker input"],
    [15, "worker reply"],
  ]);
  f.project();
  const source = f.withStore((store) =>
    antigravityHistorySearchInput(store, environment, f.dataDir, sessionId),
  );
  const session = {
    sessionId,
    workspaceId,
    agent: source.summary.agent,
    title: source.summary.title,
    updatedAt: source.summary.updated_at,
    archived: false,
    ownerKey: "synthetic-owner",
  };
  const worker = new HistorySearchWorker(
    path.join(f.dataDir, "search.sqlite"),
    true,
    CONTENT_SEARCH_BUDGET,
    { workerFilename: path.resolve("dist-electron/backend-history-search.cjs") },
  );
  const index = () => worker.request("index", { session, source });
  const query = () =>
    worker.request<HistorySearchResult>("query", {
      query: { query: "worker reply" },
      owners: [session],
    });
  const locate = (hits: HistorySearchResult) =>
    worker.request<HistoryLocatedRecord>("locate", {
      owners: [session],
      source,
      location: hits.hits[0]!.location,
    });
  const references = ({ location, content, contentHash }: HistoryLocatedRecord) =>
    worker.request("references", {
      owners: [session],
      sources: { [sessionId]: source },
      references: [{ ...location, contentHash, start: 0, end: content.length }],
    });
  const update = (sql: string) => {
    const db = new DatabaseSync(file);
    try {
      db.exec(sql);
    } finally {
      db.close();
    }
  };
  try {
    await expect(index()).resolves.toMatchObject({ status: "ready", rebuilt: true });
    const original = await query();
    const initial = await locate(original);
    expect(initial.content).toBe("worker reply");
    await expect(references(initial)).resolves.toMatchObject({
      references: [{ content: "worker reply" }],
    });

    // Add only an unknown step. Neither the visible turns nor the directory summary changes.
    update("INSERT INTO steps SELECT 2,999,step_payload FROM steps WHERE idx=1");
    await expect(locate(original)).rejects.toThrow("history-source-stale");
    await expect(references(initial)).rejects.toThrow("history-source-stale");
    await expect(index()).resolves.toMatchObject({ status: "partial", rebuilt: true });
    const partial = await query();
    expect(partial.hits).toHaveLength(1);
    const verified = await locate(partial);
    expect(verified.content).toBe("worker reply");

    update("UPDATE steps SET step_type=999");
    await expect(index()).rejects.toThrow("history-source-unavailable");
    const stale = await query();
    expect(stale.hits).toMatchObject([{ stale: true, location: partial.hits[0]!.location }]);
    expect(stale.status.coverage).toMatchObject({ ready: 0, stale: 1 });
    await expect(locate(stale)).rejects.toThrow("history-source-unavailable");
    await expect(references(verified)).rejects.toThrow("history-source-unavailable");

    update("DELETE FROM steps WHERE idx=2; UPDATE steps SET step_type=14+idx");
    await expect(index()).resolves.toMatchObject({ status: "ready", rebuilt: true });
    const restored = await query();
    expect(restored.status.coverage).toMatchObject({ ready: 1, stale: 0 });
    await expect(locate(restored)).resolves.toMatchObject({ content: "worker reply" });
  } finally {
    await worker.close();
  }
});
