// @vitest-environment node
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { AntigravityLocalStore } from "../../../packages/backend/src/agents/antigravity/antigravity-local-store";
import { openManagedLedger } from "../../../packages/backend/src/managed-ledger";
import {
  listActiveManagedBindings,
  managedBindingHostId,
  readManagedBinding,
  readManagedSlotOwners,
  registerManagedBinding,
  retireManagedBinding,
  type ManagedBindingIdentity,
} from "../../../packages/backend/src/sessions/managed-bindings";
import { antigravityBindingReconciliationFixture } from "./fixtures/antigravity-binding-reconciliation";

it("reopens the committed default binding and native file after interruption before projection", () => {
  const f = antigravityBindingReconciliationFixture();
  expect(registerManagedBinding(f.dataDir, f.binding, 100).status).toBe("created");

  f.withStore((store) => {
    expect(store.sessions.get(f.binding.sessionId)).toBeNull();
    expect(store.workspaces.scopeRegistration(f.binding.workspaceId)).toBe(f.workspace);
    const scope = { ...f.binding, hostId: managedBindingHostId(store.sessions.identitySalt()) };
    expect(listActiveManagedBindings(f.dataDir, { ...scope, limit: 1 })).toMatchObject({
      bindings: [{ ...f.binding, createdAt: 100, retiredAt: null }],
      nextSessionId: null,
    });
  });
  expect(
    new AntigravityLocalStore({ HOME: f.home }).trajectoryVersion(f.binding.nativeId)
      .cliDatabaseIdentity,
  ).toEqual(expect.any(String));
});

it.each([false, true])(
  "reopens a tombstone and preserves the original native file after interruption during deletion (projection removed: %s)",
  (projectionRemoved) => {
    const f = antigravityBindingReconciliationFixture();
    expect(registerManagedBinding(f.dataDir, f.binding).status).toBe("created");
    f.project();
    expect(retireManagedBinding(f.dataDir, f.binding).status).toBe("retired");
    if (projectionRemoved) f.withStore((store) => store.sessions.forget([f.binding.sessionId]));

    f.withStore((store) => {
      if (projectionRemoved) expect(store.sessions.get(f.binding.sessionId)).toBeNull();
      else
        expect(store.sessions.get(f.binding.sessionId)).toMatchObject({
          workspace_id: f.binding.workspaceId,
        });
      expect(readManagedBinding(f.dataDir, f.binding).status).toBe("retired");
      expect(listActiveManagedBindings(f.dataDir, { ...f.binding, limit: 1 }).bindings).toEqual([]);
      expect(existsSync(f.nativeFile)).toBe(true);
    });
  },
);

it.each([false, true])(
  "reopens an old directory row with no binding (Codex ledger exists: %s)",
  (ledgerExists) => {
    const f = antigravityBindingReconciliationFixture();
    f.project();
    if (ledgerExists) openManagedLedger(f.dataDir, true)!.close();

    f.withStore((store) => {
      expect(store.sessions.get(f.binding.sessionId)).toMatchObject({
        workspace_id: f.binding.workspaceId,
      });
      expect(store.sessions.nativeRefHint(f.binding.sessionId)).toBeUndefined();
      expect(readManagedBinding(f.dataDir, f.binding)).toEqual({ status: "missing" });
      expect(readManagedSlotOwners(f.dataDir, "session-slot", "unclaimed")).toEqual({
        status: "unavailable",
      });
    });
  },
);

it("distinguishes an unowned slot from an older host epoch's occupied slot", () => {
  const f = antigravityBindingReconciliationFixture();
  const createSlot = (slotId: string) =>
    mkdirSync(path.join(f.dataDir, "antigravity", "slots", slotId), { recursive: true });
  createSlot("existing");
  createSlot("unclaimed");
  const isolated: ManagedBindingIdentity = {
    ...f.binding,
    slotId: "existing",
    storageScope: "session-slot",
    ownershipMode: "agentkib-managed",
  };
  expect(registerManagedBinding(f.dataDir, isolated).status).toBe("created");

  f.withStore((store) =>
    store.sql.run("UPDATE schema_meta SET value=? WHERE key='conversation_salt'", "new-epoch"),
  );
  f.withStore((store) => {
    const hostId = managedBindingHostId(store.sessions.identitySalt());
    expect(readManagedBinding(f.dataDir, { ...isolated, hostId })).toEqual({
      status: "scope-mismatch",
    });
    expect(readManagedSlotOwners(f.dataDir, "session-slot", "existing")).toEqual({
      status: "available",
      active: 1,
      retired: 0,
      unverified: 0,
    });
    expect(readManagedSlotOwners(f.dataDir, "session-slot", "unclaimed")).toEqual({
      status: "available",
      active: 0,
      retired: 0,
      unverified: 0,
    });
  });
});

it("reopens a still-active default binding with its old workspace ID after exclusion and re-add", () => {
  const f = antigravityBindingReconciliationFixture();
  expect(registerManagedBinding(f.dataDir, f.binding).status).toBe("created");
  f.project();
  f.withStore((store) => store.workspaces.excludeWorkspace(f.binding.workspaceId));
  const newWorkspace = f.withStore(f.addWorkspace);

  f.withStore((store) => {
    expect(newWorkspace).not.toBe(f.binding.workspaceId);
    expect(store.workspaces.scopeRegistration(newWorkspace)).toBe(f.workspace);
    expect(store.workspaces.scopeRegistration(f.binding.workspaceId)).toBeUndefined();
    expect(store.sessions.get(f.binding.sessionId)).toBeNull();
    expect(readManagedBinding(f.dataDir, f.binding)).toMatchObject({
      status: "active",
      binding: { workspaceId: f.binding.workspaceId },
    });
    expect(
      listActiveManagedBindings(f.dataDir, { ...f.binding, workspaceId: newWorkspace, limit: 1 })
        .bindings,
    ).toEqual([]);
    expect(existsSync(f.nativeFile)).toBe(true);
  });
});
