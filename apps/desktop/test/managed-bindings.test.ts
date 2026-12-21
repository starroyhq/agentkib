import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import {
  openManagedLedger,
  readManagedRecord,
  saveManagedRecord,
} from "../../../packages/backend/src/managed-ledger";
import {
  managedBindingHostId,
  listActiveManagedBindings,
  readManagedBinding,
  readManagedSlotOwners,
  registerManagedBinding,
  retireManagedBinding,
  type ManagedBindingIdentity,
} from "../../../packages/backend/src/sessions/managed-bindings";
import { canonicalize } from "../../../packages/backend/src/paths";
import { BackendStore } from "../../../packages/backend/src/store";

const roots: string[] = [];
function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), "agentkib-managed-bindings-"));
  roots.push(dir);
  const cwd = path.join(dir, "workspace");
  mkdirSync(cwd);
  const binding: ManagedBindingIdentity = {
    sessionId: "session-a",
    provider: "antigravity",
    nativeId: "native-a",
    slotId: "slot-a",
    verifiedCwd: cwd,
    workspaceId: "workspace-a",
    workspaceRoot: cwd,
    hostId: managedBindingHostId("fixture-conversation-salt"),
    storageScope: "session-slot",
    ownershipMode: "agentkib-managed",
  };
  return { dir, binding, file: path.join(dir, "codex-managed", "executions.sqlite") };
}
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("leaves reads and the previous ledger format usable across upgrade and downgrade", () => {
  const { dir, binding, file } = fixture();
  expect(readManagedBinding(dir, binding)).toEqual({ status: "missing" });
  expect(readManagedSlotOwners(dir, "session-slot", "slot-a")).toEqual({ status: "unavailable" });
  expect(existsSync(file)).toBe(false);

  saveManagedRecord(dir, { id: "old-codex", title: "Before" });
  expect(readManagedBinding(dir, binding)).toEqual({ status: "missing" });
  expect(readManagedSlotOwners(dir, "session-slot", "slot-a")).toEqual({ status: "unavailable" });
  const previousLedger = openManagedLedger(dir)!;
  try {
    expect(previousLedger.prepare("PRAGMA table_info(managed_bindings)").all()).toEqual([]);
  } finally {
    previousLedger.close();
  }
  expect(registerManagedBinding(dir, binding, 100).status).toBe("created");
  expect(readManagedSlotOwners(dir, "session-slot", "unused-slot")).toEqual({
    status: "available",
    active: 0,
    retired: 0,
    unverified: 0,
  });
  expect(readManagedRecord(dir, "old-codex")).toEqual({ id: "old-codex", title: "Before" });
  saveManagedRecord(dir, { id: "old-codex", title: "During downgrade" });
  expect(readManagedBinding(dir, binding)).toMatchObject({ status: "active", binding });
  expect(readManagedRecord(dir, "old-codex")?.title).toBe("During downgrade");
  const database = new DatabaseSync(file, { readOnly: true });
  try {
    const columns = database
      .prepare("PRAGMA table_info(managed_bindings)")
      .all()
      .map((row) => row.name);
    expect(columns).toEqual([
      "session_id",
      "provider",
      "native_id",
      "slot_id",
      "verified_cwd",
      "workspace_id",
      "workspace_root",
      "host_id",
      "storage_scope",
      "ownership_mode",
      "created_at",
      "retired_at",
      "origin_request_id",
    ]);
  } finally {
    database.close();
  }
});

it("reads an old binding without migrating it and adds a nullable origin on registration", () => {
  const { dir, binding, file } = fixture();
  expect(registerManagedBinding(dir, binding, 100).status).toBe("created");
  const database = new DatabaseSync(file);
  const hasOrigin = () =>
    database
      .prepare("PRAGMA table_info(managed_bindings)")
      .all()
      .some(({ name }) => name === "origin_request_id");
  try {
    if (hasOrigin()) database.exec("ALTER TABLE managed_bindings DROP COLUMN origin_request_id");
    expect(readManagedBinding(dir, binding)).toMatchObject({
      status: "active",
      binding: { createdAt: 100, originRequestId: null },
    });
    expect(hasOrigin()).toBe(false);

    const adopted = {
      ...binding,
      sessionId: "adopted",
      nativeId: "external-native",
      provider: "deepseek-harness",
      storageScope: "provider-default",
      slotId: null,
      ownershipMode: "adopted-in-place",
      originRequestId: "7feaba0f-ab09-4fe7-a7a9-bee7b2b39b8a",
    } as const;
    expect(registerManagedBinding(dir, adopted, 200)).toMatchObject({
      status: "created",
      binding: adopted,
    });
    expect(hasOrigin()).toBe(true);
    expect(registerManagedBinding(dir, { ...adopted, originRequestId: null }, 300)).toMatchObject({
      status: "existing",
      binding: { ...adopted, createdAt: 200 },
    });
    expect(readManagedBinding(dir, adopted)).toMatchObject({ status: "active", binding: adopted });
    expect(
      database
        .prepare("SELECT origin_request_id FROM managed_bindings WHERE session_id=?")
        .get(binding.sessionId)?.origin_request_id,
    ).toBeNull();
  } finally {
    database.close();
  }
});

it("keeps the Codex ledger usable when initialization of the binding schema fails", () => {
  const { dir, binding } = fixture();
  const previousLedger = openManagedLedger(dir, true)!;
  try {
    previousLedger.exec("CREATE VIEW managed_bindings AS SELECT 1");
  } finally {
    previousLedger.close();
  }
  expect(() => registerManagedBinding(dir, binding)).toThrow();
  saveManagedRecord(dir, { id: "codex", title: "Still readable" });
  expect(readManagedRecord(dir, "codex")?.title).toBe("Still readable");
});

it("repairs binding indexes on registration while the existing ledger opens independently", () => {
  const { dir, binding } = fixture();
  expect(registerManagedBinding(dir, binding).status).toBe("created");
  const previousLedger = openManagedLedger(dir)!;
  try {
    previousLedger.exec("DROP INDEX managed_bindings_slot");
    expect(readManagedBinding(dir, binding).status).toBe("active");
    saveManagedRecord(dir, { id: "codex", title: "Existing ledger write" });
    const getSlotIndex = () =>
      previousLedger
        .prepare("PRAGMA index_list(managed_bindings)")
        .all()
        .find((index) => index.name === "managed_bindings_slot");
    expect(getSlotIndex()).toBeUndefined();
    expect(registerManagedBinding(dir, binding).status).toBe("existing");
    expect(getSlotIndex()?.unique).toBe(0);
  } finally {
    previousLedger.close();
  }
});

it("protects old-epoch slots even when their bindings reject writes in the new epoch", () => {
  const { dir, binding } = fixture();
  const newHost = { ...binding, hostId: managedBindingHostId("replacement-conversation-salt") };
  expect(newHost.hostId).not.toBe(binding.hostId);
  expect(registerManagedBinding(dir, binding, 100).status).toBe("created");

  expect(readManagedBinding(dir, newHost)).toEqual({ status: "scope-mismatch" });
  expect(retireManagedBinding(dir, newHost, 200)).toEqual({ status: "scope-mismatch" });
  expect(registerManagedBinding(dir, newHost, 200)).toEqual({ status: "scope-mismatch" });
  expect(
    registerManagedBinding(dir, { ...newHost, sessionId: "session-b", nativeId: "native-b" }),
  ).toEqual({ status: "conflict" });
  expect(readManagedSlotOwners(dir, "session-slot", "slot-a")).toEqual({
    status: "available",
    active: 1,
    retired: 0,
    unverified: 0,
  });
  expect(readManagedBinding(dir, binding)).toMatchObject({ status: "active", binding });
});

it("keeps registration immutable and one-slot-per-session, with a model-neutral slot lookup", () => {
  const { dir, binding, file } = fixture();
  expect(registerManagedBinding(dir, binding, 100).status).toBe("created");
  expect(registerManagedBinding(dir, binding, 200)).toMatchObject({
    status: "existing",
    binding: { ...binding, createdAt: 100, retiredAt: null },
  });
  expect(registerManagedBinding(dir, { ...binding, workspaceId: "different" }).status).toBe(
    "conflict",
  );
  expect(
    registerManagedBinding(dir, { ...binding, sessionId: "other", nativeId: "other" }).status,
  ).toBe("conflict");
  expect(
    registerManagedBinding(dir, { ...binding, sessionId: "isolated", slotId: "slot-b" }).status,
  ).toBe("created");
  const defaultBinding = {
    ...binding,
    sessionId: "default",
    workspaceRoot: null,
    slotId: null,
    storageScope: "provider-default",
  } as const;
  expect(registerManagedBinding(dir, defaultBinding).status).toBe("created");
  expect(
    registerManagedBinding(dir, { ...defaultBinding, sessionId: "same-default-native" }).status,
  ).toBe("conflict");
  expect(() => registerManagedBinding(dir, { ...binding, slotId: "../slot" })).toThrow();
  expect(() =>
    registerManagedBinding(dir, {
      ...binding,
      ownershipMode: "adopted-in-place",
    } as unknown as ManagedBindingIdentity),
  ).toThrow();

  const db = new DatabaseSync(file);
  try {
    // Simulate a later release choosing several sessions per slot, with a value unknown to K4.
    db.prepare(`
      INSERT INTO managed_bindings (session_id, provider, native_id, slot_id, verified_cwd,
        workspace_id, workspace_root, host_id, storage_scope, ownership_mode, created_at, retired_at)
      SELECT 'later', provider, 'later-native', slot_id, verified_cwd, workspace_id, workspace_root,
             'later-host', storage_scope, 'later-ownership', created_at, 500
      FROM managed_bindings WHERE session_id = ?
    `).run(binding.sessionId);
  } finally {
    db.close();
  }
  expect(readManagedSlotOwners(dir, "session-slot", "slot-a")).toEqual({
    status: "available",
    active: 1,
    retired: 0,
    unverified: 1,
  });
  expect(readManagedBinding(dir, { ...binding, hostId: "later-host", sessionId: "later" })).toEqual(
    { status: "scope-mismatch" },
  );
  expect(
    registerManagedBinding(dir, { ...binding, slotId: "slot-a", sessionId: "another" }).status,
  ).toBe("conflict");
});

it("retirement is final before removing the catalog projection and retains slot ownership", () => {
  const { dir, binding } = fixture();
  const scope = { ...binding, limit: 1 };
  expect(registerManagedBinding(dir, binding, 100).status).toBe("created");
  expect(listActiveManagedBindings(dir, scope)).toMatchObject({
    bindings: [binding],
    nextSessionId: null,
  });
  expect(
    retireManagedBinding(dir, { ...binding, verifiedCwd: path.dirname(binding.verifiedCwd) }, 200)
      .status,
  ).toBe("scope-mismatch");
  expect(retireManagedBinding(dir, binding, 200)).toMatchObject({
    status: "retired",
    binding: { ...binding, retiredAt: 200 },
  });

  // Reopen after retirement before either the directory row or slot contents were removed.
  openManagedLedger(dir)!.close();
  expect(listActiveManagedBindings(dir, scope)).toEqual({ bindings: [], nextSessionId: null });
  expect(readManagedBinding(dir, binding)).toMatchObject({
    status: "retired",
    binding: { retiredAt: 200 },
  });
  expect(retireManagedBinding(dir, binding, 300)).toMatchObject({
    status: "retired",
    binding: { retiredAt: 200 },
  });
  expect(registerManagedBinding(dir, binding).status).toBe("retired");
  expect(readManagedSlotOwners(dir, "session-slot", "slot-a")).toEqual({
    status: "available",
    active: 0,
    retired: 1,
    unverified: 0,
  });
  expect(
    registerManagedBinding(dir, { ...binding, sessionId: "different", nativeId: "different" })
      .status,
  ).toBe("conflict");
});

it("pages only active bindings in the selected workspace and leaves schema 15 alone", () => {
  const { dir, binding } = fixture();
  const sharedDb = path.join(dir, "agentkib.db");
  const shared = new BackendStore(sharedDb);
  try {
    expect(registerManagedBinding(dir, binding).status).toBe("created");
    expect(
      registerManagedBinding(dir, { ...binding, sessionId: "session-b", slotId: "slot-b" }).status,
    ).toBe("created");
    expect(
      registerManagedBinding(dir, {
        ...binding,
        sessionId: "session-c",
        slotId: "slot-c",
        workspaceId: "other",
      }).status,
    ).toBe("created");
    const page = listActiveManagedBindings(dir, { ...binding, limit: 1 });
    expect(page).toMatchObject({ bindings: [binding], nextSessionId: "session-a" });
    expect(
      listActiveManagedBindings(dir, { ...binding, limit: 1, afterSessionId: page.nextSessionId! }),
    ).toMatchObject({
      bindings: [{ sessionId: "session-b" }],
      nextSessionId: null,
    });
    expect(
      listActiveManagedBindings(dir, { ...binding, limit: 1, hostId: "another-host" }).bindings,
    ).toEqual([]);
    expect(shared.sql.one("SELECT value FROM schema_meta WHERE key='schema_version'")?.value).toBe(
      "15",
    );
    expect(
      shared.sql.one("SELECT 1 FROM sqlite_master WHERE name='managed_bindings'"),
    ).toBeUndefined();
  } finally {
    shared.close();
  }
});

it("refuses a binding owned by another live Provider without freeing its slot", () => {
  const { dir, binding } = fixture();
  const other = { ...binding, provider: "codex" as const };
  expect(registerManagedBinding(dir, other).status).toBe("created");
  expect(readManagedBinding(dir, other)).toMatchObject({ status: "active", binding: other });
  expect(readManagedBinding(dir, binding)).toEqual({ status: "scope-mismatch" });
  expect(retireManagedBinding(dir, binding)).toEqual({ status: "scope-mismatch" });
  expect(registerManagedBinding(dir, { ...binding, sessionId: "second-provider" }).status).toBe(
    "conflict",
  );
  expect(readManagedSlotOwners(dir, "session-slot", "slot-a")).toEqual({
    status: "available",
    active: 1,
    retired: 0,
    unverified: 0,
  });
});

it("keeps an early retirement timestamp at or after creation", () => {
  const { dir, binding } = fixture();
  expect(registerManagedBinding(dir, binding, 100).status).toBe("created");
  expect(retireManagedBinding(dir, binding, 90)).toMatchObject({
    status: "retired",
    binding: { createdAt: 100, retiredAt: 100 },
  });
  expect(readManagedBinding(dir, binding)).toMatchObject({ status: "retired" });
});

it("advances the workspace cursor past unknown rows, even when a page is empty", () => {
  const { dir, binding, file } = fixture();
  registerManagedBinding(dir, binding);
  registerManagedBinding(dir, { ...binding, sessionId: "session-b", slotId: "slot-b" });
  const database = new DatabaseSync(file);
  try {
    database
      .prepare("UPDATE managed_bindings SET ownership_mode=? WHERE session_id=?")
      .run("future-ownership", binding.sessionId);
  } finally {
    database.close();
  }
  expect(listActiveManagedBindings(dir, { ...binding, limit: 1 })).toEqual({
    bindings: [],
    nextSessionId: binding.sessionId,
  });
  expect(
    listActiveManagedBindings(dir, { ...binding, limit: 1, afterSessionId: binding.sessionId }),
  ).toMatchObject({
    bindings: [{ sessionId: "session-b" }],
    nextSessionId: null,
  });
});

it("keeps an excluded workspace's binding and slot when fallback re-adds the folder under a new ID", () => {
  const { dir, binding } = fixture();
  const shared = new BackendStore(path.join(dir, "agentkib.db"));
  const root = canonicalize(binding.verifiedCwd);
  try {
    const add = () =>
      shared.workspaces.addWorkspace(
        shared.workspaces.prepareWorkspace("add", root, { agent_homes: [], agentkib_home: null }),
        { summary: null, assets: [], error: null },
      );
    const original = { ...binding, workspaceId: add(), workspaceRoot: root, verifiedCwd: root };
    expect(registerManagedBinding(dir, original).status).toBe("created");
    shared.workspaces.excludeWorkspace(original.workspaceId);
    expect(shared.workspaces.scopeRegistration(original.workspaceId)).toBeUndefined();
    const replacement = add();
    expect(replacement).not.toBe(original.workspaceId);
    expect(
      listActiveManagedBindings(dir, { ...original, workspaceId: replacement, limit: 1 }).bindings,
    ).toEqual([]);
    expect(readManagedBinding(dir, original)).toMatchObject({
      status: "active",
      binding: original,
    });
    expect(readManagedSlotOwners(dir, "session-slot", "slot-a")).toMatchObject({
      status: "available",
      active: 1,
    });
  } finally {
    shared.close();
  }
});
