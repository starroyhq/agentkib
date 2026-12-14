import type { ConversationSessionSummary } from "./index";

type Continuation = NonNullable<ConversationSessionSummary["continuation"]>;
type ExternalTurn = NonNullable<ConversationSessionSummary["externalTurn"]>;
type CatalogPatchRow = Omit<ConversationSessionSummary, "readState" | "pendingInteraction">;

// Local replay metadata only. Folding a remove followed by an upsert must not
// turn it into an in-place replacement of the row from a slow snapshot.
const afterRemoval = Symbol("afterRemoval");

interface CatalogUpdate {
  [afterRemoval]?: true;
  sessionId: string;
  workspaceId: string;
  activityVersion?: number;
  continuation?: Continuation | null;
  updatedAt?: string | null;
  externalTurn?: ExternalTurn | null;
  auxiliary?: boolean;
  title?: string | null;
  archived?: boolean;
  row?: CatalogPatchRow;
  removed?: true;
}

export interface ConversationCatalogPatch {
  updates: CatalogUpdate[];
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function continuationOf(value: unknown): Continuation | null | undefined {
  if (value === null) return null;
  if (!record(value) || typeof value.status !== "string") return;
  const { status, executionLocation, ownershipReason, reason, backgroundTasks } = value;
  return {
    status,
    ...(executionLocation === "agentkib" ||
    executionLocation === "terminal" ||
    executionLocation === "external" ||
    executionLocation === null
      ? { executionLocation }
      : {}),
    ...(typeof ownershipReason === "string" || ownershipReason === null ? { ownershipReason } : {}),
    ...(typeof reason === "string" || reason === null ? { reason } : {}),
    ...(typeof backgroundTasks === "number" &&
    Number.isSafeInteger(backgroundTasks) &&
    backgroundTasks >= 0
      ? { backgroundTasks }
      : {}),
  };
}

function externalTurnOf(value: unknown): ExternalTurn | null | undefined {
  if (value === null) return null;
  if (
    !record(value) ||
    value.status !== "running" ||
    !(typeof value.startedAt === "string" || value.startedAt === null)
  )
    return;
  const { status, startedAt, turnId } = value;
  return {
    status,
    startedAt,
    ...(typeof turnId === "string" || turnId === null ? { turnId } : {}),
  };
}

function nullableString(value: unknown): value is string | null {
  return typeof value === "string" || value === null;
}

function isActivityVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isOlderActivity(candidate: unknown, observed: unknown): boolean {
  return isActivityVersion(candidate) && isActivityVersion(observed) && candidate < observed;
}

function patchRowOf(
  value: unknown,
  sessionId: string,
  workspaceId: string,
  auxiliary: unknown,
): CatalogPatchRow | undefined {
  if (
    !record(value) ||
    value.id !== sessionId ||
    value.workspace_id !== workspaceId ||
    typeof value.agent !== "string" ||
    !value.agent ||
    typeof value.archived !== "boolean" ||
    typeof value.sidechain !== "boolean" ||
    ("activityVersion" in value && !isActivityVersion(value.activityVersion)) ||
    (value.availability !== "readable" && value.availability !== "metadata-only") ||
    (value.origin === "auxiliary") !== auxiliary
  )
    return;
  const {
    agent,
    archived,
    availability,
    sidechain,
    title,
    created_at,
    updated_at,
    origin,
    spawned_by_session_id,
    forked_from_session_id,
    git_branch,
    message_count,
    indexedSessionId,
    indexedSessionIds,
    pinned,
    pinningAvailable,
    projectAgent,
    orchestration,
    worktree,
    activityVersion,
  } = value;
  const continuation = continuationOf(value.continuation);
  const externalTurn = externalTurnOf(value.externalTurn);
  const delegation = record(orchestration) ? orchestrationField(orchestration) : undefined;
  const row = {
    id: sessionId,
    workspace_id: workspaceId,
    agent: agent as CatalogPatchRow["agent"],
    archived,
    availability,
    sidechain,
    ...(isActivityVersion(activityVersion) ? { activityVersion } : {}),
    ...(typeof title === "string" ? { title } : {}),
    ...(nullableString(created_at) ? { created_at } : {}),
    ...(typeof updated_at === "string" ? { updated_at } : {}),
    ...(origin === "interactive" ||
    origin === "auxiliary" ||
    origin === "execution" ||
    origin === "unknown"
      ? { origin }
      : {}),
    ...(nullableString(spawned_by_session_id) ? { spawned_by_session_id } : {}),
    ...(nullableString(forked_from_session_id) ? { forked_from_session_id } : {}),
    ...(nullableString(git_branch) ? { git_branch } : {}),
    ...(typeof message_count === "number" || message_count === null ? { message_count } : {}),
    ...(typeof indexedSessionId === "string" ? { indexedSessionId } : {}),
    ...(Array.isArray(indexedSessionIds) &&
    indexedSessionIds.every((id): id is string => typeof id === "string")
      ? { indexedSessionIds }
      : {}),
    ...(typeof pinned === "boolean" ? { pinned } : {}),
    ...(typeof pinningAvailable === "boolean" ? { pinningAvailable } : {}),
    ...(record(projectAgent) &&
    typeof projectAgent.lead === "boolean" &&
    typeof projectAgent.worker === "boolean"
      ? {
          projectAgent: {
            lead: projectAgent.lead,
            worker: projectAgent.worker,
            ...(projectAgent.workerServiceTiers === true ? { workerServiceTiers: true } : {}),
          },
        }
      : {}),
    ...(delegation ? { orchestration: delegation } : {}),
    ...(record(worktree) &&
    nullableString(worktree.repository_group_id) &&
    typeof worktree.name === "string" &&
    typeof worktree.path === "string" &&
    nullableString(worktree.branch) &&
    (worktree.status === "present" ||
      worktree.status === "deleted" ||
      worktree.status === "unknown")
      ? {
          worktree: {
            repository_group_id: worktree.repository_group_id,
            name: worktree.name,
            path: worktree.path,
            branch: worktree.branch,
            status: worktree.status,
          },
        }
      : {}),
    ...(continuation ? { continuation } : {}),
    ...(externalTurn !== undefined ? { externalTurn } : {}),
  } satisfies CatalogPatchRow;
  // Optional summary fields must also be reviewed when a full row replaces a cached row.
  return row satisfies Record<Exclude<keyof CatalogPatchRow, keyof typeof row>, never>;
}

function orchestrationField(value: Record<string, unknown>): CatalogPatchRow["orchestration"] {
  const {
    role,
    workers,
    paused,
    recovering,
    reason,
    reports,
    reportsUnavailable,
    requiresUser,
    leadId,
    name,
  } = value;
  if (role === "lead" && typeof workers === "number" && typeof paused === "boolean")
    return {
      role,
      workers,
      paused,
      ...(recovering === true ? { recovering } : {}),
      ...(nullableString(reason) ? { reason } : {}),
      ...(typeof reports === "number" ? { reports } : {}),
      ...(reportsUnavailable === true ? { reportsUnavailable } : {}),
      ...(requiresUser === true ? { requiresUser } : {}),
    };
  if (role === "worker" && typeof leadId === "string" && typeof name === "string")
    return { role, leadId, name, ...(requiresUser === true ? { requiresUser } : {}) };
}

export function conversationCatalogPatch(payload: unknown): ConversationCatalogPatch | undefined {
  if (!record(payload) || !record(payload.catalogPatch)) return;
  const { updates } = payload.catalogPatch;
  if (!Array.isArray(updates) || updates.length > 256) return;
  const verified: CatalogUpdate[] = [];
  for (const update of updates) {
    if (
      !record(update) ||
      typeof update.sessionId !== "string" ||
      typeof update.workspaceId !== "string"
    )
      return;
    const { sessionId, workspaceId, auxiliary, removed } = update;
    const continuation = continuationOf(update.continuation);
    const externalTurn = externalTurnOf(update.externalTurn);
    const updatedAt = nullableString(update.updatedAt) ? update.updatedAt : undefined;
    const title = nullableString(update.title) ? update.title : undefined;
    const archived = typeof update.archived === "boolean" ? update.archived : undefined;
    const activityVersion = isActivityVersion(update.activityVersion)
      ? update.activityVersion
      : undefined;
    const row = patchRowOf(update.row, sessionId, workspaceId, auxiliary);
    const fields = { activityVersion, continuation, externalTurn, updatedAt, title, archived };
    if (
      Object.entries(fields).some(([key, value]) => key in update && value === undefined) ||
      (activityVersion !== undefined &&
        (continuation === undefined || externalTurn === undefined)) ||
      ("row" in update && row === undefined) ||
      ("removed" in update && removed !== true) ||
      (removed === true &&
        (typeof auxiliary !== "boolean" ||
          row ||
          Object.values(fields).some((v) => v !== undefined))) ||
      (!row && !removed && Object.values(fields).every((value) => value === undefined))
    )
      return;
    verified.push({
      sessionId,
      workspaceId,
      ...(typeof auxiliary === "boolean" ? { auxiliary } : {}),
      ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)),
      ...(row ? { row } : {}),
      ...(removed === true ? { removed } : {}),
    });
  }
  return { updates: verified };
}

export interface CatalogActivityRow {
  id: string;
  workspace_id: string;
  agent?: string;
  origin?: string | null;
  updated_at?: string | null;
  activityVersion?: number;
  continuation?: Omit<Continuation, "executionLocation"> & { executionLocation?: string | null };
  externalTurn?: { status: string; startedAt?: string | null; turnId?: string | null } | null;
}

type CatalogRow = CatalogActivityRow & {
  title?: string | null;
  archived?: boolean;
};

// The version orders status samples. A scan can sample a newer status from an
// older index, and a timestamp-only patch need not carry a version at all.
function newerTime(observed: string | null | undefined, incoming: string | null | undefined) {
  if (!observed || observed === incoming) return incoming;
  const previous = Date.parse(observed);
  const next = Date.parse(incoming ?? "");
  return Number.isFinite(previous) && (!Number.isFinite(next) || previous > next)
    ? observed
    : incoming;
}

export function preserveNewerCatalogActivity<T extends CatalogActivityRow>(
  observed: T | undefined,
  row: T,
): T {
  if (
    !observed ||
    observed.id !== row.id ||
    observed.workspace_id !== row.workspace_id ||
    observed.agent !== row.agent ||
    (observed.origin === "auxiliary") !== (row.origin === "auxiliary")
  )
    return row;
  const updated_at = newerTime(observed.updated_at, row.updated_at);
  const current = updated_at === row.updated_at ? row : { ...row, updated_at };
  if (!isOlderActivity(row.activityVersion, observed.activityVersion)) return current;
  return {
    ...current,
    activityVersion: observed.activityVersion,
    continuation: observed.continuation,
    externalTurn: observed.externalTurn,
  };
}

function key(workspaceId: string, sessionId: string): string {
  return JSON.stringify([workspaceId, sessionId]);
}

function hasActivity(update: CatalogUpdate): boolean {
  return (
    update.activityVersion !== undefined ||
    update.continuation !== undefined ||
    update.externalTurn !== undefined
  );
}

function updateActivityVersion(update: CatalogUpdate): number | undefined {
  return hasActivity(update) ? update.activityVersion : update.row?.activityVersion;
}

function matchesRowClass(row: CatalogRow, update: CatalogUpdate) {
  return update.auxiliary === undefined || update.auxiliary === (row.origin === "auxiliary");
}

function coalesceCatalogUpdate(
  previous: CatalogUpdate | undefined,
  update: CatalogUpdate,
): CatalogUpdate {
  if (!previous || update.removed) return update;
  if (update.row && (previous.removed || previous[afterRemoval]))
    update = { ...update, [afterRemoval]: true };
  if (previous.removed) return update;
  if (previous.row && !update.row && !matchesRowClass(previous.row, update)) return previous;
  if (
    (previous.row && update.row && previous.row.agent !== update.row.agent) ||
    (previous.auxiliary !== undefined &&
      update.auxiliary !== undefined &&
      previous.auxiliary !== update.auxiliary)
  )
    return update;

  const combined = update.row ? { ...update } : { ...previous, ...update };
  if (update.row) {
    // Keep the timestamp inside the replacement so projectRow still gates it.
    const observed = newerTime(previous.row?.updated_at, previous.updatedAt);
    const updated_at = newerTime(observed, update.row.updated_at);
    if (updated_at && updated_at !== update.row.updated_at)
      combined.row = { ...update.row, updated_at };
  } else if (update.updatedAt !== undefined) {
    combined.updatedAt = newerTime(previous.updatedAt, update.updatedAt);
  }
  const previousVersion = updateActivityVersion(previous);
  if (isOlderActivity(updateActivityVersion(update), previousVersion)) {
    const { continuation: _continuation, externalTurn: _externalTurn, ...metadata } = combined;
    const activity = hasActivity(previous) ? previous : previous.row;
    return {
      ...metadata,
      activityVersion: previousVersion,
      continuation: activity?.continuation ?? null,
      externalTurn: activity?.externalTurn ?? null,
    };
  }
  if (!update.row && hasActivity(update) && update.activityVersion === undefined) {
    // Older hosts keep arrival ordering. Do not attach a previous stamp to this state.
    const { activityVersion: _activityVersion, ...unstamped } = combined;
    return unstamped;
  }
  return combined;
}

export function rememberConversationCatalogPatch(
  updates: Map<string, CatalogUpdate>,
  patch: ConversationCatalogPatch,
) {
  for (const update of patch.updates) {
    const id = key(update.workspaceId, update.sessionId);
    const previous = updates.get(id);
    if (!previous && updates.size >= 20_000) continue;
    if (previous?.removed && !update.row && !update.removed) continue;
    updates.set(id, coalesceCatalogUpdate(previous, update));
  }
}

function sameContinuation(before: CatalogRow["continuation"], after: CatalogRow["continuation"]) {
  return (
    before?.status === after?.status &&
    before?.executionLocation === after?.executionLocation &&
    before?.ownershipReason === after?.ownershipReason &&
    before?.reason === after?.reason &&
    before?.backgroundTasks === after?.backgroundTasks
  );
}

function sameExternalTurn(before: CatalogRow["externalTurn"], after: CatalogRow["externalTurn"]) {
  return (
    before?.status === after?.status &&
    before?.startedAt === after?.startedAt &&
    before?.turnId === after?.turnId
  );
}

export function needsCatalogPatchV2(patch: ConversationCatalogPatch): boolean {
  return patch.updates.some(
    ({ title, archived, row, removed }) =>
      title !== undefined || archived !== undefined || row !== undefined || removed === true,
  );
}

function applyFields<T extends CatalogRow>(session: T, update: CatalogUpdate): T {
  const appliesActivity =
    hasActivity(update) && !isOlderActivity(update.activityVersion, session.activityVersion);
  const activityVersion = appliesActivity ? update.activityVersion : session.activityVersion;
  const continuation =
    appliesActivity && update.continuation !== undefined
      ? (update.continuation ?? undefined)
      : session.continuation;
  const externalTurn =
    appliesActivity && update.externalTurn !== undefined
      ? update.externalTurn
      : session.externalTurn;
  const updated_at =
    update.updatedAt === undefined
      ? session.updated_at
      : (newerTime(session.updated_at, update.updatedAt) ?? undefined);
  const title = update.title !== undefined ? (update.title ?? undefined) : session.title;
  const archived = update.archived ?? session.archived;
  if (
    session.activityVersion === activityVersion &&
    sameContinuation(session.continuation, continuation) &&
    sameExternalTurn(session.externalTurn, externalTurn) &&
    session.updated_at === updated_at &&
    session.title === title &&
    session.archived === archived
  )
    return session;
  return {
    ...session,
    ...(activityVersion !== undefined || session.activityVersion !== undefined
      ? { activityVersion }
      : {}),
    continuation,
    externalTurn,
    updated_at,
    title,
    archived,
  };
}

/** Only an authoritative row may add a session, after the caller verifies its workspace scope. */
export function applyConversationCatalogPatch<T extends CatalogRow>(
  sessions: T[],
  patch: ConversationCatalogPatch,
  projectRow?: (row: CatalogPatchRow, previous?: T) => T | undefined,
): T[] {
  if (!patch.updates.length) return sessions;
  const updates = new Map<string, CatalogUpdate>();
  rememberConversationCatalogPatch(updates, patch);
  let changed = false;
  const next: T[] = [];
  for (const session of sessions) {
    const id = key(session.workspace_id, session.id);
    const update = updates.get(id);
    if (!update) {
      next.push(session);
      continue;
    }
    if (update[afterRemoval]) {
      // Leave the upsert for the scoped insertion pass, with no previous row.
      changed = true;
      continue;
    }
    updates.delete(id);
    if (update.removed) {
      changed = true;
      continue;
    }
    const replacement = update.row ? projectRow?.(update.row, session) : undefined;
    const current = replacement ? preserveNewerCatalogActivity(session, replacement) : session;
    const patched = matchesRowClass(current, update) ? applyFields(current, update) : current;
    changed ||= patched !== session;
    next.push(patched);
  }
  if (projectRow) {
    for (const update of updates.values()) {
      if (!update.row) continue;
      const row = projectRow(update.row);
      if (row) {
        changed = true;
        next.push(applyFields(row, update));
      }
    }
  }
  return changed ? next : sessions;
}
