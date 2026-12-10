import path from "node:path";
import type { ScopeRegistry } from "@agentkib/runtime-protocol";
import { withinIdentity } from "../files";
import { lexicalPathIdentity } from "../paths";
import { isCatalogRecord } from "../session-catalog-stream";
import {
  catalogSummaryIdentity,
  projectCatalogLeadSummary,
  type CatalogLeadSummaries,
} from "./catalog-lead-summaries";

export type { CatalogLeadSummaries } from "./catalog-lead-summaries";

const parentFields = ["forked_from_session_id", "spawned_by_session_id"] as const;

function isWorker(value: unknown): value is Record<string, unknown> {
  return isCatalogRecord(value) && value.role === "worker";
}

function isLead(value: unknown): value is Record<string, unknown> {
  return isCatalogRecord(value) && value.role === "lead";
}

export function catalogRowHasScopedLinks(row: Record<string, unknown>): boolean {
  return (
    parentFields.some((field) => typeof row[field] === "string") ||
    isWorker(row.orchestration) ||
    isLead(row.orchestration) ||
    isCatalogRecord(row.worktree)
  );
}

export function catalogLinkScope(
  sessions: readonly unknown[],
  visibleWorkspaces: ReadonlySet<string>,
  registrations: ScopeRegistry["workspaces"],
  leadSummaries?: CatalogLeadSummaries,
  aliases?: ReadonlyMap<string, string | null>,
) {
  const canonicalLeadId = (id: string) => aliases?.get(id) ?? id;
  const visibleIds = new Set<string>();
  const visibleSummaryIds = new Set<string>();
  const visibleWorkers = new Map<string, Set<string>>();
  for (const row of sessions) {
    if (
      !isCatalogRecord(row) ||
      typeof row.id !== "string" ||
      typeof row.workspace_id !== "string" ||
      !visibleWorkspaces.has(row.workspace_id)
    )
      continue;
    visibleIds.add(row.id);
    const identity = catalogSummaryIdentity(row);
    if (identity) visibleSummaryIds.add(identity);
    if (
      row.origin === "auxiliary" ||
      !isWorker(row.orchestration) ||
      typeof row.orchestration.leadId !== "string"
    )
      continue;
    const leadId = canonicalLeadId(row.orchestration.leadId);
    const workers = visibleWorkers.get(leadId) ?? new Set();
    workers.add(row.id);
    visibleWorkers.set(leadId, workers);
  }
  const summaries = new Map(leadSummaries);
  const roots = registrations
    .map(({ id, path }) => ({ id, path: lexicalPathIdentity(path) }))
    .sort((left, right) => right.path.length - left.path.length);

  function visiblePath(location: unknown): boolean {
    if (typeof location !== "string" || !path.isAbsolute(location)) return false;
    const identity = lexicalPathIdentity(location);
    // A registered descendant owns its paths even when its parent is visible.
    const owner = roots.find((root) => withinIdentity(identity, root.path));
    return owner !== undefined && visibleWorkspaces.has(owner.id);
  }

  return {
    session(row: Record<string, unknown>): Record<string, unknown> {
      if (!catalogRowHasScopedLinks(row)) return row;
      const scoped: Record<string, unknown> = { ...row };
      for (const field of parentFields) {
        const linked = scoped[field];
        if (typeof linked !== "string" || visibleIds.has(linked)) continue;
        // Managed forks may repeat the parent here. Other rows use their own native identity.
        if (scoped.sourceSessionId === linked) scoped.sourceSessionId = null;
        scoped[field] = null;
      }
      if (
        isWorker(scoped.orchestration) &&
        (typeof scoped.orchestration.leadId !== "string" ||
          !visibleIds.has(canonicalLeadId(scoped.orchestration.leadId)))
      )
        delete scoped.orchestration;
      if (isLead(scoped.orchestration)) {
        const {
          workers: _workers,
          reports: _reports,
          reportsUnavailable: _reportsUnavailable,
          reportWait: _reportWait,
          ...lead
        } = scoped.orchestration;
        const id = typeof row.id === "string" ? row.id : "";
        const summary = summaries.get(catalogSummaryIdentity(row) ?? "");
        // Compatibility: Catalogs without scoped report evidence cannot give a report count.
        scoped.orchestration = {
          ...lead,
          ...(summary
            ? projectCatalogLeadSummary(summary, visibleSummaryIds)
            : { workers: visibleWorkers.get(id)?.size ?? 0, reports: 0, reportsUnavailable: true }),
        };
      }
      if (isCatalogRecord(scoped.worktree) && !visiblePath(scoped.worktree.path))
        delete scoped.worktree;
      return scoped;
    },
    workspace(row: Record<string, unknown>): Record<string, unknown> {
      const checkout = row.checkout;
      return isCatalogRecord(checkout) &&
        typeof checkout.primary_path === "string" &&
        !visiblePath(checkout.primary_path)
        ? { ...row, checkout: { ...checkout, primary_path: null } }
        : row;
    },
  };
}
