import { finishCatalogReadStage, startCatalogReadStage } from "../../catalog-read-trace";
import { readUnknownManagedCommandsBySession } from "../../managed-ledger";
import { isCatalogRecord, nextCatalogActivityVersion } from "../../session-catalog-stream";
import type { CatalogSelection } from "../../sessions/scoped-catalog";
import type { ClaudeBridge } from "./claude-bridge";
import { claudeExecutionSource } from "./claude-execution";
import type { ClaudeManagedReadOwner } from "./claude-managed-read";
import type { ClaudeRecord } from "./claude-managed-record";

export type ClaudeCatalogSelection = {
  workspaces?: ReadonlySet<string>;
  hiddenAliases: Set<string>;
};

export function claudeCatalogIdentity(
  record: ClaudeRecord,
  indexedSessionId: string,
  sessionId?: string,
  selection?: ClaudeCatalogSelection,
) {
  if (sessionId && record.id !== sessionId && indexedSessionId !== sessionId) return;
  if (selection?.workspaces && !selection.workspaces.has(record.workspaceId)) {
    // An out-of-scope managed record can suppress its native alias without reading its workspace.
    if (!record.released || !record.adopted) selection.hiddenAliases.add(indexedSessionId);
    return;
  }
  return { id: record.id, indexedSessionId, workspace_id: record.workspaceId };
}

export function claudeCatalogForkSourceId(
  record: ClaudeRecord,
  records: readonly ClaudeRecord[],
  indexedId: (nativeId: string) => string,
): string | null {
  if (!record.forkSourceNativeId) return null;
  const sources = records.filter(
    (source) =>
      source.nativeId === record.forkSourceNativeId &&
      source.workspace === record.workspace &&
      source.home === record.home,
  );
  return sources.length === 1 ? sources[0]!.id : indexedId(record.forkSourceNativeId);
}

export function claudeCatalogRecordTitle(
  record: ClaudeRecord,
  nativeTitle: string | undefined,
  readForkTitle: (nativeId: string) => string | undefined,
): string {
  if (record.forkSourceNativeId) {
    const forkTitle =
      record.title === "Claude Code (fork)" ? readForkTitle(record.forkSourceNativeId) : undefined;
    return forkTitle ?? record.title;
  }
  // Older named creates predate host.title initialization. Adopted sessions follow native titles.
  if (!record.adopted && record.title !== "Claude Code") return record.title;
  return nativeTitle ?? record.title;
}

export function readClaudeCatalog(
  managed: ClaudeManagedReadOwner,
  bridge?: ClaudeBridge,
  selection?: CatalogSelection,
) {
  const aliases = new Set<string>();
  if (selection && (!selection.workspaces.size || selection.agents?.has("claude-code") === false))
    return { records: [], aliases, project: (row: Record<string, unknown>) => row };
  const unknown = readUnknownManagedCommandsBySession(managed.dataDir);
  const owners = new Set<string>();
  const records = managed.catalog(
    undefined,
    true,
    { owners, commands: unknown ?? new Map() },
    { workspaces: selection?.workspaces, hiddenAliases: aliases },
  );
  for (const { indexedSessionId } of records)
    if (typeof indexedSessionId === "string") aliases.add(indexedSessionId);
  const managedIds = new Set(records.map((record) => record.id));
  const activityVersion = nextCatalogActivityVersion();

  function project(row: Record<string, unknown>, id: string) {
    row = { ...row, activityVersion };
    if (!unknown)
      return {
        ...row,
        continuation: {
          status: "outcome-unknown",
          executionLocation: null,
          reason: "control-outcome-unconfirmed",
        },
      };
    const commands = unknown.get(id) ?? [];
    const owned = owners.has(id);
    const projection = row.continuation;
    const managedRecord = managedIds.has(id);
    if (!managedRecord) row.activityVersion = nextCatalogActivityVersion();
    let live = managedRecord
      ? isCatalogRecord(projection)
        ? projection
        : undefined
      : managed.catalogContinuation(id, undefined, commands.length > 0);
    if (!owned && live?.executionLocation === "agentkib")
      live = live.status === "outcome-unknown" ? { ...live, executionLocation: null } : undefined;
    let source;
    try {
      source = claudeExecutionSource(id, undefined, bridge, { owned, commands });
      if (source === "terminal") {
        live = bridge?.live(id, false, commands);
        row.activityVersion = nextCatalogActivityVersion();
      }
    } catch {
      // A broken connection registry must not prevent read-only catalog access.
      if (live?.status !== "outcome-unknown")
        live = {
          status: "unsupported",
          executionLocation: null,
          reason: "claude-bridge-registry-invalid",
        };
    }
    const externalTurn =
      live?.status !== "outcome-unknown" &&
      !["terminal", "agentkib"].includes(String(live?.executionLocation))
        ? managed.externalTurn(id)
        : undefined;
    if (source === "agentkib" && !live && !externalTurn)
      live = { status: "idle", executionLocation: "agentkib" };
    const observed = externalTurn ? { ...row, externalTurn } : row;
    if (!live) return observed;
    const { status, executionLocation, ownershipReason, reason, backgroundTasks } = live;
    return {
      ...observed,
      continuation: {
        status,
        executionLocation,
        ownershipReason,
        reason,
        ...(typeof backgroundTasks === "number" && { backgroundTasks }),
      },
    };
  }
  return { records, project, aliases };
}

export async function mergeClaudeCatalogRows(
  sessions: unknown,
  { records, project, aliases }: ReturnType<typeof readClaudeCatalog>,
  annotate: (records: Record<string, unknown>[]) => Promise<readonly Record<string, unknown>[]>,
  projectOther: (row: Record<string, unknown>, id: string) => Record<string, unknown>,
) {
  const aliasesStartedAt = startCatalogReadStage();
  const indexed = Array.isArray(sessions)
    ? sessions.filter((row) => isCatalogRecord(row) && !aliases.has(String(row.id)))
    : [];
  finishCatalogReadStage("aliases", aliasesStartedAt);
  const annotated = records.length ? await annotate(records) : records;
  const projectionStartedAt = startCatalogReadStage();
  const rows = [...indexed, ...annotated].map((row) => {
    if (!isCatalogRecord(row) || typeof row.id !== "string") return row;
    return row.agent === "claude-code" ? project(row, row.id) : projectOther(row, row.id);
  });
  finishCatalogReadStage("projection", projectionStartedAt);
  return rows;
}
