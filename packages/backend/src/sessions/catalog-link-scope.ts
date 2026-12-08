import path from "node:path";
import type { ScopeRegistry } from "@agentkib/runtime-protocol";
import { withinIdentity } from "../files";
import { lexicalPathIdentity } from "../paths";
import { isCatalogRecord } from "../session-catalog-stream";

const parentFields = ["forked_from_session_id", "spawned_by_session_id"] as const;

function isWorker(value: unknown): value is Record<string, unknown> {
  return isCatalogRecord(value) && value.role === "worker";
}

export function catalogRowHasScopedLinks(row: Record<string, unknown>): boolean {
  return (
    parentFields.some((field) => typeof row[field] === "string") ||
    isWorker(row.orchestration) ||
    isCatalogRecord(row.worktree)
  );
}

export function catalogLinkScope(
  sessions: readonly unknown[],
  visibleWorkspaces: ReadonlySet<string>,
  registrations: ScopeRegistry["workspaces"],
) {
  const visibleIds = new Set(
    sessions.flatMap((row) =>
      isCatalogRecord(row) &&
      typeof row.id === "string" &&
      typeof row.workspace_id === "string" &&
      visibleWorkspaces.has(row.workspace_id)
        ? [row.id]
        : [],
    ),
  );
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
          !visibleIds.has(scoped.orchestration.leadId))
      )
        delete scoped.orchestration;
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
