import {
  REMOTE_ERROR_CODES,
  type ScopeRegistry,
  type ScopedSessionReply,
  type SessionScopeClaim,
} from "@agentkib/runtime-protocol";
import {
  finishCatalogReadStage,
  recordCatalogRead,
  startCatalogReadStage,
} from "../catalog-read-trace";
import { invalidParams } from "../rpc";
import { catalogRequestParams, isCatalogRecord } from "../session-catalog-stream";
import type { BackendStore } from "../store";
import { catalogAliasOwners, retainCatalogAliases } from "./catalog-aliases";
import { CATALOG_LEAD_SUMMARIES, type CatalogLeadSummaries } from "./catalog-lead-summaries";
import { catalogLinkScope } from "./catalog-link-scope";
import { recentCatalogRows } from "./catalog-window";

export interface CatalogSelection {
  workspaces: ReadonlySet<string>;
  agents?: ReadonlySet<string>;
}

export async function requestScopedCatalog(
  request: Record<string, unknown>,
  claim: SessionScopeClaim,
  registry: () => ScopeRegistry,
  read: (params: Record<string, unknown>, selection: CatalogSelection) => Promise<unknown>,
  project: (rows: unknown[], readerScope: string, observationSource: string) => unknown[],
  activityRevision: () => number,
): Promise<ScopedSessionReply> {
  const { params, readerScope, caller } = catalogRequestParams(request);
  if (Object.keys(params).length !== 1) invalidParams("Invalid catalog parameters");
  const observationSource = JSON.stringify([
    "scoped",
    claim.workspaces === "registered" ? claim.workspaces : [...claim.workspaces].sort(),
    claim.agents ? [...claim.agents].sort() : null,
  ]);
  const activity = activityRevision();
  const reply = await readScopedCatalog(claim, registry, async (workspaces, agents) => {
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
  if (activity !== activityRevision()) throw new Error(REMOTE_ERROR_CODES.catalogStaleDetail);
  return reply;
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
      // Apply the window after checking the claimed workspaces and providers.
      const result = projectCatalog(
        outcome.result,
        { workspaces, agents },
        after.workspaces,
        new Map(),
      );
      return {
        scope: { boot, registry: revision, attribution, workspaces: [...workspaces] },
        result: { ...result, sessions: recentCatalogRows(result.sessions) },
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
  const sessions = result.sessions.filter(
    (row): row is Record<string, unknown> & { id: string } =>
      isCatalogRecord(row) &&
      typeof row.id === "string" &&
      visibleWorkspace(row.workspace_id) &&
      visibleAgent(row.agent),
  );
  const { [CATALOG_LEAD_SUMMARIES]: leadSummaries, ...catalog } = result as typeof result & {
    [CATALOG_LEAD_SUMMARIES]?: CatalogLeadSummaries;
  };
  const links = catalogLinkScope(sessions, workspaces, registrations, leadSummaries, aliases);
  const scopedSources = (entries: unknown) =>
    Array.isArray(entries)
      ? entries.filter(
          (source) =>
            isCatalogRecord(source) &&
            visibleWorkspace(source.workspaceId) &&
            visibleAgent(source.agent),
        )
      : undefined;
  const { sourceIssues, incompleteSources, taskSummarySourceCoverage, ...other } = catalog;
  const issues = scopedSources(sourceIssues);
  const incomplete = scopedSources(incompleteSources);
  const coverage: Record<string, unknown> | undefined = isCatalogRecord(taskSummarySourceCoverage)
    ? {
        ...taskSummarySourceCoverage,
        sources: scopedSources(taskSummarySourceCoverage.sources) ?? [],
        ...(Array.isArray(taskSummarySourceCoverage.sourceStates) && {
          sourceStates: scopedSources(taskSummarySourceCoverage.sourceStates) ?? [],
        }),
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
      .map(links.workspace),
    sessions: sessions.map((row) => {
      const { orchestrationDeleteProtected: _deleteProtected, ...visibleRow } = row;
      return links.session(retainCatalogAliases(visibleRow, aliases));
    }),
    ...(issues?.length ? { sourceIssues: issues } : {}),
    ...(incomplete && { incompleteSources: incomplete }),
    ...(coverage && { taskSummarySourceCoverage: coverage }),
  };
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
