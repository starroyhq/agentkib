import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BackendStore } from "../../../packages/backend/src/store";
import {
  OpenCodeImportAuthorityRegistry,
  type OpenCodeImportScope,
} from "../../../packages/backend/src/sessions/opencode-import-authority";

describe("OpenCode import authority", () => {
  let root: string;
  let databasePath: string;
  let store: BackendStore;
  let registry: OpenCodeImportAuthorityRegistry;
  let scope: OpenCodeImportScope;

  function register(id: string, archive: string, project: string) {
    store.sql.run(
      "INSERT INTO workspaces(id,canonical_path,name,manifest_workspace_id,status,last_discovered_at) VALUES (?,?,?,?,?,0)",
      id,
      project,
      id,
      archive,
      "healthy",
    );
  }

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "ak-opencode-authority-")));
    databasePath = join(root, "agentkib.db");
    const project = join(root, "project");
    mkdirSync(project);
    store = new BackendStore(databasePath);
    registry = store.openCodeImportAuthority;
    register("workspace-a", "archive-a", project);
    scope = {
      registeredId: "workspace-a",
      archiveWorkspaceId: "archive-a",
      project,
      roots: [project],
      targetKind: "database",
      realmId: "realm-a",
      providerEpoch: "provider-generation-a",
      physicalTargetDigest: "a".repeat(64),
      rules: "opencode-1x-binding/v1",
      actions: ["import", "verify"],
      continuity: "current",
    };
  });

  afterEach(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("keeps the previous shared schema version and issues no authority on read", () => {
    expect(store.sql.rows("SELECT value FROM schema_meta WHERE key='schema_version'")).toEqual([
      { value: "15" },
    ]);
    expect(registry.read(scope)).toBeUndefined();
    expect(
      lstatSync(join(root, "opencode-import-authority.lock"), { throwIfNoEntry: false }),
    ).toBeUndefined();
  });

  it("keeps today's routing semantics across stable rescans and restart", () => {
    const initial = registry.grant(scope);
    store.sql.run(
      "UPDATE workspaces SET name='other', manifest_workspace_id='archive-a' WHERE id='workspace-a'",
    );
    expect(
      registry.read({
        ...scope,
        roots: [scope.project, scope.project],
        actions: ["verify", "import"],
      }),
    ).toEqual(initial);
    store.close();
    store = new BackendStore(databasePath);
    registry = store.openCodeImportAuthority;
    expect(registry.read(scope)).toEqual(initial);
  });

  it("advances on every explicit regrant, revocation, and change of provider scope", () => {
    const original = registry.grant(scope);
    const same = registry.grant(scope);
    expect(same.scopeDigest).toBe(original.scopeDigest);
    expect(same.scopeEpoch).not.toBe(original.scopeEpoch);
    registry.revoke("workspace-a", "database");
    expect(registry.read(scope)).toBeUndefined();
    const newScope = { ...scope, providerEpoch: "provider-generation-b" };
    const latest = registry.grant(newScope);
    expect(latest.scopeEpoch).not.toBe(same.scopeEpoch);
    expect(latest.scopeDigest).not.toBe(same.scopeDigest);
    expect(registry.read(scope)).toBeUndefined();
    expect(registry.read(newScope)).toEqual(latest);
  });

  it("revokes affected owners in the same committed alias transaction, including older writers", () => {
    const initial = registry.grant(scope);
    const other = join(root, "other");
    mkdirSync(other);
    register("workspace-b", "archive-b", other);
    const oldWriter = new DatabaseSync(databasePath);
    try {
      oldWriter.exec(
        "BEGIN IMMEDIATE; UPDATE workspaces SET manifest_workspace_id='archive-a' WHERE id='workspace-b'; ROLLBACK",
      );
      expect(registry.read(scope)).toEqual(initial);
      oldWriter.exec(
        "UPDATE workspaces SET manifest_workspace_id='archive-a' WHERE id='workspace-b'",
      );
      expect(registry.read(scope)).toBeUndefined();
      oldWriter.exec(
        "UPDATE workspaces SET manifest_workspace_id='archive-b' WHERE id='workspace-b'",
      );
      expect(registry.read(scope)).toBeUndefined();
      expect(registry.grant(scope).scopeEpoch).not.toBe(initial.scopeEpoch);
    } finally {
      oldWriter.close();
    }
  });

  it("does not restore an old epoch when the same workspace bytes reappear after removal", () => {
    const initial = registry.grant(scope);
    store.sql.run("DELETE FROM workspaces WHERE id='workspace-a'");
    register("workspace-a", "archive-a", scope.project);
    expect(registry.read(scope)).toBeUndefined();
    expect(registry.grant(scope).scopeEpoch).not.toBe(initial.scopeEpoch);
  });

  it("revokes an old authorization on exclusion and keeps it revoked after restoration", () => {
    const previous = registry.grant(scope);
    store.workspaces.excludeWorkspace(scope.archiveWorkspaceId);
    expect(registry.read(scope)).toBeUndefined();
    expect(() => registry.grant(scope)).toThrow("preview-required");
    store.workspaces.restoreExcludedWorkspace(scope.project);
    expect(registry.read(scope)).toBeUndefined();
    expect(registry.grant(scope).scopeEpoch).not.toBe(previous.scopeEpoch);
  });

  it("uses the writer transaction across the final current check and the synchronous effect", () => {
    const permit = registry.grant(scope);
    const writer = new DatabaseSync(databasePath);
    writer.exec("PRAGMA busy_timeout=0");
    const effect = vi.fn(() => {
      expect(() =>
        writer.exec("UPDATE workspaces SET manifest_workspace_id='moved' WHERE id='workspace-a'"),
      ).toThrow(/locked|busy/);
      return { effects: 1 };
    });
    try {
      expect(registry.withCurrentAuthorization(permit, "import", () => scope, effect)).toEqual({
        effects: 1,
      });
      writer.exec("UPDATE workspaces SET manifest_workspace_id='moved' WHERE id='workspace-a'");
      expect(() =>
        registry.withCurrentAuthorization(permit, "import", () => scope, effect),
      ).toThrow("preview-required");
      expect(effect).toHaveBeenCalledTimes(1);
    } finally {
      writer.close();
    }
  });

  it("denies a stale scope and does not replace or add business bytes to its lock", () => {
    const original = registry.grant(scope);
    const lock = join(root, "opencode-import-authority.lock");
    const observed = lstatSync(lock);
    const moved = { ...scope, physicalTargetDigest: "b".repeat(64) };
    const effect = vi.fn(() => ({ effects: 1 }));
    expect(() =>
      registry.withCurrentAuthorization(original, "import", () => moved, effect),
    ).toThrow("preview-required");
    const newer = registry.grant(moved);
    expect(() =>
      registry.withCurrentAuthorization(original, "import", () => moved, effect),
    ).toThrow("preview-required");
    expect(registry.withCurrentAuthorization(newer, "import", () => moved, effect)).toEqual({
      effects: 1,
    });
    expect(effect).toHaveBeenCalledTimes(1);
    expect(lstatSync(lock)).toMatchObject({ ino: observed.ino, size: 0 });
  });

  it("orders a real second process before and after the final effect point", () => {
    const permit = registry.grant(scope);
    const fixture = `
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.argv[1]);
      try {
        db.exec("PRAGMA busy_timeout=0");
        db.exec("UPDATE workspaces SET manifest_workspace_id='moved' WHERE id='workspace-a'");
        process.stdout.write("committed");
      } catch (error) {
        if (error.errcode !== 5) throw error;
        process.stdout.write("busy");
      } finally {
        db.close();
      }
    `;
    function attemptMutation() {
      const child = spawnSync(process.execPath, ["-e", fixture, databasePath], {
        cwd: root,
        encoding: "utf8",
        timeout: 5000,
      });
      expect(child.error).toBeUndefined();
      expect(child.status).toBe(0);
      return child.stdout;
    }
    const effect = vi.fn(() => ({ order: attemptMutation() }));
    expect(registry.withCurrentAuthorization(permit, "import", () => scope, effect)).toEqual({
      order: "busy",
    });
    expect(attemptMutation()).toBe("committed");
    expect(() => registry.withCurrentAuthorization(permit, "import", () => scope, effect)).toThrow(
      "preview-required",
    );
    expect(effect).toHaveBeenCalledTimes(1);
  });

  it("requires the actual action and current independent continuity", () => {
    const verifyOnly = { ...scope, actions: ["verify"] as const };
    const permit = registry.grant(verifyOnly);
    const effect = vi.fn(() => ({ sent: true }));
    expect(() =>
      registry.withCurrentAuthorization(permit, "import", () => verifyOnly, effect),
    ).toThrow("preview-required");
    expect(() =>
      registry.withCurrentAuthorization(
        permit,
        "verify",
        () => ({ ...verifyOnly, continuity: "unknown" }),
        effect,
      ),
    ).toThrow("preview-required");
    expect(effect).not.toHaveBeenCalled();
    expect(registry.withCurrentAuthorization(permit, "verify", () => verifyOnly, effect)).toEqual({
      sent: true,
    });
  });

  it.each([false, true])(
    "independently reads authorization after an unknown commit result (committed=%s)",
    (committed) => {
      const previous = registry.grant(scope);
      const connection = new DatabaseSync(databasePath);
      const uncertain = new OpenCodeImportAuthorityRegistry(connection, root);
      const exec = connection.exec.bind(connection);
      const interrupted = vi.spyOn(connection, "exec").mockImplementation((sql) => {
        if (sql !== "COMMIT") return exec(sql);
        if (committed) exec(sql);
        throw new Error("test: commit acknowledgement lost");
      });
      try {
        expect(() => uncertain.grant(scope)).toThrow("commit acknowledgement lost");
        const current = registry.read(scope);
        expect(current).toBeDefined();
        expect(current?.scopeEpoch === previous.scopeEpoch).toBe(!committed);
        const effect = vi.fn(() => ({ effects: 1 }));
        if (committed) {
          expect(() =>
            registry.withCurrentAuthorization(previous, "import", () => scope, effect),
          ).toThrow("preview-required");
          expect(effect).not.toHaveBeenCalled();
        } else {
          expect(
            registry.withCurrentAuthorization(previous, "import", () => scope, effect),
          ).toEqual({ effects: 1 });
          expect(effect).toHaveBeenCalledTimes(1);
        }
      } finally {
        interrupted.mockRestore();
        connection.close();
      }
    },
  );

  it("does not silently recover a missing trigger over existing active rows", () => {
    const permit = registry.grant(scope);
    store.sql.run("DROP TRIGGER opencode_import_authority_workspaces_update_v1");
    store.close();
    store = new BackendStore(databasePath);
    registry = store.openCodeImportAuthority;
    const effect = vi.fn(() => ({ effects: 1 }));
    expect(registry.read(scope)).toBeUndefined();
    expect(() => registry.withCurrentAuthorization(permit, "import", () => scope, effect)).toThrow(
      "preview-required",
    );
    expect(effect).not.toHaveBeenCalled();
  });
});
