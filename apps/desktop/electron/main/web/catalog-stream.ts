import {
  catalogAliasOwners,
  isCatalogAliasRow,
  retainCatalogAliases,
} from "@agentkib/backend/catalog-aliases";
import {
  catalogLinkScope,
  catalogRowHasScopedLinks,
  type CatalogLeadSummaries,
} from "@agentkib/backend/catalog-link-scope";
import { PROJECT_AGENT_HOST_PLATFORM } from "@agentkib/backend/project-agent-platform";
import type { CatalogReadCaller } from "@agentkib/backend/local-runtime-trace";
import {
  projectCatalogSourceIssues,
  sessionProjectAgentPlatformSupported,
  sessionProviderDeclaration,
  type ScopeRegistry,
} from "@agentkib/runtime-protocol";
import {
  conversationCatalogPatch,
  needsCatalogPatchV2,
  rememberConversationCatalogPatch,
  type ConversationCatalogPatch,
} from "@agentkib/web-client";

const MAX_CATALOG_UPDATES = 256;
// Leave room for the surrounding SSE frame and payload envelope.
const MAX_CATALOG_PATCH_BYTES = 4 * 1024 * 1024 - 1024;

export function catalogReadRequest(catalogCaller: CatalogReadCaller) {
  return { operation: "catalog", catalogCaller };
}

export function canShareCatalogRequest(params: object) {
  return Object.keys(params).every((key) => key === "operation" || key === "catalogCaller");
}

/** Retain only the latest change for each row while the subscriber is backpressured. */
export class CatalogChanges {
  #changes: Map<string, ConversationCatalogPatch["updates"][number]> | null | undefined;

  get pending(): boolean {
    return this.#changes !== undefined;
  }

  add(payload?: unknown): void {
    if (this.#changes === null) return;
    const patch = conversationCatalogPatch(payload);
    if (!patch) {
      this.#changes = null;
      return;
    }
    const rows = (this.#changes ??= new Map());
    rememberConversationCatalogPatch(rows, patch);
    if (rows.size > MAX_CATALOG_UPDATES) this.#changes = null;
  }

  take(): ConversationCatalogPatch | undefined {
    const rows = this.#changes;
    this.clear();
    if (!rows) return undefined;
    const patch = { updates: [...rows.values()] };
    return Buffer.byteLength(JSON.stringify(patch)) <= MAX_CATALOG_PATCH_BYTES ? patch : undefined;
  }

  clear(): void {
    this.#changes = undefined;
  }
}

export function scopeCatalogPatch(
  patch: ConversationCatalogPatch,
  workspaceIds: readonly string[],
  trustedLocal: boolean,
  version: 1 | 2 = 1,
  platform = PROJECT_AGENT_HOST_PLATFORM,
): ConversationCatalogPatch | undefined {
  const allowed = new Set(workspaceIds);
  const permitted = patch.updates.filter(
    (update) => allowed.has(update.workspaceId) && (trustedLocal || update.auxiliary === false),
  );
  // A patch is not a full directory. Re-read the scoped catalog before showing links in a row.
  if (!trustedLocal && permitted.some(({ row }) => row && catalogRowHasScopedLinks(row)))
    return undefined;
  const project = trustedLocal ? projectLocalRow : projectRemoteRow;
  const updates = permitted.map((update) =>
    update.row ? { ...update, row: project(update.row, platform) } : update,
  );
  const scoped = { updates };
  // Legacy catalog patch v1 cannot represent all directory changes.
  if (version === 1 && needsCatalogPatchV2(scoped)) return undefined;
  return scoped;
}

/** 读取 runtime 快照上的字段；快照不是对象或缺少该字段时返回 undefined。 */
export function snapshotField(snapshot: unknown, key: string): unknown {
  return snapshot !== null && typeof snapshot === "object" && key in snapshot
    ? (snapshot as Record<string, unknown>)[key]
    : undefined;
}

/** 客户端是否接受 gzip；显式的 `gzip;q=0` 视为拒绝。 */
export function acceptsGzip(header: string | string[] | undefined): boolean {
  let wildcard = false;
  for (const entry of (Array.isArray(header) ? header.join(",") : (header ?? "")).split(",")) {
    const [name = "", ...parameters] = entry.split(";").map((part) => part.trim().toLowerCase());
    const quality = parameters.find((part) => part.startsWith("q="));
    const accepted = quality === undefined || Number(quality.slice(2)) > 0;
    if (name === "gzip") return accepted;
    if (name === "*") wildcard = accepted;
  }
  return wildcard;
}
/** Use the same workspace scope for catalog records and source diagnostics. */
export function projectCatalogReadScope(
  catalog: unknown,
  workspaceIds: readonly string[],
  scopeRecords: boolean,
  remoteRegistrations?: ScopeRegistry["workspaces"],
  leadSummaries?: CatalogLeadSummaries,
): unknown {
  const visible = new Set(workspaceIds);
  const projection = {
    ...(catalog as {
      workspaces?: Record<string, unknown>[];
      sessions?: Record<string, unknown>[];
      complete?: boolean;
      sourceIssues?: unknown;
      incompleteSources?: unknown;
    }),
  };
  // The client projection has already dropped aliases that fail the whole-catalog check.
  const aliases = remoteRegistrations ? catalogAliasOwners(projection.sessions ?? []) : undefined;
  const visibleWorkspace = (id: unknown) => typeof id === "string" && visible.has(id);
  const sourceIssues = projectCatalogSourceIssues(projection.sourceIssues, visible);
  delete projection.sourceIssues;
  if (sourceIssues.length) projection.sourceIssues = sourceIssues;
  if (scopeRecords || remoteRegistrations) {
    projection.workspaces = projection.workspaces?.filter(({ id }) => visibleWorkspace(id));
    projection.sessions = projection.sessions?.filter(({ workspace_id }) =>
      visibleWorkspace(workspace_id),
    );
  }
  if (remoteRegistrations) {
    const sessions = projection.sessions?.filter((row) => row.origin !== "auxiliary");
    const links = catalogLinkScope(
      sessions ?? [],
      visible,
      remoteRegistrations,
      leadSummaries,
      aliases,
    );
    projection.sessions = sessions?.map(links.session);
    projection.workspaces = projection.workspaces?.map(links.workspace);
  }
  if (Array.isArray(projection.incompleteSources)) {
    const incompleteSources = projection.incompleteSources.flatMap((entry: unknown) => {
      const workspaceId = snapshotField(entry, "workspaceId");
      const agent = snapshotField(entry, "agent");
      return typeof workspaceId === "string" &&
        visible.has(workspaceId) &&
        typeof agent === "string"
        ? [
            {
              workspaceId,
              agent,
              ...(snapshotField(entry, "progressOnly") === true && { progressOnly: true }),
            },
          ]
        : [];
    });
    projection.incompleteSources = incompleteSources;
    // With unknown managed coverage the provider omits the list and reports global incompleteness.
    if (projection.complete === false) projection.complete = incompleteSources.length === 0;
  }
  return projection;
}

function projectLocalRow<T>(session: T, platform: NodeJS.Platform): T {
  const agent = snapshotField(session, "agent");
  if (typeof agent !== "string") return session;
  const registration = sessionProjectAgentPlatformSupported(agent, platform)
    ? sessionProviderDeclaration(agent)?.projectAgent
    : undefined;
  return {
    ...(session as Record<string, unknown>),
    projectAgent: registration ?? { lead: false, worker: false },
  } as T;
}

export function projectLocalStreamEvent<T extends { type: string; payload?: unknown }>(
  event: T,
  platform = PROJECT_AGENT_HOST_PLATFORM,
): T {
  if (event.type !== "invalidate") return event;
  const patch = snapshotField(event.payload, "catalogPatch");
  const updates = snapshotField(patch, "updates");
  if (!Array.isArray(updates) || !updates.some((update) => snapshotField(update, "row")))
    return event;
  return {
    ...event,
    payload: {
      ...(event.payload as Record<string, unknown>),
      catalogPatch: {
        ...(patch as Record<string, unknown>),
        updates: updates.map((update) => {
          const row = snapshotField(update, "row");
          return row
            ? { ...(update as Record<string, unknown>), row: projectLocalRow(row, platform) }
            : update;
        }),
      },
    },
  };
}

function projectRemoteRow<T>(session: T, platform: NodeJS.Platform): T {
  const projected = projectLocalRow(session, platform);
  if (!projected || typeof projected !== "object") return projected;
  const { orchestrationDeleteProtected: _deleteProtected, ...row } = projected as Record<
    string,
    unknown
  >;
  return row as T;
}

/** Local desktop receives host-projected projectAgent without stripping local fields. */
function projectLocalCatalog(catalog: unknown, platform = PROJECT_AGENT_HOST_PLATFORM): unknown {
  const sessions = snapshotField(catalog, "sessions");
  if (!Array.isArray(sessions)) return catalog;
  return {
    ...(catalog as Record<string, unknown>),
    sessions: sessions.map((session) => projectLocalRow(session, platform)),
  };
}

/** Remote clients share Provider declarations and never receive auxiliary sessions. */
export function projectRemoteCatalog(
  catalog: unknown,
  platform = PROJECT_AGENT_HOST_PLATFORM,
): unknown {
  const sessions = snapshotField(catalog, "sessions");
  if (!Array.isArray(sessions)) return catalog;
  const aliases = catalogAliasOwners(sessions);
  return {
    ...(catalog as Record<string, unknown>),
    sessions: sessions
      .filter((session) => snapshotField(session, "origin") !== "auxiliary")
      .map((session: unknown) =>
        projectRemoteRow(
          isCatalogAliasRow(session) ? retainCatalogAliases(session, aliases) : session,
          platform,
        ),
      ),
  };
}

/** The backend's completeness flag spans all workspaces; clients see their own projection. */
export function projectCatalogForClient(
  result: unknown,
  remote: boolean,
  platform = PROJECT_AGENT_HOST_PLATFORM,
): unknown {
  const value = remote
    ? projectRemoteCatalog(result, platform)
    : projectLocalCatalog(result, platform);
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const catalog = { ...value } as Record<string, unknown>;
  delete catalog.taskSummarySourceCoverage;
  if (remote) delete catalog.orchestrationUnavailable;
  return catalog;
}

export function catalogNeedsRegistration(result: unknown, lan: boolean, shared = false) {
  const incomplete = snapshotField(result, "incompleteSources");
  return (
    !lan ||
    shared ||
    snapshotField(result, "sourceIssues") !== undefined ||
    (Array.isArray(incomplete) && incomplete.length > 0)
  );
}
