import type { DatabaseSync } from "node:sqlite";
import { withManagedLedgerReader } from "../../managed/managed-ledger-reader";
import { sessionIdentity, type SessionStore } from "../../session-store";
import {
  managedBindingHostId,
  readManagedBindingFrom,
  type ManagedBinding,
} from "../../sessions/managed-bindings";
import {
  sessionScopeNativeIdentityHash,
  type SessionScopeRecord,
} from "../../sessions/session-scope-registry";
import { WorkspaceStore } from "../../workspace-store";
import { AntigravityLocalStore } from "./antigravity-local-store";
import { bindingWorkspace, projectAntigravityBinding } from "./binding-catalog";
import { readOriginBindingFrom } from "./create-origin-binding";
import { antigravitySharedSlotPath } from "./shared-slot-path";

const agent = "antigravity";
type ScopeSource = { dataDir: string; environment: NodeJS.ProcessEnv };
type SettledCreate = {
  requestId: string;
  deviceId: string;
  workspaceId: string;
  fingerprint: string;
};

export function settledAntigravityCreateId(
  receipt: Record<string, unknown>,
  request: SettledCreate,
) {
  const { sessionId } = receipt;
  if (
    receipt.accepted === true &&
    receipt.completed === true &&
    receipt.completionObserved === true &&
    receipt.controlOutcome === "accepted" &&
    receipt.requestId === request.requestId &&
    receipt.deviceId === request.deviceId &&
    receipt.workspaceId === request.workspaceId &&
    receipt.requestFingerprint === request.fingerprint &&
    typeof sessionId === "string" &&
    /^[a-f0-9]{64}$/.test(sessionId)
  )
    return sessionId;
}

function readBinding(database: DatabaseSync, store: SessionStore, id: string, workspaceId: string) {
  const salt = store.sql.one("SELECT value FROM schema_meta WHERE key='conversation_salt'")?.value;
  if (typeof salt !== "string" || !salt) return;
  const current = readManagedBindingFrom(database, {
    sessionId: id,
    provider: agent,
    hostId: managedBindingHostId(salt),
  });
  if (current.status !== "active") return;
  const { binding } = current;
  if (
    binding.ownershipMode === "agentkib-managed" &&
    binding.workspaceId === workspaceId &&
    sessionIdentity(salt, agent, binding.nativeId) === id &&
    binding.workspaceRoot &&
    (binding.storageScope === "shared-slot" ||
      (binding.storageScope === "provider-default" && binding.originRequestId))
  )
    return binding;
}

function currentSource(store: SessionStore, context: ScopeSource, binding: ManagedBinding) {
  const workspace = bindingWorkspace(new WorkspaceStore(store.sql.database), binding);
  if (!workspace) return;
  const { storageScope, slotId, nativeId, hostId, createdAt } = binding;
  if (storageScope === "shared-slot" && !slotId) return;
  const storage = slotId
    ? { sharedSlot: antigravitySharedSlotPath(context.dataDir, slotId) }
    : undefined;
  const current = new AntigravityLocalStore(
    context.environment,
    undefined,
    storage,
  ).trajectoryVersion(nativeId);
  const fileId = current.cliDatabaseIdentity;
  if (!fileId || current.appIde !== null) return;
  // File identity survives appends and host restart.
  const sourceKey = JSON.stringify([
    "created-source-v1",
    hostId,
    storageScope,
    slotId,
    createdAt,
    nativeId,
    fileId,
  ]);
  return { fileId, hash: sessionScopeNativeIdentityHash(agent, sourceKey) };
}

/** Revalidate the local source of an existing registration without starting ACP. */
export function antigravityCatalogScopeIdentity(
  store: SessionStore,
  context: ScopeSource,
  id: string,
  workspaceId: string,
): string | null {
  try {
    return withManagedLedgerReader(
      context.dataDir,
      (database) => {
        const binding = readBinding(database, store, id, workspaceId);
        return binding ? (currentSource(store, context, binding)?.hash ?? null) : null;
      },
      "no-wait",
    );
  } catch {
    return null;
  }
}

/** Publish only from the original settled create. Ordinary discovery has no access to this proof. */
export function publishAntigravityCreatedScope(
  store: SessionStore,
  context: ScopeSource,
  sessionId: string,
  request: SettledCreate,
): boolean {
  if (store.scopeRegistry.get(sessionId)?.revokedAt) return false;

  const proof = withManagedLedgerReader(
    context.dataDir,
    (database) => {
      if (database.isTransaction) return;
      database.exec("BEGIN");
      try {
        const binding = readBinding(database, store, sessionId, request.workspaceId);
        if (!binding) return;
        const shared = binding.storageScope === "shared-slot";
        if (!shared && binding.originRequestId !== request.requestId) return;
        const origin = readOriginBindingFrom(
          database,
          sessionId,
          shared ? { sharedBinding: binding, requireSessionAssociation: true } : "private-create",
        );
        if (
          !origin ||
          origin.claimFailureFields.length ||
          origin.createRequestId !== request.requestId ||
          origin.requestFingerprint !== request.fingerprint ||
          origin.deviceId !== request.deviceId ||
          origin.workspaceId !== binding.workspaceId ||
          origin.nativeId !== binding.nativeId
        )
          return;
        const source = currentSource(store, context, binding);
        if (source?.fileId === origin.cliDatabaseIdentity) return { binding, hash: source.hash };
      } finally {
        database.exec("ROLLBACK");
      }
    },
    "no-wait",
  );
  if (!proof) return false;
  const { binding, hash } = proof;
  const registration = {
    sessionId,
    workspaceId: binding.workspaceId,
    agent,
    scope: "owned",
    evidence: "created",
    nativeIdentityHash: hash,
    sourceHostId: null,
    recordedAt: new Date(binding.createdAt).toISOString(),
    revokedAt: null,
  } satisfies SessionScopeRecord;
  const indexed = store.registeredCatalogScope(sessionId);
  if (
    indexed?.agent === agent &&
    indexed.workspaceId === binding.workspaceId &&
    store.scopeRegistry.allows(registration)
  )
    return true;

  projectAntigravityBinding(store, binding, registration);
  return true;
}
