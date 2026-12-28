// @vitest-environment node
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { migrateSharedSchema } from "../../../packages/backend/src/store-migrations";
import {
  SessionScopeRegistry,
  type SessionScopeRecord,
} from "../../../packages/backend/src/session-scope-registry";
import { Sql } from "../../../packages/backend/src/sql";

const databases: DatabaseSync[] = [];

function fixture() {
  const database = new DatabaseSync(":memory:");
  databases.push(database);
  migrateSharedSchema(database);
  const sql = new Sql(database);
  return { database, sql, registry: new SessionScopeRegistry(sql) };
}

const owned = (overrides: Partial<SessionScopeRecord> = {}): SessionScopeRecord => ({
  sessionId: "session-1",
  workspaceId: "workspace-1",
  agent: "codex",
  scope: "owned",
  evidence: "created",
  nativeIdentityHash: "sha256:native-1",
  sourceHostId: null,
  recordedAt: "2026-12-28T00:00:00.000Z",
  revokedAt: null,
  ...overrides,
});

afterEach(() => {
  for (const database of databases.splice(0).reverse()) database.close();
});

describe("SessionScopeRegistry", () => {
  it("persists only positive evidence and starts at generation zero", () => {
    const { sql, registry } = fixture();

    expect(registry.generation()).toBe(0n);
    expect(registry.get("unregistered")).toBeUndefined();
    expect(
      registry.allows({
        sessionId: "unregistered",
        workspaceId: "workspace-1",
        agent: "codex",
        scope: "owned",
        nativeIdentityHash: "sha256:native-1",
        sourceHostId: null,
      }),
    ).toBe(false);
    expect(
      sql.one(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='session_scope_quarantine'",
      ),
    ).toBeUndefined();
  });

  it("requires native identity for created ownership and is idempotent", () => {
    const { registry } = fixture();

    expect(() => registry.register(owned({ nativeIdentityHash: null }))).toThrow(
      "owned-requires-native-identity",
    );
    const first = registry.register(owned());
    const second = registry.register(owned());
    expect(first.registryGeneration).toBe(1n);
    expect(second.registryGeneration).toBe(1n);
    expect(registry.generation()).toBe(1n);
    expect(registry.get("session-1")).toMatchObject({
      scope: "owned",
      evidence: "created",
      nativeIdentityHash: "sha256:native-1",
    });
    expect(
      registry.allows({
        sessionId: "session-1",
        workspaceId: "workspace-1",
        agent: "codex",
        scope: "owned",
        nativeIdentityHash: "sha256:native-1",
        sourceHostId: null,
      }),
    ).toBe(true);
    expect(
      registry.allows({
        sessionId: "session-1",
        workspaceId: "workspace-1",
        agent: "codex",
        scope: "owned",
        nativeIdentityHash: "sha256:other",
        sourceHostId: null,
      }),
    ).toBe(false);
    expect(() => registry.register(owned({ workspaceId: "other-workspace" }))).toThrow(
      "session-scope-conflict",
    );
  });

  it("accepts explicit imports without treating them as created ownership", () => {
    const { registry } = fixture();

    const imported = registry.register(
      owned({
        sessionId: "external-1",
        scope: "imported",
        evidence: "explicit-import",
        nativeIdentityHash: null,
        sourceHostId: "paired-host-1",
      }),
    );
    expect(imported.scope).toBe("imported");
    expect(imported.evidence).toBe("explicit-import");
    expect(registry.list("workspace-1", "owned")).toEqual([]);
    expect(registry.list("workspace-1", "imported")).toHaveLength(1);
  });

  it("rolls back registration when the associated publication fails", () => {
    const { sql, registry } = fixture();
    sql.run("CREATE TABLE published_session(id TEXT PRIMARY KEY)");

    expect(() =>
      registry.registerAndPublish(owned(), () => {
        sql.run("INSERT INTO published_session(id) VALUES (?)", "session-1");
        throw new Error("publication-failed");
      }),
    ).toThrow("publication-failed");
    expect(registry.get("session-1")).toBeUndefined();
    expect(sql.one("SELECT id FROM published_session")).toBeUndefined();
    expect(registry.generation()).toBe(0n);
  });

  it("commits registration and publication as one transaction", () => {
    const { sql, registry } = fixture();
    sql.run("CREATE TABLE published_session(id TEXT PRIMARY KEY)");

    expect(
      registry.registerAndPublish(owned(), () => {
        sql.run("INSERT INTO published_session(id) VALUES (?)", "session-1");
        return "published";
      }),
    ).toBe("published");
    expect(
      registry.allows({
        sessionId: "session-1",
        workspaceId: "workspace-1",
        agent: "codex",
        scope: "owned",
        nativeIdentityHash: "sha256:native-1",
        sourceHostId: null,
      }),
    ).toBe(true);
    expect(sql.one("SELECT id FROM published_session")?.id).toBe("session-1");
    expect(registry.generation()).toBe(1n);
  });

  it("leaves a revocation tombstone and refuses silent re-registration", () => {
    const { registry } = fixture();
    registry.register(owned());

    const revoked = registry.revoke("session-1", "2026-12-28T01:00:00.000Z");
    expect(revoked.revokedAt).toBe("2026-12-28T01:00:00.000Z");
    expect(registry.list("workspace-1")).toEqual([]);
    expect(registry.get("session-1")?.revokedAt).toBe("2026-12-28T01:00:00.000Z");
    expect(registry.revoke("session-1", "2026-12-28T02:00:00.000Z").registryGeneration).toBe(2n);
    expect(() => registry.register(owned())).toThrow("session-scope-revoked");
  });
});
