import { managedSessionHasUnknownCommands } from "../../managed-ledger";
import { managedBindingHostId, readManagedBinding } from "../../sessions/managed-bindings";
import type { BackendStore } from "../../store";
import type { AntigravityDispatchStore } from "./dispatch-store";
import type { AntigravityRunnerRecord } from "./session-target";
import { antigravityContinuation } from "./control-capabilities";

export function projectAntigravityCatalogContinuation<T extends { id: string }>(
  session: T,
  options: {
    supportTier?: string;
    dataDir: string;
    store: Pick<BackendStore, "sessions">;
    record?: AntigravityRunnerRecord;
    dispatchStore: AntigravityDispatchStore;
  },
): T {
  const projected = antigravityContinuation(session, options.record?.runner.snapshot());
  if (options.supportTier !== "shallow") return projected;
  const fenced = (reason = "session-unavailable") => ({
    ...session,
    continuation: { status: "unsupported", executionLocation: null, ownershipReason: null, reason },
  });
  if (managedSessionHasUnknownCommands(options.dataDir, session.id))
    return {
      ...session,
      continuation: {
        status: "outcome-unknown",
        executionLocation: null,
        ownershipReason: null,
        reason: "control-outcome-unconfirmed",
      },
    };
  const record = options.record;
  if (
    record?.runner.connected &&
    record.runner.client.transportOpen &&
    record.runner.snapshot().status !== "failed"
  ) {
    try {
      const current = options.dispatchStore.version(
        record.nativeId,
        false,
        record.binding,
        "history",
      );
      if (
        current.cliDatabaseIdentity !== record.idleCliVersion.cliDatabaseIdentity ||
        current.cli !== record.idleCliVersion.cli
      )
        return fenced("session-open-elsewhere");
      return projected;
    } catch {
      return fenced();
    }
  }
  // Without an owned, same-source runner, a shallow row is historical/read-only.
  try {
    const binding = readManagedBinding(options.dataDir, {
      sessionId: session.id,
      provider: "antigravity",
      hostId: managedBindingHostId(options.store.sessions.identitySalt()),
    });
    if (binding.status === "retired") return fenced();
  } catch {
    return fenced();
  }
  return fenced();
}

export function projectAntigravityContinuationForProvider<T extends { id: string }>(
  session: T,
  supportTier: string,
  dataDir: string,
  store: Pick<BackendStore, "sessions">,
  record: AntigravityRunnerRecord | undefined,
  dispatchStore: AntigravityDispatchStore,
): T {
  return projectAntigravityCatalogContinuation(session, {
    supportTier,
    dataDir,
    store,
    record,
    dispatchStore,
  });
}
