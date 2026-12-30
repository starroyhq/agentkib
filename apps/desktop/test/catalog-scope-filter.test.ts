// @vitest-environment node
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { SessionCatalogRead } from "../../../packages/backend/src/session-catalog-stream";
import { SessionIndex } from "../../../packages/backend/src/session-index";
import {
  sessionScopeNativeIdentityHash,
  type SessionScopeRecord,
} from "../../../packages/backend/src/sessions/session-scope-registry";
import { migrateSharedSchema } from "../../../packages/backend/src/store-migrations";
import { SessionStore, type NativeSession } from "../../../packages/backend/src/session-store";
import { Sql } from "../../../packages/backend/src/sql";

const databases: DatabaseSync[] = [];

function fixture() {
  const database = new DatabaseSync(":memory:");
  databases.push(database);
  migrateSharedSchema(database);
  const sql = new Sql(database);
  sql.run(
    "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES (?,?,?,?,?)",
    "workspace-1",
    "/fixture/project",
    "Project",
    "healthy",
    "2026-12-28T00:00:00.000Z",
  );
  return { sql, store: new SessionStore(sql, () => "/fixture/project") };
}

const native = (native_ref: string): NativeSession => ({
  native_ref,
  agent: "codex",
  title: native_ref,
  created_at: "2026-12-28T00:00:00.000Z",
  updated_at: "2026-12-28T00:00:00.000Z",
  message_count: 1,
  git_branch: null,
  archived: false,
  sidechain: false,
  availability: "readable",
  origin: "interactive",
});

afterEach(() => {
  for (const database of databases.splice(0).reverse()) database.close();
});

describe("catalog scope rollout", () => {
  it("keeps the default directory unchanged while the hidden flag is off", async () => {
    const { store } = fixture();
    const first = native("external");
    const second = native("owned");
    store.sync("workspace-1", "codex", [first, second]);
    store.scopeRegistry.register({
      sessionId: store.id("codex", second.native_ref),
      workspaceId: "workspace-1",
      agent: "codex",
      scope: "owned",
      evidence: "created",
      nativeIdentityHash: sessionScopeNativeIdentityHash("codex", second.native_ref),
      sourceHostId: null,
      recordedAt: "2026-12-28T00:00:00.000Z",
      revokedAt: null,
    });
    const index = new SessionIndex(store, { list: async () => [] }, () => true);
    expect(index.catalogGeneration()).toBe(0n);
    expect((await index.read("workspace-1")).map(({ id }) => id)).toEqual(
      expect.arrayContaining([
        store.id("codex", second.native_ref),
        store.id("codex", first.native_ref),
      ]),
    );
  });

  it("uses only positive owned evidence when the hidden flag is on", async () => {
    const { store } = fixture();
    const first = native("external");
    const second = native("owned");
    store.sync("workspace-1", "codex", [first, second]);
    store.scopeRegistry.register({
      sessionId: store.id("codex", second.native_ref),
      workspaceId: "workspace-1",
      agent: "codex",
      scope: "owned",
      evidence: "created",
      nativeIdentityHash: sessionScopeNativeIdentityHash("codex", second.native_ref),
      sourceHostId: null,
      recordedAt: "2026-12-28T00:00:00.000Z",
      revokedAt: null,
    });
    const index = new SessionIndex(
      store,
      { list: async () => [] },
      () => true,
      undefined,
      undefined,
      undefined,
      undefined,
      () => true,
    );
    expect((await index.read("workspace-1")).map(({ id }) => id)).toEqual([
      store.id("codex", second.native_ref),
    ]);
    expect(
      store.scopeRows(
        [
          {
            id: store.id("codex", first.native_ref),
            workspace_id: "workspace-1",
            agent: "codex",
          },
          {
            id: store.id("codex", second.native_ref),
            workspace_id: "workspace-1",
            agent: "codex",
          },
        ],
        { AGENTKIB_CATALOG_SCOPE: "owned" },
      ),
    ).toEqual([
      {
        id: store.id("codex", second.native_ref),
        workspace_id: "workspace-1",
        agent: "codex",
      },
    ]);
  });

  it("rejects an owned registration with a mismatched workspace or Agent", async () => {
    const { store } = fixture();
    const session = native("wrong-owner");
    store.sync("workspace-1", "codex", [session]);
    store.scopeRegistry.register({
      sessionId: store.id("codex", session.native_ref),
      workspaceId: "other-workspace",
      agent: "devin",
      scope: "owned",
      evidence: "created",
      nativeIdentityHash: sessionScopeNativeIdentityHash("devin", "wrong-owner"),
      sourceHostId: null,
      recordedAt: "2026-12-28T00:00:00.000Z",
      revokedAt: null,
    });
    const index = new SessionIndex(
      store,
      { list: async () => [] },
      () => true,
      undefined,
      undefined,
      undefined,
      undefined,
      () => true,
    );
    expect(await index.read("workspace-1")).toEqual([]);
    expect(
      store.scopeRows(
        [
          {
            id: store.id("codex", session.native_ref),
            workspace_id: "workspace-1",
            agent: "codex",
          },
        ],
        { AGENTKIB_CATALOG_SCOPE: "owned" },
      ),
    ).toEqual([]);
  });

  it("rejects each independently mismatched scope identity through production reads", async () => {
    const cases = [
      "sessionId",
      "workspaceId",
      "agent",
      "scope",
      "nativeIdentityHash",
      "revokedAt",
    ] as const;
    for (const mismatch of cases) {
      const { store } = fixture();
      const session = native(`matrix-${mismatch}`);
      store.sync("workspace-1", "codex", [session]);
      const sessionId = store.id("codex", session.native_ref);
      const record: SessionScopeRecord = {
        sessionId,
        workspaceId: "workspace-1",
        agent: "codex",
        scope: "owned",
        evidence: "created",
        nativeIdentityHash: sessionScopeNativeIdentityHash("codex", session.native_ref),
        sourceHostId: null,
        recordedAt: "2026-12-28T00:00:00.000Z",
        revokedAt: null,
      };
      if (mismatch === "sessionId") record.sessionId = store.id("codex", "other");
      if (mismatch === "workspaceId") record.workspaceId = "other-workspace";
      if (mismatch === "agent") record.agent = "devin";
      if (mismatch === "scope") {
        record.scope = "imported";
        record.evidence = "explicit-import";
      }
      if (mismatch === "nativeIdentityHash")
        record.nativeIdentityHash = sessionScopeNativeIdentityHash("codex", "other");
      if (mismatch === "revokedAt") record.revokedAt = "2026-12-28T01:00:00.000Z";
      store.scopeRegistry.register(record);
      const index = new SessionIndex(
        store,
        { list: async () => [] },
        () => true,
        undefined,
        undefined,
        undefined,
        undefined,
        () => true,
      );
      expect(await index.read("workspace-1"), mismatch).toEqual([]);
      expect(
        store.scopeRows([{ id: sessionId, workspace_id: "workspace-1", agent: "codex" }], {
          AGENTKIB_CATALOG_SCOPE: "owned",
        }),
      ).toEqual([]);
      index.close();
    }
  });

  it("does not reuse a completed projection across scope or registry generations", async () => {
    let scope = "all";
    let generation = 1n;
    let reads = 0;
    const catalog = new SessionCatalogRead(undefined, () =>
      JSON.stringify([scope, generation.toString()]),
    );
    const read = () => {
      reads += 1;
      return Promise.resolve({ sessions: [{ id: String(reads) }] });
    };
    await catalog.read(read, { display: true });
    await catalog.read(read, { display: true });
    expect(reads).toBe(1);
    generation = 2n;
    await catalog.read(read, { display: true });
    expect(reads).toBe(2);
    scope = "owned";
    await catalog.read(read, { display: true });
    expect(reads).toBe(3);
  });
});
