import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { macProcessExecutableIdentity } from "../../mac-owned-process-tree";
import { readSharedSlotLease } from "../../sessions/shared-slot-leases";
import { canonicalize } from "../../paths";
import { userHome } from "../../mcp-config-read";
import {
  managedBindingHostId,
  registerSharedManagedBinding,
  readManagedBinding,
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
import { antigravitySharedProcess } from "./shared-process-host";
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

export function recoverableAntigravityProcess(
  dataDir: string,
  authBase: string,
  pid: number,
  executable: string,
): boolean {
  const lease = readSharedSlotLease(dataDir, authBase);
  if (!lease?.process || lease.process.pid !== pid) return false;
  const observed = macProcessExecutableIdentity(pid);
  return (
    observed?.startTime === lease.process.startTime &&
    observed.pgid === lease.process.pgid &&
    observed.executable === executable
  );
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
    },
  ) {}

  get supportsCreate(): boolean {
    return process.platform === "darwin";
  }

  source(binding: Pick<ManagedBinding, "storageScope" | "slotId"> | undefined) {
    if (binding?.storageScope === "shared-slot" && binding.slotId)
      return sharedAntigravityStore(this.host.environment, this.host.dataDir, binding.slotId);
  }

  recoverableProcess = (pid: number, executable: string): boolean => {
    const { dataDir, environment } = this.host;
    let authBase: string;
    try {
      authBase = canonicalize(path.join(userHome(environment), ".gemini"));
    } catch {
      return false;
    }
    return recoverableAntigravityProcess(dataDir, authBase, pid, executable);
  };

  connection(executable: string, binding?: ManagedBinding) {
    if (!this.supportsCreate || (binding && binding.storageScope !== "shared-slot"))
      return undefined;
    const { dataDir, environment, store } = this.host;
    let authBase: string;
    try {
      authBase = canonicalize(path.join(userHome(environment), ".gemini"));
    } catch {
      throw new AcpUndispatchedError("antigravity-login-required");
    }
    return {
      owner: antigravitySharedProcess({
        dataDir: canonicalize(dataDir),
        authBase,
        executable: canonicalize(executable),
        environment: { ...process.env, ...environment },
        bindingHostId: managedBindingHostId(store.sessions.identitySalt()),
        launchRevision: this.host.launchRevision,
      }),
      slotId: binding?.slotId ?? undefined,
    };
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
    const lease = runner.sharedLease;
    if (!lease) return undefined;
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
    const registered = registerSharedManagedBinding(dataDir, binding, lease);
    // Native session/new must allocate a new ID, even after a connection lost its in-memory history.
    if (registered.status !== "created") throw new AcpUndispatchedError("session-unavailable");
    projectAntigravityBinding(store.sessions, registered.binding);
    return { binding: registered.binding, version };
  }
}
