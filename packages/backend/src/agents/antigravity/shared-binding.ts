import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { macProcessExecutableIdentity } from "../../mac-owned-process-tree";
import { managedSessionHasUnknownCommands, withManagedLedgerReader } from "../../managed-ledger";
import { readSharedSlotLease, type SharedSlotLeaseHandle } from "../../sessions/shared-slot-leases";
import { canonicalize } from "../../paths";
import { userHome } from "../../mcp-config-read";
import {
  listActiveManagedBindings,
  managedBindingHostId,
  registerSharedManagedBinding,
  readManagedBinding,
  readManagedBindingsFrom,
  type ManagedBinding,
} from "../../sessions/managed-bindings";
import type { BackendStore } from "../../store";
import { AcpUndispatchedError } from "./antigravity-acp";
import {
  AntigravityLocalStore,
  AntigravitySharedWorkspacePending,
} from "./antigravity-local-store";
import { bindingWorkspace, projectAntigravityBinding } from "./binding-catalog";
import type { AntigravityManagedRunner } from "./antigravity-managed-runner";
import type { AntigravityD4WriteObserver } from "./d4-write-observer";
import { antigravitySharedProcess } from "./shared-process-host";
import type { AntigravityDispatchStore } from "./dispatch-store";
import { assertAntigravityOrdinaryAttachment, assertAntigravityQueueSource } from "./upgrade-work";
import { prepareSharedWriteEvidence } from "./shared-write-evidence";
import { antigravitySharedSlotPath } from "./shared-slot-path";

export function sharedAntigravityStore(
  environment: NodeJS.ProcessEnv,
  dataDir: string,
  slotId: string,
) {
  return new AntigravityLocalStore(environment, undefined, {
    sharedSlot: antigravitySharedSlotPath(dataDir, slotId),
  });
}

/** Consider every active row in the physical slot, including invalid or foreign rows. */
export function readActiveAntigravitySlotBindings(dataDir: string, binding: ManagedBinding) {
  const neighbors = withManagedLedgerReader(
    dataDir,
    (database) => {
      const ids = database
        .prepare("SELECT session_id FROM managed_bindings WHERE slot_id=? AND retired_at IS NULL")
        .all(binding.slotId)
        .map(({ session_id }) => String(session_id));
      const rows = readManagedBindingsFrom(database, binding, ids);
      if (!rows.has(binding.sessionId))
        throw new AcpUndispatchedError("control-outcome-unconfirmed");
      return ids.map((id) => {
        const row = rows.get(id);
        if (row?.status !== "active" || row.binding.storageScope !== "shared-slot")
          throw new AcpUndispatchedError("control-outcome-unconfirmed");
        return row.binding;
      });
    },
    "no-wait",
  );
  if (!neighbors) throw new AcpUndispatchedError("control-outcome-unconfirmed");
  return neighbors;
}

export class AntigravityRegistrationUnconfirmed extends AcpUndispatchedError {
  constructor() {
    super("control-outcome-unconfirmed");
  }
}

export class AntigravitySharedBindings {
  constructor(
    private readonly host: {
      dataDir: string;
      environment: NodeJS.ProcessEnv;
      store: BackendStore;
      sessions: Pick<
        import("../../session-readers").SessionReaders,
        "antigravityControlExecutable"
      >;
      launchRevision?(): number | undefined;
      runtimeBootId: string;
      observeD4Write?: AntigravityD4WriteObserver;
    },
  ) {}

  get supportsCreate(): boolean {
    return process.platform === "darwin";
  }

  source(binding: Pick<ManagedBinding, "storageScope" | "slotId"> | undefined) {
    if (binding?.storageScope === "shared-slot" && binding.slotId)
      return sharedAntigravityStore(this.host.environment, this.host.dataDir, binding.slotId);
  }

  captureQueueTarget(binding: ManagedBinding, workspace: string, knownIdentity: string | null) {
    const { dataDir, environment } = this.host;
    const source = this.source(binding);
    if (!source || !binding.slotId) throw new AcpUndispatchedError("session-unavailable");
    const slot = antigravitySharedSlotPath(dataDir, binding.slotId);
    const authBase = canonicalize(path.join(userHome(environment), ".gemini"));
    const verifyObjects = prepareSharedWriteEvidence(environment, slot, authBase)(binding.nativeId);
    // Both initial and in-transaction reads use a no-wait workspace check.
    const physical = () =>
      source.proveSharedWorkspace(binding.nativeId, workspace, 0).cliDatabaseIdentity;
    const original = physical();
    if (knownIdentity && original !== knownIdentity)
      throw new AcpUndispatchedError("session-open-elsewhere");
    assertAntigravityQueueSource(this.host, binding, original);
    verifyObjects();
    return () => {
      if (physical() !== original) throw new AcpUndispatchedError("session-open-elsewhere");
      verifyObjects();
    };
  }

  /** Starting an existing physical slot requires every bound neighbor to be settled. */
  assertSharedStartup(binding: ManagedBinding, dispatchStore: AntigravityDispatchStore) {
    const neighbors = readActiveAntigravitySlotBindings(this.host.dataDir, binding);
    for (const neighbor of neighbors) {
      const { cliDatabaseIdentity } = dispatchStore.version(neighbor.nativeId, false, neighbor);
      assertAntigravityOrdinaryAttachment(this.host, neighbor, cliDatabaseIdentity, true);
    }
  }

  /** A new shared session cannot start while an existing binding has an unconfirmed write. */
  hasUnconfirmedWorkspaceWork(workspaceId: string): boolean {
    let afterSessionId: string | undefined;
    for (;;) {
      const page = listActiveManagedBindings(this.host.dataDir, {
        hostId: managedBindingHostId(this.host.store.sessions.identitySalt()),
        provider: "antigravity",
        workspaceId,
        ...(afterSessionId ? { afterSessionId } : {}),
        limit: 200,
      });
      if (
        page.bindings.some(({ sessionId }) =>
          managedSessionHasUnknownCommands(this.host.dataDir, sessionId),
        )
      )
        return true;
      if (!page.nextSessionId || page.nextSessionId === afterSessionId) return false;
      afterSessionId = page.nextSessionId;
    }
  }

  recoverableProcess = (pid: number, executable: string): boolean => {
    const { dataDir, environment } = this.host;
    let authBase: string;
    try {
      authBase = canonicalize(path.join(userHome(environment), ".gemini"));
    } catch {
      return false;
    }
    const lease = readSharedSlotLease(dataDir, authBase);
    if (!lease?.process || lease.process.pid !== pid) return false;
    const observed = macProcessExecutableIdentity(pid);
    return (
      observed?.startTime === lease.process.startTime &&
      observed.pgid === lease.process.pgid &&
      observed.executable === executable
    );
  };

  connection(executable: string, binding?: ManagedBinding, mode?: "existing") {
    if (!this.supportsCreate || (binding && binding.storageScope !== "shared-slot"))
      return undefined;
    const { dataDir, environment, store } = this.host;
    let authBase: string;
    try {
      authBase = canonicalize(path.join(userHome(environment), ".gemini"));
    } catch {
      throw new AcpUndispatchedError("antigravity-login-required");
    }
    const options = {
      dataDir: canonicalize(dataDir),
      authBase,
      executable: canonicalize(executable),
      environment: { ...process.env, ...environment },
      bindingHostId: managedBindingHostId(store.sessions.identitySalt()),
      launchRevision: this.host.launchRevision,
      observeD4Write: this.host.observeD4Write,
    };
    const owner = antigravitySharedProcess(options, mode);
    return owner && { owner, slotId: binding?.slotId ?? undefined };
  }

  withBindingCustody<T>(id: string, run: () => T) {
    const { dataDir, store } = this.host;
    const binding = readManagedBinding(dataDir, {
      provider: "antigravity",
      hostId: managedBindingHostId(store.sessions.identitySalt()),
      sessionId: id,
    });
    if (
      binding.status !== "active" ||
      !binding.binding.slotId ||
      !bindingWorkspace(store.workspaces, binding.binding)
    )
      return;
    return this.connection(
      this.host.sessions.antigravityControlExecutable(),
      binding.binding,
    )?.owner.withSlotCustody(binding.binding.slotId, binding.binding.nativeId, run);
  }

  async register(runner: AntigravityManagedRunner, workspaceId: string, workspace: string) {
    try {
      const lease = runner.sharedLease;
      if (!lease) throw new AcpUndispatchedError("session-unavailable");
      return await this.#register(runner, lease, workspaceId, workspace);
    } catch {
      // The shared runner already received session/new. Keep this original claim unresolved.
      throw new AntigravityRegistrationUnconfirmed();
    }
  }

  async #register(
    runner: AntigravityManagedRunner,
    lease: SharedSlotLeaseHandle,
    workspaceId: string,
    workspace: string,
  ) {
    const { dataDir, environment, store } = this.host;
    const nativeId = runner.sessionId;
    const binding = {
      provider: "antigravity",
      storageScope: "shared-slot",
      ownershipMode: "agentkib-managed",
      sessionId: store.sessions.id("antigravity", nativeId),
      hostId: managedBindingHostId(store.sessions.identitySalt()),
      nativeId,
      slotId: lease.slotId,
      workspaceId,
      workspaceRoot: workspace,
      verifiedCwd: workspace,
    } as const;
    if (!bindingWorkspace(store.workspaces, { ...binding, createdAt: 0, retiredAt: null }))
      throw new AcpUndispatchedError("session-unavailable");
    const source = sharedAntigravityStore(environment, dataDir, lease.slotId);
    // session/new can return before the asynchronous summary writer records its cwd.
    // Recheck absent evidence only; a contradictory row must fail immediately.
    let version;
    const deadline = performance.now() + 3_000;
    for (;;) {
      try {
        version = source.proveSharedWorkspace(nativeId, workspace);
        break;
      } catch (error) {
        if (!(error instanceof AntigravitySharedWorkspacePending) || performance.now() >= deadline)
          throw new AcpUndispatchedError(
            error instanceof Error && error.message === "session-read-only"
              ? "session-read-only"
              : "session-unavailable",
          );
        await delay(50);
      }
    }
    if (
      !runner.connected ||
      !bindingWorkspace(store.workspaces, { ...binding, createdAt: 0, retiredAt: null })
    )
      throw new AcpUndispatchedError("session-unavailable");
    const verify = await runner.prepareSharedWrite();
    if (!verify) throw new AcpUndispatchedError("session-unavailable");
    const registered = registerSharedManagedBinding(
      dataDir,
      binding,
      lease,
      Date.now(),
      (database) => {
        verify(database);
        if (
          !bindingWorkspace(store.workspaces, { ...binding, createdAt: 0, retiredAt: null }) ||
          source.proveSharedWorkspace(nativeId, workspace, 0).cliDatabaseIdentity !==
            version.cliDatabaseIdentity
        )
          throw new AcpUndispatchedError("session-open-elsewhere");
      },
    );
    // Native session/new must allocate a new ID, even after a connection lost its in-memory history.
    if (registered.status !== "created") throw new AcpUndispatchedError("session-unavailable");
    projectAntigravityBinding(store.sessions, registered.binding);
    return { binding: registered.binding, version };
  }
}
