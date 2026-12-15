import { within } from "../../files";
import { acquireManagedSessionLease } from "../../managed-session-lock";
import { canonicalize, lexicalPathIdentity } from "../../paths";
import type { NativeSession, SessionStore } from "../../session-store";
import type { HistorySummary, NativeListing } from "../../sessions/history-provider";
import {
  listManagedBindings,
  managedBindingHostId,
  readManagedBinding,
  readManagedBindings,
  type ManagedBinding,
} from "../../sessions/managed-bindings";
import { WorkspaceStore } from "../../workspace-store";
import { parseRef, PREFIX } from "./antigravity-local-history";
import { AntigravityLocalStore } from "./antigravity-local-store";
import { antigravitySharedSlotPath } from "./shared-slot-path";

const agent = "antigravity";
const pageSize = 100;

export function defaultManagedBinding(binding: ManagedBinding) {
  return binding.storageScope === "provider-default" && binding.ownershipMode !== "imported-copy";
}

export function eligibleAntigravityBinding(binding: ManagedBinding) {
  return (
    defaultManagedBinding(binding) ||
    (binding.storageScope === "shared-slot" && binding.ownershipMode === "agentkib-managed")
  );
}

export function bindingWorkspace(store: WorkspaceStore, binding: ManagedBinding) {
  const registered = store.scopeRegistration(binding.workspaceId);
  if (!registered) return;
  try {
    const workspace = canonicalize(registered);
    const cwd = canonicalize(binding.verifiedCwd);
    if (
      lexicalPathIdentity(binding.verifiedCwd) === lexicalPathIdentity(cwd) &&
      (binding.workspaceRoot === null ||
        lexicalPathIdentity(binding.workspaceRoot) === lexicalPathIdentity(workspace)) &&
      within(cwd, workspace)
    )
      return workspace;
  } catch {
    // A missing or changed directory cannot prove the original binding.
  }
}

function scope(store: Pick<SessionStore, "identitySalt">) {
  return { hostId: managedBindingHostId(store.identitySalt()), provider: agent } as const;
}

function projection(binding: ManagedBinding): NativeSession {
  const at = new Date(binding.createdAt);
  const timestamp = Number.isFinite(at.getTime()) ? at.toISOString() : null;
  return {
    native_ref: binding.nativeId,
    agent,
    title: null,
    created_at: timestamp,
    updated_at: timestamp,
    message_count: null,
    git_branch: null,
    archived: false,
    sidechain: false,
    availability: "readable",
    origin: "interactive",
    cwd: binding.verifiedCwd,
  };
}

export function projectAntigravityBinding(store: SessionStore, binding: ManagedBinding) {
  store.sync(binding.workspaceId, agent, [projection(binding)], false);
}

function canProject(
  store: SessionStore,
  workspaces: WorkspaceStore,
  local: AntigravityLocalStore,
  binding: ManagedBinding,
) {
  if (
    !bindingWorkspace(workspaces, binding) ||
    store.id(agent, binding.nativeId) !== binding.sessionId
  )
    return false;
  const version = local.trajectoryVersion(binding.nativeId);
  return (
    version.cliDatabaseIdentity !== null &&
    (binding.storageScope === "shared-slot" || version.appIde === null)
  );
}

/** The default library stays intact. The ledger is the authority for directory projection. */
export class AntigravityBindingCatalog {
  readonly #local: AntigravityLocalStore;
  #reportedMissingWorkspace = false;

  constructor(
    private readonly dataDir: string,
    environment: NodeJS.ProcessEnv,
  ) {
    this.#local = new AntigravityLocalStore(environment);
  }

  assertReadable(
    store: Pick<SessionStore, "identitySalt">,
    sessionId: string,
    workspaceId: string,
  ): void {
    const current = readManagedBinding(this.dataDir, { ...scope(store), sessionId });
    if (current.status === "missing") return;
    if (
      current.status !== "active" ||
      current.binding.workspaceId !== workspaceId ||
      !eligibleAntigravityBinding(current.binding)
    )
      throw new Error("session-unavailable");
  }

  sharedSource(
    store: Pick<SessionStore, "identitySalt" | "id" | "get" | "workspacePath">,
    id: string,
  ) {
    const current = readManagedBinding(this.dataDir, { ...scope(store), sessionId: id });
    if (current.status === "missing") return;
    if (current.status !== "active" || !eligibleAntigravityBinding(current.binding))
      throw new Error("session-unavailable");
    const { binding } = current;
    if (binding.storageScope !== "shared-slot") return;
    const summary: HistorySummary | undefined = store.get(id) ?? undefined;
    if (
      !summary ||
      summary.workspace_id !== binding.workspaceId ||
      store.id(agent, binding.nativeId) !== binding.sessionId
    )
      throw new Error("session-unavailable");
    const registered = store.workspacePath(binding.workspaceId);
    const root = canonicalize(registered);
    const cwd = canonicalize(binding.verifiedCwd);
    if (
      lexicalPathIdentity(root) !== lexicalPathIdentity(registered) ||
      (binding.workspaceRoot !== null &&
        lexicalPathIdentity(binding.workspaceRoot) !== lexicalPathIdentity(root)) ||
      lexicalPathIdentity(cwd) !== lexicalPathIdentity(binding.verifiedCwd) ||
      !within(cwd, root)
    )
      throw new Error("session-unavailable");
    const local = this.#source(binding);
    const version = local.proveSharedWorkspace(binding.nativeId, binding.verifiedCwd, "read");
    return {
      binding,
      root,
      version,
      native: { ...projection(binding), ...summary, native_ref: binding.nativeId },
    };
  }

  #source(binding: ManagedBinding) {
    if (binding.storageScope !== "shared-slot" || !binding.slotId) return this.#local;
    return new AntigravityLocalStore(this.#local.env, undefined, {
      sharedSlot: antigravitySharedSlotPath(this.dataDir, binding.slotId),
    });
  }

  reconcile(store: SessionStore, workspaceId?: string): string[] {
    const workspaces = new WorkspaceStore(store.sql.database);
    const owner = scope(store);
    const retained: string[] = [];
    let afterSessionId: string | undefined;
    do {
      const page = listManagedBindings(this.dataDir, {
        ...owner,
        workspaceId,
        afterSessionId,
        limit: pageSize,
      });
      for (const binding of page.bindings) {
        if (!eligibleAntigravityBinding(binding)) continue;
        const row = store.get(binding.sessionId);
        if (!row && binding.retiredAt !== null) continue;
        if (row && row.agent !== agent) continue;
        const cwd = row && store.directories([binding.sessionId]).get(binding.sessionId)?.cwd;
        if (
          row &&
          binding.retiredAt === null &&
          row.workspace_id === binding.workspaceId &&
          cwd &&
          lexicalPathIdentity(cwd) === lexicalPathIdentity(binding.verifiedCwd) &&
          bindingWorkspace(workspaces, binding)
        ) {
          retained.push(binding.sessionId);
          continue;
        }
        let release: (() => void) | undefined;
        try {
          release = acquireManagedSessionLease(this.dataDir, binding.sessionId);
          const current = readManagedBinding(this.dataDir, {
            ...owner,
            sessionId: binding.sessionId,
          });
          if (!("binding" in current) || current.binding.createdAt !== binding.createdAt) continue;
          const registered = bindingWorkspace(workspaces, current.binding);
          if (current.status === "retired" || !registered) {
            if (row) store.forget([binding.sessionId]);
            if (!registered && current.status === "active" && !this.#reportedMissingWorkspace) {
              this.#reportedMissingWorkspace = true;
              console.warn("Antigravity reconciliation: original workspace unavailable");
            }
          } else if (row && row.workspace_id !== current.binding.workspaceId) {
            // A conflicting directory row cannot be used to infer an automatic move.
            store.forget([binding.sessionId]);
          } else if (
            canProject(store, workspaces, this.#source(current.binding), current.binding)
          ) {
            projectAntigravityBinding(store, current.binding);
            retained.push(binding.sessionId);
          } else if (row) {
            retained.push(binding.sessionId);
          }
        } catch {
          if (row && row.workspace_id === binding.workspaceId && binding.retiredAt === null)
            retained.push(binding.sessionId);
        } finally {
          release?.();
        }
      }
      afterSessionId = page.nextSessionId ?? undefined;
    } while (afterSessionId !== undefined);
    return retained;
  }

  projectListing(store: SessionStore, workspaceId: string, listing: NativeListing): NativeListing {
    const owner = scope(store);
    const ids = (ref: string) =>
      ref.startsWith(PREFIX)
        ? [store.id(agent, ref), store.id(agent, parseRef(ref).id)]
        : [store.id(agent, ref)];
    const candidates = listing.sessions.map((row) => ({
      row,
      ids: ids(row.native_ref),
    }));
    const bindings = readManagedBindings(
      this.dataDir,
      owner,
      candidates.flatMap((candidate) => candidate.ids),
    );
    // A native listing cannot change a bound row. Reconciliation projects under the session lease.
    const sessions = candidates
      .filter(({ row, ids }) => {
        if (ids.some((id) => bindings.has(id))) return false;
        const prior = store.get(ids[0]!);
        return (
          !listing.incomplete ||
          row.availability !== "metadata-only" ||
          row.native_ref.startsWith(PREFIX) ||
          prior?.availability !== "readable"
        );
      })
      .map(({ row }) => row);
    const retained = new Set([
      ...(listing.retainedSessionIds ?? []),
      ...this.reconcile(store, workspaceId),
    ]);
    return {
      ...listing,
      sessions,
      retainedSessionIds: [...retained],
      retainedMetadataIds: listing.retainedMetadataIds?.filter((id) => !retained.has(id)),
    };
  }
}
