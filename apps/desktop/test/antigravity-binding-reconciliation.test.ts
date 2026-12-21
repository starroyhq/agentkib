// @vitest-environment node
import { existsSync, mkdirSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { RUNTIME_METHODS } from "@agentkib/runtime-protocol";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { antigravityLocalRef } from "../../../packages/backend/src/agents/antigravity/antigravity-local-history";
import { AntigravitySessions } from "../../../packages/backend/src/agents/antigravity/antigravity-sessions";
import { AntigravityWriter } from "../../../packages/backend/src/agents/antigravity/antigravity-writer";
import { AntigravitySessionProvider } from "../../../packages/backend/src/agents/antigravity/session-provider";
import { ClaudeBridge } from "../../../packages/backend/src/agents/claude/claude-bridge";
import { SessionReaders } from "../../../packages/backend/src/session-readers";
import { ActiveTurnHistoryBusy } from "../../../packages/backend/src/session-stream-reconciliation";
import { HistorySearch } from "../../../packages/backend/src/history-search";
import { TypeScriptBackend } from "../../../packages/backend/src/index";
import { McpHub } from "../../../packages/backend/src/mcp-hub";
import { BACKEND_INITIALIZE } from "../../../packages/backend/src/migration";
import { RemoteAgent } from "../../../packages/backend/src/remote-agent";

import { AntigravityLocalStore } from "../../../packages/backend/src/agents/antigravity/antigravity-local-store";
import { AntigravityBindingCatalog } from "../../../packages/backend/src/agents/antigravity/binding-catalog";
import { AntigravitySharedBindings } from "../../../packages/backend/src/agents/antigravity/shared-binding";
import {
  claimManagedCommand,
  dispatchManagedCommand,
  openManagedLedger,
} from "../../../packages/backend/src/managed-ledger";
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

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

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

it("does not give the default Antigravity library authority from an in-place adoption", () => {
  const f = antigravityBindingReconciliationFixture();
  expect(
    registerManagedBinding(f.dataDir, { ...f.binding, ownershipMode: "adopted-in-place" }).status,
  ).toBe("created");
  f.withStore((store) => {
    const catalog = new AntigravityBindingCatalog(f.dataDir, { HOME: f.home });
    expect(catalog.reconcile(store.sessions, f.binding.workspaceId)).toEqual([]);
    expect(store.sessions.get(f.binding.sessionId)).toBeNull();
    expect(() =>
      catalog.assertReadable(store.sessions, f.binding.sessionId, f.binding.workspaceId),
    ).toThrow("session-unavailable");
  });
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

async function startLifecycle(f: ReturnType<typeof antigravityBindingReconciliationFixture>) {
  vi.spyOn(McpHub.prototype, "start").mockResolvedValue();
  vi.spyOn(RemoteAgent.prototype, "start").mockResolvedValue();
  vi.spyOn(HistorySearch.prototype, "refresh").mockImplementation(() => {});
  vi.spyOn(AntigravityWriter.prototype, "refusal").mockResolvedValue(null);
  const list = vi.spyOn(AntigravitySessions.prototype, "list").mockResolvedValue({
    incomplete: false,
    sessions: [],
  });
  const backend = new TypeScriptBackend({
    HOME: f.home,
    USERPROFILE: f.home,
    APPDATA: path.join(f.home, "appdata"),
    AGENTKIB_HOME: path.join(f.home, "agentkib"),
    CLAUDE_CONFIG_DIR: path.join(f.home, ".claude"),
    CODEX_HOME: path.join(f.home, "codex"),
    DEVIN_SESSIONS_DIR: path.join(f.home, "devin"),
    DSH_HOME: path.join(f.home, "dsh"),
    XDG_CONFIG_HOME: path.join(f.home, "config"),
    XDG_DATA_HOME: path.join(f.home, "data"),
    AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "1",
    PATH: f.home,
  });
  onTestFinished(() => backend.closeAsync());
  const rpc = async (method: string, params: Record<string, unknown>) => {
    const response = await backend.handleAsync({ jsonrpc: "2.0", id: 1, method, params });
    expect(response.error).toBeUndefined();
    return response.result;
  };
  await rpc(BACKEND_INITIALIZE, { dataDir: f.dataDir });
  return { rpc, list };
}

it.each([false, true])(
  "keeps AGY backoff during Claude automatic pairing (directory read in flight: %s)",
  async (overlap) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const f = antigravityBindingReconciliationFixture();
    vi.spyOn(ClaudeBridge.prototype, "supported", "get").mockReturnValue(true);
    let autoTarget: ClaudeBridge["options"]["autoTarget"];
    vi.spyOn(ClaudeBridge.prototype, "initialize").mockImplementation(
      function (this: ClaudeBridge) {
        expect(this.autoAvailable).toBe(true);
        autoTarget = this.options.autoTarget;
      },
    );
    const reads = vi.spyOn(SessionReaders.prototype, "list");
    const { rpc, list } = await startLifecycle(f);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    list.mockImplementation(async () => {
      entered.resolve();
      if (overlap) await release.promise;
      throw new Error("synthetic AGY list failure");
    });
    expect(autoTarget).toBeTypeOf("function");
    const refresh = (force = false) =>
      rpc(RUNTIME_METHODS.refreshWorkspaceSessions, { workspaceId: f.binding.workspaceId, force });
    const nativeId = randomUUID();
    const pair = () =>
      expect(autoTarget!(nativeId, f.workspace, true)).rejects.toThrow("session-not-indexed");
    const first = refresh();
    if (overlap) {
      await entered.promise;
      const attempts = [pair(), pair(), pair()];
      release.resolve();
      await Promise.all([first, ...attempts]);
    } else {
      await first;
      await refresh();
      await pair();
      await pair();
    }
    expect(list).toHaveBeenCalledTimes(1);
    const callsBySource = new Map<string, number>();
    for (const [agent] of reads.mock.calls)
      callsBySource.set(agent, (callsBySource.get(agent) ?? 0) + 1);
    expect(callsBySource.get("claude-code")).toBe(overlap ? 2 : 3);
    await refresh();
    expect(list).toHaveBeenCalledTimes(1);
    await refresh(true);
    expect(list).toHaveBeenCalledTimes(2);
  },
);

it("delivers a control snapshot through sessions.subscribe while the current turn blocks replay", async () => {
  const f = antigravityBindingReconciliationFixture();
  expect(registerManagedBinding(f.dataDir, f.binding).status).toBe("created");
  const { rpc } = await startLifecycle(f);
  const { sessionId, workspaceId } = f.binding;
  const live = {
    sessionId,
    workspaceId,
    executionMode: "acp-managed",
    turnId: "7",
    status: "waiting-approval",
    approvals: [{ requestId: "900", supported: true }],
  };
  vi.spyOn(AntigravitySessionProvider.prototype, "live").mockResolvedValue(live);
  const events = vi
    .spyOn(SessionReaders.prototype, "events")
    .mockRejectedValue(new ActiveTurnHistoryBusy("7"));
  expect(await rpc(RUNTIME_METHODS.sessionsSubscribe, { sessionId })).toMatchObject({
    events: [
      {
        type: "snapshot",
        payload: { live, replaceItems: false, preserveItemsOutsideCoverage: true },
      },
    ],
  });
  expect(events).toHaveBeenCalledWith(expect.objectContaining({ sessionId, retainCursor: false }));
});

it("restores the original projection at startup without ACP and retains it across an empty scan", async () => {
  const f = antigravityBindingReconciliationFixture();
  expect(registerManagedBinding(f.dataDir, f.binding, 100).status).toBe("created");
  const { rpc, list } = await startLifecycle(f);
  const workspace = { workspaceId: f.binding.workspaceId };
  const row = {
    id: f.binding.sessionId,
    workspace_id: workspace.workspaceId,
    availability: "readable",
  };
  expect(list).not.toHaveBeenCalled();
  expect(await rpc(RUNTIME_METHODS.workspaceSessions, workspace)).toEqual([
    expect.objectContaining(row),
  ]);
  expect(
    await rpc(RUNTIME_METHODS.refreshWorkspaceSessions, { ...workspace, force: true }),
  ).toEqual([expect.objectContaining(row)]);
});

it("clears an interrupted delete at startup and ignores the same session in the next native list", async () => {
  const f = antigravityBindingReconciliationFixture();
  expect(registerManagedBinding(f.dataDir, f.binding).status).toBe("created");
  f.project();
  expect(retireManagedBinding(f.dataDir, f.binding).status).toBe("retired");
  const { rpc, list } = await startLifecycle(f);
  const workspace = { workspaceId: f.binding.workspaceId };
  expect(await rpc(RUNTIME_METHODS.workspaceSessions, workspace)).toEqual([]);
  list.mockResolvedValue({ incomplete: false, sessions: [f.native] });
  expect(
    await rpc(RUNTIME_METHODS.refreshWorkspaceSessions, { ...workspace, force: true }),
  ).toEqual([]);
  expect(list).toHaveBeenCalled();
  expect(readManagedBinding(f.dataDir, f.binding).status).toBe("retired");
  expect(existsSync(f.nativeFile)).toBe(true);
});

it("does not reparent the default binding when an excluded directory is registered again", async () => {
  const f = antigravityBindingReconciliationFixture();
  expect(registerManagedBinding(f.dataDir, f.binding).status).toBe("created");
  f.project();
  f.withStore((store) => store.workspaces.excludeWorkspace(f.binding.workspaceId));
  const workspaceId = f.withStore(f.addWorkspace);
  expect(workspaceId).not.toBe(f.binding.workspaceId);
  const { rpc, list } = await startLifecycle(f);
  list.mockResolvedValue({ incomplete: false, sessions: [f.native] });
  expect(await rpc(RUNTIME_METHODS.refreshWorkspaceSessions, { workspaceId, force: true })).toEqual(
    [],
  );
  expect(list).toHaveBeenCalled();
  expect(readManagedBinding(f.dataDir, f.binding)).toMatchObject({
    status: "active",
    binding: { workspaceId: f.binding.workspaceId },
  });
  expect(existsSync(f.nativeFile)).toBe(true);
});

it("retains the binding but does not project it without native library identity", async () => {
  const f = antigravityBindingReconciliationFixture();
  expect(registerManagedBinding(f.dataDir, f.binding).status).toBe("created");
  unlinkSync(f.nativeFile);
  const { rpc } = await startLifecycle(f);
  expect(
    await rpc(RUNTIME_METHODS.workspaceSessions, { workspaceId: f.binding.workspaceId }),
  ).toEqual([]);
  expect(readManagedBinding(f.dataDir, f.binding).status).toBe("active");
});

it("filters a retired CLI session even if native discovery returns its App alias", async () => {
  const f = antigravityBindingReconciliationFixture();
  expect(registerManagedBinding(f.dataDir, f.binding).status).toBe("created");
  expect(retireManagedBinding(f.dataDir, f.binding).status).toBe("retired");
  const { rpc, list } = await startLifecycle(f);
  list.mockResolvedValue({
    incomplete: false,
    sessions: [{ ...f.native, native_ref: antigravityLocalRef("app", f.binding.nativeId) }],
  });
  expect(
    await rpc(RUNTIME_METHODS.refreshWorkspaceSessions, {
      workspaceId: f.binding.workspaceId,
      force: true,
    }),
  ).toEqual([]);
  expect(list).toHaveBeenCalled();
  expect(existsSync(f.nativeFile)).toBe(true);
});

it("detects an unconfirmed active binding before a new shared session starts", () => {
  const f = antigravityBindingReconciliationFixture();
  expect(registerManagedBinding(f.dataDir, f.binding).status).toBe("created");
  f.withStore((store) => {
    const shared = new AntigravitySharedBindings({
      dataDir: f.dataDir,
      environment: { HOME: f.home },
      store,
      sessions: { antigravityControlExecutable: () => "/synthetic/agy" },
    });
    expect(shared.hasUnconfirmedWorkspaceWork(f.binding.workspaceId)).toBe(false);
    claimManagedCommand(
      f.dataDir,
      "unknown-request",
      f.binding.sessionId,
      "synthetic-fingerprint",
      "device",
      { operation: "send" },
    );
    dispatchManagedCommand(f.dataDir, "unknown-request");
    expect(shared.hasUnconfirmedWorkspaceWork(f.binding.workspaceId)).toBe(true);
  });
});
