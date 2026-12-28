import { setImmediate as nextIoTurn } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
  REMOTE_ERROR_CODES,
  type CatalogScopeProof,
  type ScopeStamp,
} from "@agentkib/runtime-protocol";
import { z } from "zod";
import {
  catalogReadCaller,
  finishCatalogReadStage,
  recordCatalogInvalidation,
  recordCatalogRead,
  startCatalogReadStage,
} from "./catalog-read-trace";
import type { CatalogReadCaller } from "./catalog-read-trace";
import { parameters } from "./rpc";
import { catalogAliasOwners, indexedSessionAliases } from "./sessions/catalog-aliases";
import {
  CATALOG_LEAD_SUMMARIES,
  type CatalogLeadSummaries,
} from "./sessions/catalog-lead-summaries";
import { recentCatalogRows } from "./sessions/catalog-window";

const CATALOG_SETTLE_MS = 2_500;
const CATALOG_ACTIVITY_WINDOW_MS = 100;
const CATALOG_PROJECTION_LIFETIME_MS = 15_000;
const MAX_CATALOG_UPDATES = 256;
// Keep a broad change below the stream's 2 MiB replay limit, including the event envelope.
const MAX_CATALOG_PATCH_BYTES = 2 * 1024 * 1024 - 1024;
const CATALOG_MUTATIONS = new Set([
  "create",
  "provider-create",
  "dsh-create",
  "devin-create",
  "archive",
  "unarchive",
  "rename",
  "delete",
  "fork",
]);
export const CATALOG_RECONCILE_MS = 15_000;
export const CATALOG_DOMAIN = { domains: ["catalog"] };

type RecordValue = Record<string, unknown>;
type ExternalTurn = { status: "running"; startedAt: string | null; turnId?: string | null };
type CatalogFields = {
  continuation?: RecordValue | null;
  updatedAt?: string | null;
  externalTurn?: ExternalTurn | null;
  title?: string | null;
  archived?: boolean;
  activityVersion?: number;
};
type CatalogUpdate = {
  sessionId: string;
  workspaceId: string;
  auxiliary: boolean;
} & CatalogFields & { row?: RecordValue; removed?: true };
type CatalogPayload = typeof CATALOG_DOMAIN & { catalogPatch?: { updates: CatalogUpdate[] } };
export type CatalogContinuationUpdate = CatalogUpdate & {
  continuation: RecordValue;
  activityVersion: number;
  agent: unknown;
};
export type SessionCatalogChange = {
  live: RecordValue;
  payload?: CatalogPayload;
  continuations: CatalogContinuationUpdate[];
};

let activityVersion = 0;
/** Order observations at collection, regardless of when their directory read finishes. */
export function nextCatalogActivityVersion() {
  const sampled = Math.floor((performance.timeOrigin + performance.now()) * 1000);
  return (activityVersion = Math.max(activityVersion + 1, sampled));
}

function activityVersionOf(row: RecordValue): number | undefined {
  return typeof row.activityVersion === "number" ? row.activityVersion : undefined;
}

export function catalogRequestParams(params: RecordValue) {
  const assignmentScopeCheck =
    params.operation === "catalog" && params.assignmentScopeCheck === true;
  if (
    params.operation !== "catalog" ||
    (params.readerScope === undefined &&
      !assignmentScopeCheck &&
      params.catalogCaller === undefined)
  )
    return { params, assignmentScopeCheck, readerScope: undefined, caller: undefined };
  const readerScope =
    params.readerScope === undefined
      ? undefined
      : parameters(z.object({ readerScope: z.string().min(1).max(512) }), params).readerScope;
  const {
    readerScope: _scope,
    assignmentScopeCheck: _assignment,
    catalogCaller,
    ...unscoped
  } = params;
  return {
    params: unscoped,
    assignmentScopeCheck,
    readerScope,
    caller: catalogReadCaller(catalogCaller),
  };
}

interface CatalogReadVersion {
  activity: number;
  revision: number;
  scope?: ScopeStamp;
  index?: bigint | string;
}

interface CatalogReadOptions {
  fresh?: boolean;
  display?: boolean;
  caller?: CatalogReadCaller;
}

interface CatalogProjectionOptions {
  catalogDisplay?: true;
  catalogProof?: true;
}

/** Reuse a completed projection only for display. Admission still takes a current read. */
export class SessionCatalogRead {
  #generation = 0;
  #revision = 0;
  #activity = 0;
  #projectionEpoch = 0;
  #completed?: { version: CatalogReadVersion; value: unknown; at: number };
  #flight?: {
    generation: number;
    version: CatalogReadVersion;
    continuations: Map<string, CatalogContinuationUpdate>;
    promise: Promise<unknown>;
  };

  constructor(
    private readonly scopeStamp?: () => ScopeStamp,
    private readonly indexGeneration?: () => bigint | string | undefined,
  ) {}

  #version(): CatalogReadVersion {
    return {
      activity: this.#activity,
      revision: this.#revision,
      scope: this.scopeStamp?.(),
      index: this.indexGeneration?.(),
    };
  }

  revision(): number {
    return this.#revision;
  }

  activityRevision = () => this.#activity;

  invalidate(activity = false) {
    if (activity) this.#activity += 1;
    this.#generation += 1;
    this.#revision += 1;
    this.#invalidateProjection();
  }

  #invalidateProjection() {
    this.#completed = undefined;
    this.#projectionEpoch++;
  }

  continuationChanged(updates: readonly CatalogContinuationUpdate[] | null, scope?: ScopeStamp) {
    if (!updates) return this.#invalidateProjection();
    const version = this.#version();
    const completed = this.#completed;
    if (
      completed &&
      isDeepStrictEqual(completed.version, version) &&
      isDeepStrictEqual(version.scope, scope)
    ) {
      const changes = new Map(updates.map((update) => [update.sessionId, update]));
      completed.value = applyCatalogContinuations(completed.value, changes);
    }
    const flight = this.#flight;
    if (
      !flight ||
      !isDeepStrictEqual(flight.version, version) ||
      !isDeepStrictEqual(version.scope, scope)
    )
      return;
    for (const update of updates) {
      const prior = flight.continuations.get(update.sessionId);
      if (prior && prior.activityVersion >= update.activityVersion) continue;
      if (!prior && flight.continuations.size >= MAX_CATALOG_UPDATES) {
        // Bound the overlay. A later reader can take a fresh projection after this flight.
        this.#generation += 1;
        this.#invalidateProjection();
        return;
      }
      flight.continuations.set(update.sessionId, update);
    }
  }

  readProjection(
    read: () => Promise<unknown>,
    options: CatalogProjectionOptions & {
      assignmentScopeCheck: boolean;
      readerScope?: string;
      caller?: CatalogReadCaller;
    },
    projectReadState: (rows: unknown[], readerScope: string) => unknown[],
  ): Promise<unknown> {
    const {
      assignmentScopeCheck: fresh,
      catalogDisplay: display,
      catalogProof,
      readerScope,
      caller,
    } = options;
    const requiresScope = catalogProof && !fresh;
    const scopeAtStart = requiresScope ? this.scopeStamp?.() : undefined;
    const confirmScope = () => {
      if (requiresScope && (!scopeAtStart || !isDeepStrictEqual(scopeAtStart, this.scopeStamp?.())))
        throw new Error(REMOTE_ERROR_CODES.catalogStaleDetail);
      return scopeAtStart;
    };
    return this.read(read, { fresh, display, caller }).then(
      (value) => {
        let result = value;
        if (readerScope && isCatalogRecord(value) && Array.isArray(value.sessions)) {
          const startedAt = startCatalogReadStage();
          result = { ...value, sessions: projectReadState(value.sessions, readerScope) };
          finishCatalogReadStage("projection", startedAt);
        }
        // The shared projection also serves scope checks, admission and task summaries.
        // Only the directory and its reconciliation stream use a recent window.
        if (
          !fresh &&
          (display || caller === "stream-reconcile") &&
          isCatalogRecord(result) &&
          Array.isArray(result.sessions)
        )
          result = { ...result, sessions: recentCatalogRows(result.sessions) };
        const scope = confirmScope();
        let leadSummaries: CatalogLeadSummaries | undefined;
        if (isCatalogRecord(result) && CATALOG_LEAD_SUMMARIES in result) {
          const { [CATALOG_LEAD_SUMMARIES]: summaries, ...catalog } = result as typeof result & {
            [CATALOG_LEAD_SUMMARIES]?: CatalogLeadSummaries;
          };
          leadSummaries = summaries;
          result = catalog;
        }
        return scope
          ? ({
              result,
              scope,
              ...(leadSummaries && { leadSummaries }),
            } satisfies CatalogScopeProof & { leadSummaries?: CatalogLeadSummaries })
          : result;
      },
      (error: unknown) => {
        confirmScope();
        throw error;
      },
    );
  }

  read<T>(read: () => Promise<T>, options: CatalogReadOptions = {}): Promise<T> {
    recordCatalogRead(options.caller ?? (options.fresh ? "scope-fallback" : "ui-refresh"));
    // A new scope check needs a fresh projection, but does not change the underlying catalog.
    if (options.fresh) this.#generation += 1;
    return this.#read(read, options);
  }

  #read<T>(read: () => Promise<T>, options: CatalogReadOptions): Promise<T> {
    const version = this.#version();
    const completed = this.#completed;
    if (
      options.display &&
      !options.fresh &&
      completed &&
      performance.now() - completed.at < CATALOG_PROJECTION_LIFETIME_MS &&
      isDeepStrictEqual(completed.version, version)
    )
      return Promise.resolve(completed.value as T);
    let flight = this.#flight;
    if (
      flight &&
      (flight.generation !== this.#generation || !isDeepStrictEqual(flight.version, version))
    ) {
      const again = () => this.#read(read, options);
      return flight.promise.then(again, again);
    }
    if (!flight) {
      const generation = this.#generation;
      const projectionEpoch = this.#projectionEpoch;
      const continuations = new Map<string, CatalogContinuationUpdate>();
      const started = {
        generation,
        version,
        continuations,
        // Let already scheduled session reads and their scope checks run
        // before starting a full display projection on the same event loop.
        promise: (options.display || options.caller === "stream-reconcile"
          ? nextIoTurn()
          : Promise.resolve()
        )
          .then(read)
          .then((value) => {
            if (version.activity !== this.#activity)
              throw new Error(REMOTE_ERROR_CODES.catalogStaleDetail);
            if (!isDeepStrictEqual(version, this.#version())) return value;
            const projected = continuations.size
              ? applyCatalogContinuations(value, continuations)
              : value;
            if (
              this.#generation === generation &&
              this.#projectionEpoch === projectionEpoch &&
              isCatalogRecord(projected) &&
              Array.isArray(projected.sessions)
            )
              this.#completed = { version, value: projected, at: performance.now() };
            return projected;
          }),
      };
      this.#flight = flight = started;
      const release = () => {
        if (this.#flight === started) this.#flight = undefined;
      };
      void started.promise.then(release, release);
    }
    const result = flight.promise as Promise<T>;
    if (!options.fresh) return result;
    return result.then((value) => {
      if (!isDeepStrictEqual(version, this.#version()))
        throw new Error(REMOTE_ERROR_CODES.catalogStaleDetail);
      return value;
    });
  }
}

export function isCatalogRecord(value: unknown): value is RecordValue {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function sameContinuationRow(row: RecordValue, update: CatalogContinuationUpdate) {
  return (
    row.agent === update.agent &&
    row.workspace_id === update.workspaceId &&
    (row.origin === "auxiliary") === update.auxiliary &&
    !row.externalTurn
  );
}

function applyCatalogContinuations<T>(
  value: T,
  updates: ReadonlyMap<string, CatalogContinuationUpdate>,
): T {
  if (!isCatalogRecord(value) || !Array.isArray(value.sessions)) return value;
  const rows = new Map<string, number>();
  const ambiguous = new Set<string>();
  const original = value.sessions;
  for (const [index, row] of original.entries()) {
    if (!isCatalogRecord(row) || typeof row.id !== "string" || !updates.has(row.id)) continue;
    if (rows.has(row.id)) ambiguous.add(row.id);
    rows.set(row.id, index);
  }
  let sessions: RecordValue[] | undefined;
  for (const [id, update] of updates) {
    const index = rows.get(id);
    if (index === undefined || ambiguous.has(id)) continue;
    const row = original[index];
    const version = activityVersionOf(row);
    if (
      version === undefined ||
      version >= update.activityVersion ||
      !sameContinuationRow(row, update)
    )
      continue;
    sessions ??= original.slice();
    sessions[index] = {
      ...row,
      continuation: update.continuation,
      activityVersion: update.activityVersion,
    };
  }
  return sessions ? { ...value, sessions } : value;
}

export function afterCatalogMutation(
  operation: unknown,
  response: unknown,
  host: boolean,
  changed: () => void,
): unknown {
  if (typeof operation !== "string" || !CATALOG_MUTATIONS.has(operation)) return response;
  return Promise.resolve(response).then((result) => {
    const control = !host && isCatalogRecord(result) ? result.result : result;
    if (
      !isCatalogRecord(control) ||
      (control.accepted !== false && control.controlOutcome !== "not-dispatched")
    )
      changed();
    return result;
  });
}

function code(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-z0-9-]{0,127}$/.test(value);
}

function hasCatalogAssignment(row: RecordValue): boolean {
  return (
    row.orchestrationDeleteProtected === true ||
    (isCatalogRecord(row.orchestration) && row.orchestration.role === "worker")
  );
}

function rowUpdate<T extends Omit<CatalogUpdate, "sessionId" | "workspaceId" | "auxiliary">>(
  row: RecordValue,
  fields: T,
) {
  if (typeof row.id !== "string" || typeof row.workspace_id !== "string") return;
  return {
    sessionId: row.id,
    workspaceId: row.workspace_id,
    auxiliary: row.origin === "auxiliary",
    ...fields,
  };
}

function continuationOf(live: RecordValue): RecordValue | undefined {
  const { status, ownershipReason, reason, backgroundTasks } = live;
  const executionLocation =
    live.executionLocation === null &&
    isCatalogRecord(live.execution) &&
    live.execution.owner === "agentkib"
      ? "agentkib"
      : live.executionLocation;
  if (!code(status)) return;
  const location =
    executionLocation === "agentkib" ||
    executionLocation === "terminal" ||
    executionLocation === "external" ||
    executionLocation === null;
  const taskCount = Array.isArray(backgroundTasks) ? backgroundTasks.length : backgroundTasks;
  return {
    status: status === "waiting-approval" ? "awaiting-approval" : status,
    ...(location ? { executionLocation } : {}),
    ...(code(ownershipReason) || ownershipReason === null ? { ownershipReason } : {}),
    ...(code(reason) || reason === null ? { reason } : {}),
    ...(typeof taskCount === "number" && Number.isSafeInteger(taskCount) && taskCount > 0
      ? { backgroundTasks: taskCount }
      : {}),
  };
}

function date(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && Number.isFinite(Date.parse(value)));
}

function externalTurnOf(value: unknown): ExternalTurn | null | undefined {
  if (value == null) return null;
  if (!isCatalogRecord(value) || value.status !== "running" || !date(value.startedAt)) return;
  const { startedAt, turnId } = value;
  if (turnId != null && (typeof turnId !== "string" || !/^[\w.:-]{1,256}$/.test(turnId))) return;
  return { status: "running", startedAt, ...(turnId === undefined ? {} : { turnId }) };
}

function changedFields(before: RecordValue, after: RecordValue): CatalogFields | undefined {
  const separate = ({
    continuation,
    externalTurn,
    updated_at,
    title,
    archived,
    activityVersion,
    ...metadata
  }: RecordValue) => ({
    continuation,
    externalTurn,
    updated_at,
    title,
    archived,
    activityVersion,
    metadata,
  });
  const previous = separate(before);
  const current = separate(after);
  if (!isDeepStrictEqual(previous.metadata, current.metadata)) return;
  const fields: CatalogFields = {};
  if (!isDeepStrictEqual(previous.continuation, current.continuation)) {
    if (current.continuation == null) fields.continuation = null;
    else {
      const observed =
        isCatalogRecord(current.continuation) && continuationOf(current.continuation);
      if (!observed) return;
      fields.continuation = observed;
    }
  }
  if (!isDeepStrictEqual(previous.externalTurn, current.externalTurn)) {
    const observed = externalTurnOf(current.externalTurn);
    if (observed === undefined) return;
    fields.externalTurn = observed;
  }
  if (previous.updated_at !== current.updated_at) {
    const timestamp = current.updated_at ?? null;
    if (!date(timestamp)) return;
    fields.updatedAt = timestamp;
  }
  if (previous.title !== current.title) {
    if (current.title != null && typeof current.title !== "string") return;
    fields.title = current.title ?? null;
  }
  if (previous.archived !== current.archived) {
    if (typeof current.archived !== "boolean") return;
    fields.archived = current.archived;
  }
  const sampled = activityVersionOf(after);
  if (
    sampled !== undefined &&
    (fields.continuation !== undefined || fields.externalTurn !== undefined)
  ) {
    fields.activityVersion = sampled;
    fields.continuation =
      (isCatalogRecord(current.continuation) && continuationOf(current.continuation)) || null;
    fields.externalTurn = externalTurnOf(current.externalTurn) ?? null;
  }
  return fields;
}

function patch(updates: CatalogUpdate[]): CatalogPayload {
  const payload = { ...CATALOG_DOMAIN, catalogPatch: { updates } };
  return Buffer.byteLength(JSON.stringify(payload)) <= MAX_CATALOG_PATCH_BYTES
    ? payload
    : patchLimit();
}

function patchLimit(): typeof CATALOG_DOMAIN {
  recordCatalogInvalidation("patch-limit", "full");
  return CATALOG_DOMAIN;
}

/** Known runtime states change only their existing row. Discovery and scoped fields still reconcile. */
export class SessionCatalogStream {
  #rows = new Map<string, number>();
  #updates = new Map<string, CatalogContinuationUpdate>();
  #fast = new Map<string, CatalogContinuationUpdate>();
  #nextFastAt = 0;
  #reconcile?: "refresh" | "reconcile";
  #readStateChanged = false;
  #dueAt = Infinity;
  #scope?: ScopeStamp;
  #reading?: {
    scope?: ScopeStamp;
    started: number;
  };

  constructor(
    live: RecordValue,
    scope?: ScopeStamp,
    private readonly onActivityReconcile?: () => void,
  ) {
    this.#scope = scope;
    this.index(live);
  }

  index(live: RecordValue) {
    this.#rows.clear();
    if (!Array.isArray(live.sessions)) return;
    const ambiguous = new Set<string>();
    for (const [index, row] of live.sessions.entries()) {
      if (!isCatalogRecord(row) || typeof row.id !== "string") continue;
      if (this.#rows.has(row.id)) ambiguous.add(row.id);
      this.#rows.set(row.id, index);
    }
    for (const id of ambiguous) this.#rows.delete(id);
  }

  beginRead(scope?: ScopeStamp) {
    this.#reading = { scope, started: nextCatalogActivityVersion() };
  }

  cancelRead() {
    this.#reading = undefined;
  }

  /** Keep newer status patches without replacing metadata or the new row's scope. */
  finishRead(
    live: RecordValue,
    previous: RecordValue,
    scope?: ScopeStamp,
  ): RecordValue | undefined {
    const reading = this.#reading;
    if (!reading || !isDeepStrictEqual(reading.scope, scope)) return;
    if (!isDeepStrictEqual(this.#scope, scope)) this.#fast.clear();
    this.#scope = scope;
    if (!Array.isArray(live.sessions) || !Array.isArray(previous.sessions)) return live;
    const priorRows = previous.sessions;
    let needsFreshRead = false;
    const sessions = live.sessions.map((row) => {
      if (!isCatalogRecord(row) || typeof row.id !== "string" || row.externalTurn) return row;
      const index = this.#rows.get(row.id);
      const prior = index === undefined ? undefined : priorRows[index];
      if (
        !isCatalogRecord(prior) ||
        prior.externalTurn ||
        row.agent !== prior.agent ||
        row.workspace_id !== prior.workspace_id ||
        (row.origin === "auxiliary") !== (prior.origin === "auxiliary")
      )
        return row;
      const priorVersion = activityVersionOf(prior);
      if (priorVersion === undefined) return row;
      const readVersion = activityVersionOf(row);
      if (readVersion === undefined) {
        needsFreshRead ||=
          priorVersion > reading.started &&
          !isDeepStrictEqual(row.continuation, prior.continuation);
        return row;
      }
      if (readVersion >= priorVersion) return row;
      return { ...row, continuation: prior.continuation, activityVersion: priorVersion };
    });
    if (needsFreshRead) return;
    return { ...live, sessions };
  }

  invalidate(dueAt = Date.now() + CATALOG_SETTLE_MS, full: boolean | "read-state" = true) {
    this.#dueAt = Math.min(this.#dueAt, dueAt);
    // Read state is projected separately for each reader. Keep pending row patches.
    if (full === "read-state") {
      this.#readStateChanged = true;
      return;
    }
    if (full || !this.#reconcile) this.#reconcile = full ? "refresh" : "reconcile";
    this.#updates.clear();
  }

  #reconcileActivity(full = false) {
    this.onActivityReconcile?.();
    this.invalidate(undefined, full);
  }

  update(
    live: RecordValue,
    sessionId: string,
    observed: RecordValue,
    scope?: ScopeStamp,
  ): SessionCatalogChange | undefined {
    if (!Array.isArray(live.sessions)) return;
    const index = this.#rows.get(sessionId);
    // New / hidden sessions wait for discovery; a live event is not catalog admission.
    if (index === undefined) return;
    const row = live.sessions[index] as RecordValue;
    const continuation = continuationOf(observed);
    if (!continuation) return;
    if (!isDeepStrictEqual(this.#scope, scope)) {
      this.#fast.clear();
      this.#reconcileActivity();
      return;
    }
    if (typeof observed.workspaceId === "string" && observed.workspaceId !== row.workspace_id) {
      this.#fast.delete(sessionId);
      this.#reconcileActivity();
      return;
    }
    const current = isCatalogRecord(row.continuation) ? row.continuation.status : undefined;
    const pending = this.#fast.get(sessionId);
    if (
      !row.externalTurn &&
      observed.workspaceId === row.workspace_id &&
      (pending || current !== continuation.status)
    ) {
      if (isDeepStrictEqual(pending?.continuation, continuation)) return;
      if (!pending && this.#fast.size >= MAX_CATALOG_UPDATES) {
        this.#reconcileActivity();
        return;
      }
      const update = rowUpdate(row, {
        continuation,
        activityVersion: nextCatalogActivityVersion(),
        agent: row.agent,
      });
      if (!update) return;
      this.#fast.set(sessionId, update);
      this.#updates.delete(sessionId);
      if (!this.#reconcile && !this.#updates.size) this.#dueAt = Infinity;
      return this.takeFast(live, Date.now(), scope);
    }
    if (this.#reconcile) return;
    const previous = this.#updates.get(sessionId)?.continuation ?? row.continuation;
    if (isDeepStrictEqual(previous, continuation)) return;
    // External activity also carries a verified native turn identity. Reconcile
    // before replacing it with a different owner or dropping the external turn.
    if (row.externalTurn) {
      recordCatalogInvalidation("session-publish", "reconcile");
      this.#reconcileActivity();
      return;
    }
    if (!this.#updates.has(sessionId) && this.#updates.size >= MAX_CATALOG_UPDATES) {
      recordCatalogInvalidation("patch-limit", "full");
      this.#reconcileActivity(true);
      return;
    }
    if (isDeepStrictEqual(row.continuation, continuation)) this.#updates.delete(sessionId);
    else {
      const update = rowUpdate(row, {
        continuation,
        activityVersion: nextCatalogActivityVersion(),
        agent: row.agent,
      });
      if (update) this.#updates.set(sessionId, update);
    }
    this.#dueAt = this.#updates.size
      ? Math.min(this.#dueAt, Date.now() + CATALOG_SETTLE_MS)
      : Infinity;
  }

  get fastDueAt() {
    if (this.#fast.size) return this.#nextFastAt;
  }

  takeFast(live: RecordValue, now: number, scope?: ScopeStamp): SessionCatalogChange | undefined {
    if (!this.#fast.size || now < this.#nextFastAt) return;
    if (!isDeepStrictEqual(this.#scope, scope)) {
      this.#fast.clear();
      this.invalidate(now, false);
      return;
    }
    this.#nextFastAt = now + CATALOG_ACTIVITY_WINDOW_MS;
    return this.#takeUpdates(live, this.#fast);
  }

  take(
    live: RecordValue,
    now: number,
    scope?: ScopeStamp,
  ): "refresh" | "reconcile" | SessionCatalogChange | undefined {
    if (now < this.#dueAt) return;
    if (!isDeepStrictEqual(this.#scope, scope)) this.invalidate(now, false);
    this.#dueAt = Infinity;
    const readStateChanged = this.#readStateChanged;
    this.#readStateChanged = false;
    if (this.#reconcile) {
      const reconcile = this.#reconcile;
      this.#reconcile = undefined;
      return readStateChanged ? "refresh" : reconcile;
    }
    const updates = this.#takeUpdates(live, this.#updates);
    if (readStateChanged)
      return {
        live: updates?.live ?? live,
        payload: CATALOG_DOMAIN,
        continuations: updates?.continuations ?? [],
      };
    return updates;
  }

  #takeUpdates(live: RecordValue, pending: Map<string, CatalogContinuationUpdate>) {
    const current = Array.isArray(live.sessions) ? live.sessions : [];
    let sessions: RecordValue[] | undefined;
    const updates: CatalogUpdate[] = [];
    const continuations: CatalogContinuationUpdate[] = [];
    for (const update of pending.values()) {
      const index = this.#rows.get(update.sessionId);
      if (index === undefined) continue;
      const row = current[index];
      if (
        !sameContinuationRow(row, update) ||
        (activityVersionOf(row) ?? 0) >= update.activityVersion
      )
        continue;
      sessions ??= current.slice();
      sessions[index] = {
        ...row,
        continuation: update.continuation,
        activityVersion: update.activityVersion,
      };
      continuations.push(update);
      if (isDeepStrictEqual(row.continuation, update.continuation)) continue;
      const { agent: _agent, ...publicUpdate } = update;
      updates.push({ ...publicUpdate, externalTurn: null });
    }
    pending.clear();
    if (sessions)
      return {
        live: { ...live, sessions },
        payload: updates.length ? patch(updates) : undefined,
        continuations,
      };
  }

  reconcile(previous: RecordValue, live: RecordValue, full: boolean): CatalogPayload | undefined {
    this.index(live);
    if (full) return CATALOG_DOMAIN;
    if (isDeepStrictEqual(previous, live)) return;
    const { sessions: before, ...beforeMetadata } = previous;
    const { sessions: after, ...afterMetadata } = live;
    if (
      !Array.isArray(before) ||
      !Array.isArray(after) ||
      !isDeepStrictEqual(beforeMetadata, afterMetadata)
    )
      return CATALOG_DOMAIN;
    const byId = new Map<string, RecordValue>();
    for (const row of before) {
      if (!isCatalogRecord(row) || typeof row.id !== "string" || byId.has(row.id))
        return CATALOG_DOMAIN;
      byId.set(row.id, row);
    }
    const updates: CatalogUpdate[] = [];
    const seen = new Set<string>();
    for (const row of after) {
      if (!isCatalogRecord(row) || typeof row.id !== "string" || seen.has(row.id))
        return CATALOG_DOMAIN;
      seen.add(row.id);
      const prior = byId.get(row.id);
      byId.delete(row.id);
      if (prior && isDeepStrictEqual(prior, row)) continue;
      if (row.orchestrationDeleteProtected === true && prior?.orchestrationDeleteProtected !== true)
        return CATALOG_DOMAIN;
      if (prior && (prior.origin === "auxiliary") !== (row.origin === "auxiliary"))
        return CATALOG_DOMAIN;
      if (
        prior &&
        hasCatalogAssignment(prior) &&
        (prior.workspace_id !== row.workspace_id || !hasCatalogAssignment(row))
      )
        return CATALOG_DOMAIN;
      if (prior && prior.workspace_id !== row.workspace_id) {
        const previous = rowUpdate(prior, { removed: true } as const);
        if (!previous) return CATALOG_DOMAIN;
        updates.push(previous);
      }
      const fields =
        prior && prior.workspace_id === row.workspace_id ? changedFields(prior, row) : undefined;
      if (fields && !Object.keys(fields).length) continue;
      const update = rowUpdate(row, fields ?? { row });
      if (!update) return CATALOG_DOMAIN;
      updates.push(update);
      if (updates.length > MAX_CATALOG_UPDATES) return patchLimit();
    }
    for (const row of byId.values()) {
      // A removed Worker can alter a scoped lead summary even if the global lead row is unchanged.
      if (hasCatalogAssignment(row)) return CATALOG_DOMAIN;
      // Omitted rows in an incomplete projection cannot prove deletion.
      if (
        live.complete === false &&
        (!Array.isArray(live.incompleteSources) ||
          !live.incompleteSources.length ||
          live.incompleteSources.some(
            (scope: unknown) =>
              isCatalogRecord(scope) &&
              scope.workspaceId === row.workspace_id &&
              scope.agent === row.agent,
          ))
      )
        return CATALOG_DOMAIN;
      const update = rowUpdate(row, { removed: true } as const);
      if (!update) return CATALOG_DOMAIN;
      if (updates.length === MAX_CATALOG_UPDATES) return patchLimit();
      updates.push(update);
    }
    // A hidden row can change the display identity of an unchanged visible row.
    // Re-read the catalog in that case; a row delta cannot carry that correction.
    if (updates.some(({ row, removed }) => row || removed)) {
      const aliases = catalogAliasOwners(after);
      if (!isDeepStrictEqual(aliases, catalogAliasOwners(before))) return CATALOG_DOMAIN;
      if (
        updates.some(
          ({ row, sessionId }) =>
            row && indexedSessionAliases(row).some((alias) => aliases.get(alias) !== sessionId),
        )
      )
        return CATALOG_DOMAIN;
    }
    if (updates.length) return patch(updates);
  }
}
