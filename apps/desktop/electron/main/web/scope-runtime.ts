import type { EventEmitter } from "node:events";
import {
  CATALOG_SCOPE_PROOF_CAPABILITY,
  RUNTIME_METHODS,
  SCOPE_CHANGED_NOTIFICATION,
  type RuntimeHandshakeResult,
  type ScopeRegistry,
  type ScopeStamp,
  type ScopeVersion,
} from "@agentkib/runtime-protocol";
import { HostScopeReplica } from "./scope-replica";

function isScopeStamp(value: unknown): value is ScopeStamp {
  if (!value || typeof value !== "object") return false;
  const { boot, registry, attribution } = value as Partial<ScopeStamp>;
  return (
    typeof boot === "string" &&
    boot.length > 0 &&
    typeof registry === "number" &&
    Number.isSafeInteger(registry) &&
    registry > 0 &&
    typeof attribution === "number" &&
    Number.isSafeInteger(attribution) &&
    attribution > 0
  );
}

/** Both remote transports use the workspace registration of the same backend connection. */
export function attachHostScopeReplica(
  runtime: EventEmitter,
  request: <T>(method: string, params: unknown) => Promise<T>,
  onChange: () => void,
): () => HostScopeReplica | undefined {
  let supported = false;
  const replica = new HostScopeReplica({
    registry: () => request<ScopeRegistry>(RUNTIME_METHODS.scopeRegistry, {}),
    version: () => request<ScopeVersion>(RUNTIME_METHODS.scopeVersion, {}),
    onChange,
  });
  runtime.on("ready", ({ boot }: RuntimeHandshakeResult) => {
    // Legacy fallback for backends without a runtime boot ID or registry RPCs.
    supported = Boolean(boot);
    if (boot) replica.connect(boot);
    else replica.disconnect();
  });
  runtime.on("exit", () => replica.disconnect());
  runtime.on("notification", (method: string, params: unknown) => {
    if (method === SCOPE_CHANGED_NOTIFICATION && isScopeStamp(params)) replica.observe(params);
  });
  // Keep previously negotiated support across a disconnect so in-flight reads cannot fall back.
  return () => (supported ? replica : undefined);
}

export function catalogScopeReader(
  handshake: Pick<RuntimeHandshakeResult, "capabilities"> | undefined,
  replica: HostScopeReplica | undefined,
) {
  if (replica && handshake?.capabilities.includes(CATALOG_SCOPE_PROOF_CAPABILITY))
    return () => replica.verifiedCatalogScope();
}
