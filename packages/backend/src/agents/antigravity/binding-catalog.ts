import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { withManagedLedgerReader } from "../../managed-ledger";
import { within } from "../../files";
import { acquireManagedSessionLease } from "../../managed-session-lock";
import { canonicalize, lexicalPathIdentity } from "../../paths";
import type { NativeSession, SessionStore } from "../../session-store";
import type { HistorySummary, NativeListing } from "../../sessions/history-provider";
import {
  listManagedBindings,
  managedBindingHostId,
  readManagedBinding,
  readManagedBindingsFrom,
  type ManagedBinding,
} from "../../sessions/managed-bindings";
import { WorkspaceStore } from "../../workspace-store";
import { parseRef, PREFIX } from "./antigravity-local-history";
import { AntigravityLocalStore } from "./antigravity-local-store";
import { antigravitySharedSlotPath } from "./shared-slot-path";

const agent = "antigravity";
const pageSize = 100;

export function defaultManagedBinding(binding: ManagedBinding) {
  return (
    binding.storageScope === "provider-default" &&
    (binding.ownershipMode === "agentkib-managed" || binding.ownershipMode === "compat-default")
  );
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
  return version.cliDatabaseIdentity !== null && version.appIde === null;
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

  // A missing binding is not evidence of a default-library session. A shared or
  // private create still reserves its session ID even while its binding is unavailable.
  #historyOwners(store: Pick<SessionStore, "identitySalt">, ids: string[]) {
    if (!ids.length) return;
    const owner = scope(store);
    return withManagedLedgerReader(
      this.dataDir,
      (database) => {
        database.exec("BEGIN");
        try {
          const bindings = readManagedBindingsFrom(database, owner, ids);
          const unavailable = new Set<string>();
          if (
            database
              .prepare("SELECT 1 FROM sqlite_schema WHERE name='managed_session_origins'")
              .get()
          ) {
            const rows = database
              .prepare(`SELECT o.session_id AS id FROM managed_session_origins o
            LEFT JOIN managed_commands c ON c.request_id = o.create_request_id
            WHERE o.session_id IN (SELECT value FROM json_each(?))
              AND CASE WHEN json_valid(c.evidence) THEN
                json_type(c.evidence,'$.agyLease') IS NOT NULL
                OR json_type(c.evidence,'$.agyPrivateCreate') IS NOT NULL
                ELSE 1 END`)
              .iterate(JSON.stringify(ids));
            for (const row of rows) {
              const id = String(row.id);
              const current = bindings.get(id);
              if (
                !current ||
                (current.status === "active" &&
                  current.binding.storageScope !== "shared-slot" &&
                  !current.binding.originRequestId)
              )
                unavailable.add(id);
            }
          }
          return { bindings, unavailable };
        } finally {
          database.exec("ROLLBACK");
        }
      },
      "no-wait",
    );
  }

  historyBinding(store: Pick<SessionStore, "identitySalt" | "id" | "get">, id: string) {
    const owners = this.#historyOwners(store, [id]);
    if (owners?.unavailable.has(id)) throw new Error("control-outcome-unconfirmed");
    const current = owners?.bindings.get(id);
    if (!current) return;
    if (current.status !== "active" || !eligibleAntigravityBinding(current.binding))
      throw new Error("session-unavailable");
    const { binding } = current;
    const summary: HistorySummary | undefined = store.get(id) ?? undefined;
    if (
      !summary ||
      summary.workspace_id !== binding.workspaceId ||
      store.id(agent, binding.nativeId) !== binding.sessionId
    )
      throw new Error("session-unavailable");
    return {
      binding,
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
    const ids = (ref: string) =>
      ref.startsWith(PREFIX)
        ? [store.id(agent, ref), store.id(agent, parseRef(ref).id)]
        : [store.id(agent, ref)];
    const candidates = listing.sessions.map((row) => ({ row, ids: ids(row.native_ref) }));
    const owners = this.#historyOwners(
      store,
      candidates.flatMap((candidate) => candidate.ids),
    );
    // A native listing cannot change a bound row. Reconciliation projects under the session lease.
    const sessions = candidates
      .filter((candidate) =>
        candidate.ids.every((id) => !owners?.bindings.has(id) && !owners?.unavailable.has(id)),
      )
      .map(({ row }) => row);
    const retainedSessionIds = this.reconcile(store, workspaceId);
    const retained = new Set(retainedSessionIds);
    return {
      ...listing,
      ...(owners?.unavailable.size && {
        incomplete: true,
        sourceState: "list-partial" as const,
        issues: [
          ...(listing.issues ?? []),
          { code: REMOTE_ERROR_CODES.antigravityTrajectoryRecord, scope: "workspace" as const },
        ],
      }),
      sessions,
      retainedSessionIds,
      retainedMetadataIds: listing.retainedMetadataIds?.filter((id) => !retained.has(id)),
    };
  }
}
