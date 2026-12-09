import {
  REMOTE_ERROR_CODES,
  type ScopeRegistry,
  type ScopedSessionReply,
  type SessionScopeClaim,
} from "@agentkib/runtime-protocol";
import path from "node:path";
import {
  finishCatalogReadStage,
  recordCatalogRead,
  startCatalogReadStage,
} from "../catalog-read-trace";
import { withinIdentity } from "../files";
import { lexicalPathIdentity } from "../paths";
import { invalidParams } from "../rpc";
import { catalogRequestParams, isCatalogRecord } from "../session-catalog-stream";
import type { BackendStore } from "../store";
import { catalogAliasOwners, retainCatalogAliases } from "./catalog-aliases";

export interface CatalogSelection {
  workspaces: ReadonlySet<string>;
  agents?: ReadonlySet<string>;
}

export function requestScopedCatalog(
  request: Record<string, unknown>,
  claim: SessionScopeClaim,
  registry: () => ScopeRegistry,
  read: (params: Record<string, unknown>, selection: CatalogSelection) => Promise<unknown>,
  project: (rows: unknown[], readerScope: string, observationSource: string) => unknown[],
): Promise<ScopedSessionReply> {
  const { params, readerScope, caller } = catalogRequestParams(request);
  if (Object.keys(params).length !== 1) invalidParams("Invalid catalog parameters");
  const observationSource = JSON.stringify([
    "scoped",
    claim.workspaces === "registered" ? claim.workspaces : [...claim.workspaces].sort(),
    claim.agents ? [...claim.agents].sort() : null,
  ]);
  return readScopedCatalog(claim, registry, async (workspaces, agents) => {
    recordCatalogRead(caller ?? "remote");
    const result = await read(params, { workspaces, agents });
    if (!readerScope || !isCatalogRecord(result) || !Array.isArray(result.sessions)) return result;
    const startedAt = startCatalogReadStage();
    const projected = {
      ...result,
      sessions: project(result.sessions, readerScope, observationSource),
    };
    finishCatalogReadStage("projection", startedAt);
    return projected;
  });
}

/** A proof describes the registry at the same instant as the filtered reply. */
export async function readScopedCatalog(
  claim: SessionScopeClaim,
  registry: () => ScopeRegistry,
  read: (
    workspaces: ReadonlySet<string>,
    agents: ReadonlySet<string> | undefined,
  ) => Promise<unknown>,
): Promise<ScopedSessionReply> {
  const allowed = claim.workspaces === "registered" ? undefined : new Set(claim.workspaces);
  const agents = claim.agents && new Set(claim.agents);
  let before = registry();
  for (let attempt = 0; attempt < 2; attempt++) {
    const workspaces = new Set(
      before.workspaces.map(({ id }) => id).filter((id) => !allowed || allowed.has(id)),
    );
    const outcome = await Promise.resolve()
      .then(() => read(workspaces, agents))
      .then(
        (result) => ({ result }),
        (error: unknown) => ({ error }),
      );
    const after = registry();
    const { boot, registry: revision, attribution } = after;
    if (
      boot === before.boot &&
      revision === before.registry &&
      attribution === before.attribution &&
      after.digest === before.digest
    ) {
      if ("error" in outcome) throw outcome.error;
      return {
        scope: { boot, registry: revision, attribution, workspaces: [...workspaces] },
        // A scoped read may skip other workspaces before constructing its catalog.
        result: projectCatalog(outcome.result, { workspaces, agents }, after.workspaces, new Map()),
      };
    }
    if (boot !== before.boot) break;
    before = after;
  }
  throw new Error(REMOTE_ERROR_CODES.catalogStaleDetail);
}

export function projectCatalog(
  result: unknown,
  { workspaces, agents }: CatalogSelection,
  registrations: ScopeRegistry["workspaces"],
  verifiedAliases?: ReadonlyMap<string, string | null>,
) {
  if (
    !isCatalogRecord(result) ||
    !Array.isArray(result.workspaces) ||
    !Array.isArray(result.sessions)
  )
    throw new Error(REMOTE_ERROR_CODES.catalogStaleDetail);
  const aliases = verifiedAliases ?? catalogAliasOwners(result.sessions);
  const visibleWorkspace = (id: unknown) => typeof id === "string" && workspaces.has(id);
  const visibleAgent = (agent: unknown) =>
    typeof agent === "string" && (!agents || agents.has(agent));
  const roots = registrations
    .map(({ id, path }) => ({ id, path: lexicalPathIdentity(path) }))
    .sort((left, right) => right.path.length - left.path.length);
  const visiblePath = (location: unknown) => {
    if (typeof location !== "string" || !path.isAbsolute(location)) return false;
    const identity = lexicalPathIdentity(location);
    // A registered descendant owns its paths even when its parent is visible.
    const owner = roots.find((root) => withinIdentity(identity, root.path));
    return visibleWorkspace(owner?.id);
  };
  const sessions = result.sessions.filter(
    (row): row is Record<string, unknown> & { id: string } =>
      isCatalogRecord(row) &&
      typeof row.id === "string" &&
      visibleWorkspace(row.workspace_id) &&
      visibleAgent(row.agent),
  );
  const visibleIds = new Set(sessions.map(({ id }) => id));
  const scopedSources = (entries: unknown) =>
    Array.isArray(entries)
      ? entries.filter(
          (source) =>
            isCatalogRecord(source) &&
            visibleWorkspace(source.workspaceId) &&
            visibleAgent(source.agent),
        )
      : undefined;
  const { sourceIssues, incompleteSources, taskSummarySourceCoverage, ...other } = result;
  const issues = scopedSources(sourceIssues);
  const incomplete = scopedSources(incompleteSources);
  const coverage: Record<string, unknown> | undefined = isCatalogRecord(taskSummarySourceCoverage)
    ? {
        ...taskSummarySourceCoverage,
        sources: scopedSources(taskSummarySourceCoverage.sources) ?? [],
      }
    : undefined;
  if (coverage && (agents || workspaces.size !== registrations.length))
    delete coverage.managedComplete;
  return {
    ...other,
    workspaces: result.workspaces
      .filter(
        (row): row is Record<string, unknown> => isCatalogRecord(row) && visibleWorkspace(row.id),
      )
      .map((row) => {
        const checkout = row.checkout;
        return isCatalogRecord(checkout) &&
          typeof checkout.primary_path === "string" &&
          !visiblePath(checkout.primary_path)
          ? { ...row, checkout: { ...checkout, primary_path: null } }
          : row;
      }),
    sessions: sessions.map((row) =>
      scopedSessionLinks(retainCatalogAliases(row, aliases), visibleIds, visiblePath, aliases),
    ),
    ...(issues?.length ? { sourceIssues: issues } : {}),
    ...(incomplete && { incompleteSources: incomplete }),
    ...(coverage && { taskSummarySourceCoverage: coverage }),
  };
}

function scopedSessionLinks(
  row: Record<string, unknown>,
  visibleIds: ReadonlySet<string>,
  visiblePath: (location: unknown) => boolean,
  aliases: ReadonlyMap<string, string | null>,
) {
  const { orchestrationDeleteProtected: _deleteProtected, ...scoped } = row;
  for (const name of ["forked_from_session_id", "spawned_by_session_id"]) {
    const linked = scoped[name];
    if (typeof linked !== "string" || visibleIds.has(linked)) continue;
    // A managed fork can repeat its parent in sourceSessionId. Other rows use it
    // for the current session's own native identity.
    if (scoped.sourceSessionId === linked) scoped.sourceSessionId = null;
    scoped[name] = null;
  }
  if (
    isCatalogRecord(scoped.orchestration) &&
    scoped.orchestration.role === "worker" &&
    (typeof scoped.orchestration.leadId !== "string" ||
      !visibleIds.has(aliases.get(scoped.orchestration.leadId) ?? scoped.orchestration.leadId))
  )
    delete scoped.orchestration;
  if (isCatalogRecord(scoped.worktree) && !visiblePath(scoped.worktree.path))
    delete scoped.worktree;
  return scoped;
}

export function scopedCatalogWorkspaces(store: BackendStore, workspaces: ReadonlySet<string>) {
  return store.sql
    .rows(
      `SELECT id, name, canonical_path FROM workspaces
       WHERE id IN (SELECT value FROM json_each(?))
       ORDER BY COALESCE(last_active_at, last_scanned_at) DESC, name ASC`,
      JSON.stringify([...workspaces]),
    )
    .map(({ id, name, canonical_path }) => ({
      id: String(id),
      name: String(name),
      path: String(canonical_path),
    }));
}
