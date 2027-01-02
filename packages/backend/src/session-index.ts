import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  catalogSourceRetry,
  isCatalogSourceReason,
  REMOTE_ERROR_CODES,
  sessionCollection,
} from "@agentkib/runtime-protocol";
import { SessionStore } from "./session-store";
import {
  SESSION_AGENTS,
  type NativeListing,
  type SessionReaders,
  type SessionAgent,
} from "./session-readers";
import { parameters } from "./rpc";
import {
  ANTIGRAVITY_ACP_DISABLED,
  canRetrySessionSource,
  parseSessionSourceReasons,
  projectIncompleteSessionSources,
  sessionSourceReasonPattern,
} from "./session-source-reasons";
import { BackendTaskError } from "./task-executor";
import { applyNativeCatalogListing } from "./session-catalog-index";
import type { CatalogObservationResult } from "./sessions/history-provider";
import {
  catalogWatchSources,
  SessionCatalogWatch,
  type CatalogSourceChange,
} from "./session-catalog-watch";

interface ScanPass {
  agents: Set<SessionAgent>;
  forced: Set<SessionAgent>;
  classificationOnly: boolean;
}
interface Refresh {
  epoch: bigint;
  active: ScanPass;
  started: boolean;
  next?: ScanPass;
  remaining?: Set<SessionAgent>;
  promise: Promise<ReturnType<SessionStore["list"]>>;
}

const CATALOG_SWEEP_INTERVAL_MS = 5_000;
const SOURCE_RETRY_MAX_MS = 60_000;
const AUTOMATIC_SOURCE_RETRY_AGENTS = new Set<SessionAgent>(["opencode"]);
const MAX_REPORTED_RECORD_ISSUES = 2048;
const nativeRecordIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PARTIAL_SOURCE_DETAIL =
  "Some conversation sources could not be read; previous records were retained";

type IndexStatus = ReturnType<SessionStore["status"]>[number];
type SourceAttempt =
  | NonNullable<NativeListing["sourceState"]>
  | "read-failed"
  | "increment-unscanned";
function deferredScan(attempt: SourceAttempt | undefined) {
  return attempt === "writer-deferred" || attempt === "increment-unscanned";
}
type CatalogSource = {
  workspaceId: string;
  agent: SessionAgent;
  complete: boolean;
  reasons?: string[];
  deferredWithCoverage?: true;
};

function scanPass(agents: readonly SessionAgent[], mode: "ordinary" | "force" | "classification") {
  return {
    agents: new Set(agents),
    forced: new Set(mode === "force" ? agents : []),
    classificationOnly: mode === "classification",
  } satisfies ScanPass;
}

function coversScanPass(active: ScanPass, requested: ScanPass): boolean {
  return (
    (!active.classificationOnly || requested.classificationOnly) &&
    [...requested.agents].every((agent) => active.agents.has(agent)) &&
    [...requested.forced].every((agent) => active.forced.has(agent))
  );
}

function includeScanPass(target: ScanPass, requested: ScanPass): void {
  for (const agent of requested.agents) target.agents.add(agent);
  for (const agent of requested.forced) target.forced.add(agent);
  target.classificationOnly &&= requested.classificationOnly;
}

function sourceIssues(status: IndexStatus | undefined): string[] {
  const detail = status?.error_detail ?? null;
  if (detail === PARTIAL_SOURCE_DETAIL) return [REMOTE_ERROR_CODES.sourcePartial];
  const reasons = parseSessionSourceReasons(detail);
  if (reasons.length) return reasons.filter((reason) => reason !== ANTIGRAVITY_ACP_DISABLED);
  if (status?.error_key) return [REMOTE_ERROR_CODES.sourceUnavailable];
  return status?.last_success_at ? [] : ["not-scanned"];
}

/** Invalidate scans before clearing or changing preferences; no await occurs between validation and writes. */
export class SessionIndex {
  #epoch = 0n;
  #closed = false;
  #refreshes = new Map<string, Refresh>();
  #scanTail: Promise<void> = Promise.resolve();
  #classification = new Map<string, ReturnType<typeof setTimeout>>();
  #classificationRetryAfter = new Map<string, number>();
  #sourceRetryAfter = new Map<string, number>();
  #sourceRetryAttempts = new Map<string, number>();
  #sourceRetries = new Map<string, { workspaceId: string; agent: SessionAgent }>();
  #sourceRetryTimer?: ReturnType<typeof setTimeout>;
  #sourceRetryRunning = false;
  #sourceAttempts = new Map<string, SourceAttempt>();
  #reportedRecordIssues = new Set<string>();
  #changed?: ReturnType<typeof setTimeout>;
  #fullSourceChange = false;
  #scanCoverageObserved = false;
  #watch?: SessionCatalogWatch;
  #observations = new Map<SessionAgent, Set<string> | null>();
  #observing = false;
  #observationCooldown?: ReturnType<typeof setTimeout>;
  #sweepTimer?: ReturnType<typeof setInterval>;
  #sweepPending = new Set<SessionAgent>();
  #observationGeneration = randomUUID();
  #sweepAgents: ReadonlySet<SessionAgent>;
  constructor(
    readonly store: SessionStore,
    readonly readers: Pick<SessionReaders, "list"> &
      Partial<
        Pick<
          SessionReaders,
          | "catalogListing"
          | "env"
          | "catalogSweepAgents"
          | "observeCatalog"
          | "reconcileCatalog"
          | "projectListing"
        >
      >,
    readonly enabled: () => boolean,
    readonly refreshed: () => void = () => {},
    /** Native IDs (lowercase) of Claude sessions AgentKib runs through `--print` itself. */
    readonly managedClaudeIds: () => ReadonlySet<string> = () => new Set(),
    /** Coalesced directory invalidation after each committed provider result. */
    readonly sourceChanged: () => void = () => {},
    readonly metadataChanged: () => void = sourceChanged,
    readonly catalogScopeEnabled: () => boolean = () =>
      process.env.AGENTKIB_CATALOG_SCOPE === "owned",
  ) {
    this.#sweepAgents = new Set(readers.catalogSweepAgents?.());
    readers.reconcileCatalog?.(store);
    this.#syncCatalogWatch();
  }
  #syncCatalogWatch() {
    if (this.#closed || !this.enabled()) {
      this.#watch?.close();
      this.#watch = undefined;
      clearInterval(this.#sweepTimer);
      this.#sweepTimer = undefined;
      return;
    }
    const { env, catalogListing } = this.readers;
    if (env && catalogListing)
      this.#watch ??= new SessionCatalogWatch(catalogWatchSources(env), (changes) =>
        this.#observeCatalog(changes),
      );
    if (env && this.#sweepAgents.size > 0 && !this.#sweepTimer) {
      this.#sweepTimer = setInterval(() => {
        const changes = [...this.#sweepAgents].map((agent) => {
          this.#sweepPending.add(agent);
          return { agent };
        });
        this.#observeCatalog(changes);
      }, CATALOG_SWEEP_INTERVAL_MS);
      this.#sweepTimer.unref();
    }
  }
  invalidate(): void {
    this.#epoch++;
    this.#observationGeneration = randomUUID();
    this.#sweepPending.clear();
    this.#observations.clear();
    clearTimeout(this.#observationCooldown);
    this.#observationCooldown = undefined;
    this.#syncCatalogWatch();
    for (const timer of this.#classification.values()) clearTimeout(timer);
    this.#classification.clear();
    this.#classificationRetryAfter.clear();
    this.#sourceRetryAfter.clear();
    this.#sourceRetryAttempts.clear();
    this.#sourceRetries.clear();
    clearTimeout(this.#sourceRetryTimer);
    this.#sourceRetryTimer = undefined;
    this.#sourceAttempts.clear();
    if (this.#changed) clearTimeout(this.#changed);
    this.#changed = undefined;
    this.#fullSourceChange = false;
    this.#scanCoverageObserved = false;
  }
  generation(): bigint {
    return this.#epoch;
  }
  catalogGeneration(): bigint | string {
    if (!this.catalogScopeEnabled()) return this.#epoch;
    return JSON.stringify([
      this.#epoch.toString(),
      this.store.scopeRegistry.generation().toString(),
    ]);
  }
  close(): void {
    this.#closed = true;
    this.invalidate();
  }
  clear(value: unknown): null {
    const { workspaceId } = parameters(
      z.object({ workspaceId: z.string().nullable().optional() }),
      value,
    );
    this.invalidate();
    this.store.clear(workspaceId ?? null);
    this.#sourceChanged();
    return null;
  }
  /** A deleted conversation leaves the index at once; scans already reading it are discarded. */
  forget(ids: readonly string[]): void {
    this.invalidate();
    this.store.forget(ids);
    this.refreshed();
    this.metadataChanged();
  }
  read(workspaceId: string) {
    if (this.#closed) return Promise.reject(new Error(REMOTE_ERROR_CODES.sessionIndexStaleDetail));
    // SQL already hides unverified Codex classifications. Show the remaining
    // trusted cache now; schedule only classification work after this response.
    const rows = this.enabled()
      ? this.catalogScopeEnabled()
        ? this.store.listCatalog(workspaceId, "owned")
        : this.store.list(workspaceId)
      : [];
    if (
      !this.#closed &&
      this.enabled() &&
      this.store.codexClassificationPending(workspaceId) &&
      Date.now() >= (this.#classificationRetryAfter.get(workspaceId) ?? 0) &&
      !this.#classification.has(workspaceId) &&
      !this.#refreshes.has(workspaceId)
    ) {
      const timer = setTimeout(() => {
        this.#classification.delete(workspaceId);
        void this.#queue(workspaceId, scanPass(["codex"], "classification")).catch(() => undefined);
      }, 0);
      timer.unref?.();
      this.#classification.set(workspaceId, timer);
    }
    return Promise.resolve(rows);
  }
  complete(workspaceIds: readonly string[]): boolean {
    return this.incompleteSources(workspaceIds).length === 0;
  }
  incompleteSources(workspaceIds: readonly string[]) {
    if (!this.enabled()) return [];
    return projectIncompleteSessionSources(this.catalogSources(workspaceIds));
  }
  /** Coverage of cached Provider reads, including sources that returned zero sessions. */
  catalogSources(workspaceIds: readonly string[]): CatalogSource[] {
    const enabled = this.enabled();
    return [...new Set(workspaceIds)].flatMap<CatalogSource>((workspaceId) => {
      const agents = sessionCollection(workspaceId) ? ["codex" as const] : SESSION_AGENTS;
      if (!enabled)
        return agents.map((agent) => ({
          workspaceId,
          agent,
          complete: false,
          reasons: ["index-disabled"],
        }));
      const statuses = new Map(this.store.status(workspaceId).map((row) => [row.agent, row]));
      const classifying =
        this.#classification.has(workspaceId) || this.store.codexClassificationPending(workspaceId);
      const refresh = this.#refreshes.get(workspaceId);
      const refreshing = new Set<SessionAgent>();
      if (refresh?.epoch === this.#epoch) {
        for (const agent of refresh.remaining ?? this.#due(workspaceId, refresh.active))
          refreshing.add(agent);
        if (refresh.next)
          for (const agent of this.#due(workspaceId, refresh.next)) refreshing.add(agent);
      }
      if (refreshing.size || this.#classification.has(workspaceId))
        this.#scanCoverageObserved = true;
      const issues = new Map<SessionAgent, string[]>();
      const addIssue = (agent: SessionAgent, issue: string) => {
        const reasons = issues.get(agent);
        if (reasons) reasons.push(issue);
        else issues.set(agent, [issue]);
      };
      for (const agent of agents) {
        const reasons = sourceIssues(statuses.get(agent));
        if (reasons.length > 0) issues.set(agent, reasons);
      }
      if (classifying) addIssue("codex", "classification-pending");
      for (const agent of refreshing) addIssue(agent, "refreshing");
      return [...new Set([...issues.keys(), ...agents])].map((agent) => {
        const deferred = deferredScan(this.#sourceAttempts.get(`${workspaceId}:${agent}`));
        const reasons = issues.get(agent) ?? [];
        if (deferred && !reasons.includes("not-scanned")) reasons.push("not-scanned");
        return {
          workspaceId,
          agent,
          complete: reasons.length === 0,
          ...(reasons.length ? { reasons } : {}),
          ...(deferred &&
            statuses.get(agent)?.last_success_at && { deferredWithCoverage: true as const }),
        };
      });
    });
  }
  catalogSourceStates(workspaceIds: readonly string[]) {
    return [...new Set(workspaceIds)]
      .filter((workspaceId) => !sessionCollection(workspaceId))
      .map((workspaceId) => {
        const status = this.store.status(workspaceId).find(({ agent }) => agent === "antigravity");
        const latest = this.#sourceAttempts.get(`${workspaceId}:antigravity`) ?? null;
        const attempt = latest === "increment-unscanned" ? "not-scanned" : latest;
        const lastSuccessAt = status?.last_success_at ?? null;
        const failureReasons = sourceIssues(status).filter(isCatalogSourceReason);
        // A reloaded index knows its coverage and error, but not which list phase ran.
        const state = lastSuccessAt
          ? failureReasons.length
            ? "stale"
            : "complete"
          : "not-scanned";
        return {
          workspaceId,
          agent: "antigravity" as const,
          state:
            attempt === "writer-deferred"
              ? "writer-refused"
              : attempt === "read-failed"
                ? state
                : (attempt ?? state),
          lastSuccessAt,
          attempt,
          failureReasons,
        };
      });
  }
  #due(workspaceId: string, pass: ScanPass): Set<SessionAgent> {
    const agents = sessionCollection(workspaceId) ? ["codex" as const] : SESSION_AGENTS;
    const statuses = this.store.status(workspaceId);
    const now = Date.now();
    return new Set(
      agents.filter((agent) => {
        if (!pass.agents.has(agent)) return false;
        if (pass.forced.has(agent)) return true;
        const key = `${workspaceId}:${agent}`;
        if (now < (this.#sourceRetryAfter.get(key) ?? 0)) return false;
        return (
          deferredScan(this.#sourceAttempts.get(key)) ||
          (agent === "codex" && this.store.codexClassificationPending(workspaceId)) ||
          !statuses.some((status) => status.agent === agent && status.freshness === "fresh")
        );
      }),
    );
  }
  refresh(value: unknown) {
    const { workspaceId, force } = parameters(
      z.object({
        workspaceId: z.string(),
        force: z.boolean().default(false),
      }),
      value,
    );
    return this.#queue(workspaceId, scanPass(SESSION_AGENTS, force ? "force" : "ordinary"));
  }

  /** A Provider lookup can bypass its own cache without touching the other sources. */
  refreshSource(workspaceId: string, agent: SessionAgent) {
    return this.#queue(workspaceId, scanPass([agent], "force"));
  }

  #queue(workspaceId: string, requested: ScanPass) {
    const epoch = this.#epoch;
    const previous = this.#refreshes.get(workspaceId);
    if (previous?.epoch === epoch) {
      if (!previous.started) {
        includeScanPass(previous.active, requested);
      } else if (!coversScanPass(previous.active, requested)) {
        // The active pass may already have skipped a requested source.
        // Preserve source scope and coalesce the remaining requests in one pass.
        if (previous.next) includeScanPass(previous.next, requested);
        else previous.next = requested;
      }
      return previous.promise;
    }
    const refresh: Refresh = {
      epoch,
      active: requested,
      started: false,
      promise: undefined!,
    };
    // Startup can request several different workspaces at once. Keep one scan
    // in the runtime while callers for the same workspace share its result.
    refresh.promise = this.#scanTail.then(async () => {
      let rows: ReturnType<SessionStore["list"]> = [];
      for (;;) {
        refresh.started = true;
        rows = await this.#scan(workspaceId, refresh);
        if (!refresh.next) break;
        refresh.active = refresh.next;
        refresh.next = undefined;
      }
      return rows;
    });
    this.#scanTail = refresh.promise.then(
      () => undefined,
      () => undefined,
    );
    this.#refreshes.set(workspaceId, refresh);
    const release = () => {
      if (this.#refreshes.get(workspaceId) !== refresh) return;
      this.#refreshes.delete(workspaceId);
      if (this.#epoch !== epoch || this.#refreshes.size || !this.#scanCoverageObserved) return;
      this.#scanCoverageObserved = false;
      // A direct read may have seen the scan even when the stream's before and after snapshots match.
      this.#sourceChanged();
    };
    void refresh.promise.then(release, release);
    return refresh.promise;
  }
  #observationWorkspaces() {
    return this.store.sql
      .rows("SELECT id,canonical_path FROM workspaces ORDER BY length(canonical_path) DESC,id")
      .map(({ id, canonical_path }) => ({ id: String(id), root: String(canonical_path) }));
  }
  #observeCatalog(changes: readonly CatalogSourceChange[]) {
    if (this.#closed || !this.enabled()) return;
    for (const { agent, paths } of changes) {
      const prior = this.#observations.get(agent);
      if (prior === null) continue;
      const combined = paths && new Set([...(prior ?? []), ...paths]);
      this.#observations.set(agent, combined && combined.size <= 256 ? combined : null);
    }
    if (this.#observing || this.#observationCooldown || !this.#observations.size) return;
    this.#observing = true;
    const epoch = this.#epoch;
    let started: number | undefined;
    const observation = this.#scanTail.then(async () => {
      if (this.#closed || this.#epoch !== epoch || !this.enabled()) return;
      started = performance.now();
      const pending = this.#observations;
      this.#observations = new Map();
      let rowsChanged = false;
      for (const [agent, paths] of pending) {
        if (this.#closed || this.#epoch !== epoch || !this.enabled()) return;
        const workspaces = this.#sweepAgents.has(agent) ? this.#observationWorkspaces() : undefined;
        const sweep = this.#sweepPending.delete(agent);
        let listing: CatalogObservationResult | undefined;
        try {
          listing = workspaces
            ? await this.readers.observeCatalog?.(
                agent,
                this.#observationGeneration,
                workspaces,
                sweep,
              )
            : await this.readers.catalogListing?.(agent, paths ? [...paths] : undefined);
        } catch (error) {
          if (workspaces) this.#observationGeneration = randomUUID();
          const reason =
            error instanceof BackendTaskError && isCatalogSourceReason(error.reason)
              ? error.reason
              : REMOTE_ERROR_CODES.sourceUnavailable;
          listing = {
            sessions: [],
            incomplete: true,
            sourceFailed: true,
            issues: [{ code: reason, scope: "source" }],
          };
        }
        if (this.#closed || this.#epoch !== epoch || !this.enabled()) return;
        if (!listing) continue;
        if (
          workspaces &&
          JSON.stringify(workspaces) !== JSON.stringify(this.#observationWorkspaces())
        ) {
          // The worker has already advanced its baseline for this discarded result.
          this.#observationGeneration = randomUUID();
          this.#observeCatalog([{ agent }]);
          continue;
        }
        let applied;
        try {
          applied = applyNativeCatalogListing(
            this.store,
            agent,
            listing,
            (sessions) => this.#managed(agent, sessions),
            listing.placement,
          );
        } catch (error) {
          if (workspaces) this.#observationGeneration = randomUUID();
          throw error;
        }
        if (applied.changed) this.metadataChanged();
        rowsChanged ||= applied.rowsChanged;
      }
      // History search verifies each snapshot against the catalog and needs a new pass after a write.
      if (rowsChanged) this.refreshed();
    });
    const settle = () => {
      this.#observing = false;
      const delay =
        started !== undefined && this.#epoch === epoch
          ? Math.min(30_000, Math.ceil((performance.now() - started) * 10))
          : 0;
      if (delay === 0) return this.#observeCatalog([]);
      // Repeated watcher hints share this delay. Manual refreshes still use the scan queue.
      this.#observationCooldown = setTimeout(() => {
        this.#observationCooldown = undefined;
        this.#observeCatalog([]);
      }, delay);
      this.#observationCooldown.unref();
    };
    this.#scanTail = observation.then(settle, settle);
  }
  #assertCurrent(epoch: bigint) {
    if (this.#closed || epoch !== this.#epoch)
      throw new Error(REMOTE_ERROR_CODES.sessionIndexStaleDetail);
    if (!this.enabled()) throw new Error("index-disabled");
  }
  #sourceChanged(full = true) {
    if (this.#closed) return;
    this.#fullSourceChange ||= full;
    if (this.#changed) return;
    this.#changed = setTimeout(() => {
      this.#changed = undefined;
      const changed = this.#fullSourceChange ? this.sourceChanged : this.metadataChanged;
      this.#fullSourceChange = false;
      if (!this.#closed) changed();
    }, 50);
    this.#changed.unref?.();
  }
  #deferSourceRetry(key: string, reasons?: readonly string[]) {
    if (!reasons || reasons.some((reason) => catalogSourceRetry(reason) === "after-backoff"))
      this.#sourceRetryAfter.set(key, Date.now() + CATALOG_SWEEP_INTERVAL_MS);
    else this.#sourceRetryAfter.delete(key);
  }
  #scheduleSourceRetry(workspaceId: string, agent: SessionAgent): void {
    // Antigravity keeps its existing writer/read retry semantics. OpenCode uses
    // one bounded scheduler so a catalog read cannot create a retry storm.
    if (!AUTOMATIC_SOURCE_RETRY_AGENTS.has(agent) || this.#closed || !this.enabled()) return;
    const key = `${workspaceId}:${agent}`;
    const attempt = (this.#sourceRetryAttempts.get(key) ?? 0) + 1;
    this.#sourceRetryAttempts.set(key, attempt);
    const delay = Math.min(SOURCE_RETRY_MAX_MS, CATALOG_SWEEP_INTERVAL_MS * 2 ** (attempt - 1));
    this.#sourceRetryAfter.set(key, Date.now() + delay);
    this.#sourceRetries.set(key, { workspaceId, agent });
    this.#armSourceRetry();
  }
  #clearSourceRetry(workspaceId: string, agent: SessionAgent): void {
    const key = `${workspaceId}:${agent}`;
    this.#sourceRetryAttempts.delete(key);
    this.#sourceRetryAfter.delete(key);
    this.#sourceRetries.delete(key);
    this.#armSourceRetry();
  }
  #armSourceRetry(): void {
    clearTimeout(this.#sourceRetryTimer);
    this.#sourceRetryTimer = undefined;
    if (this.#closed || this.#sourceRetryRunning || !this.#sourceRetries.size) return;
    const nextAt = Math.min(
      ...[...this.#sourceRetries.keys()].map((key) => this.#sourceRetryAfter.get(key) ?? Infinity),
    );
    if (!Number.isFinite(nextAt)) return;
    this.#sourceRetryTimer = setTimeout(
      () => {
        this.#sourceRetryTimer = undefined;
        this.#runSourceRetry();
      },
      Math.max(0, nextAt - Date.now()),
    );
    this.#sourceRetryTimer.unref?.();
  }
  #runSourceRetry(): void {
    if (this.#closed || this.#sourceRetryRunning || !this.enabled()) return;
    const now = Date.now();
    let selected: { key: string; workspaceId: string; agent: SessionAgent; at: number } | undefined;
    for (const [key, source] of this.#sourceRetries) {
      const at = this.#sourceRetryAfter.get(key) ?? Infinity;
      if (at <= now && (!selected || at < selected.at)) selected = { key, ...source, at };
    }
    if (!selected) {
      this.#armSourceRetry();
      return;
    }
    this.#sourceRetryRunning = true;
    void this.#queue(selected.workspaceId, scanPass([selected.agent], "force")).finally(() => {
      this.#sourceRetryRunning = false;
      this.#armSourceRetry();
    });
  }
  async #scan(workspaceId: string, refresh: Refresh) {
    const { active, epoch } = refresh;
    this.#assertCurrent(epoch);
    const collection = sessionCollection(workspaceId);
    const pendingClassification = this.store.codexClassificationPending(workspaceId);
    if (active.classificationOnly && !pendingClassification) return this.store.list(workspaceId);
    const due = (refresh.remaining = this.#due(workspaceId, active));
    if (!due.size) return this.store.list(workspaceId);
    const workspace = collection ? workspaceId : this.store.workspacePath(workspaceId);
    let normalizedOwner: ReturnType<SessionStore["owner"]> | undefined;
    for (const agent of due) {
      this.#assertCurrent(epoch);
      const antigravity = agent === "antigravity";
      const retryKey = `${workspaceId}:${agent}`;
      const previousStatus = this.store
        .status(workspaceId)
        .find((status) => status.agent === agent);
      if (antigravity) this.#sourceAttempts.set(retryKey, "refreshing");
      if (this.#sweepAgents.has(agent)) this.#observationGeneration = randomUUID();
      let listing: NativeListing;
      if (agent === "codex" && pendingClassification)
        // Directory invalidations read this cache again. A failed/partial
        // classification must not turn that read into an immediate scan loop.
        // Explicit refreshes bypass this automatic-read interval.
        this.#classificationRetryAfter.set(workspaceId, Date.now() + 5_000);
      try {
        listing = antigravity
          ? await this.readers.list(agent, workspace, {
              indexedSessionIds: this.store.indexedSessionIds(workspaceId, agent),
            })
          : await this.readers.list(agent, workspace);
        this.#assertCurrent(epoch);
        listing = this.readers.projectListing?.(agent, this.store, workspaceId, listing) ?? listing;
        // A successful local scan does not prove that a previously indexed ACP-only
        // row disappeared. Binding-owned rows were already separated by projectListing.
        if (
          antigravity &&
          !listing.incomplete &&
          listing.sourceState === "complete" &&
          listing.retainedMetadataIds?.length
        )
          listing = { ...listing, incomplete: true, sourceState: "not-scanned" };
      } catch (error) {
        this.#assertCurrent(epoch);
        const reason =
          error instanceof BackendTaskError && isCatalogSourceReason(error.reason)
            ? error.reason
            : REMOTE_ERROR_CODES.sourceUnavailable;
        this.store.failure(
          workspaceId,
          agent,
          JSON.stringify([reason]),
          canRetrySessionSource(reason),
        );
        if (antigravity) this.#sourceAttempts.set(retryKey, "read-failed");
        if (antigravity) this.#deferSourceRetry(retryKey, [reason]);
        if (canRetrySessionSource(reason)) this.#scheduleSourceRetry(workspaceId, agent);
        else if (AUTOMATIC_SOURCE_RETRY_AGENTS.has(agent))
          this.#clearSourceRetry(workspaceId, agent);
        due.delete(agent);
        const current = this.store.status(workspaceId).find((status) => status.agent === agent);
        if (
          previousStatus?.error_key !== current?.error_key ||
          previousStatus?.error_detail !== current?.error_detail ||
          !!previousStatus?.last_success_at !== !!current?.last_success_at
        )
          this.#sourceChanged(false);
        await new Promise<void>((resolve) => setImmediate(resolve));
        continue;
      }
      this.#assertCurrent(epoch);
      this.#reportSkippedRecords(listing.issues);
      let rowsChanged = false;
      if (!listing.sourceFailed) {
        const owner = ["open-claw", "hermes", "grok-build"].includes(agent)
          ? (normalizedOwner ??= this.store.owner(workspaceId))
          : undefined;
        rowsChanged = this.store.sync(
          workspaceId,
          agent,
          this.#managed(agent, listing.sessions),
          !listing.incomplete,
          owner,
          { metadata: listing.retainedMetadataIds, sessions: listing.retainedSessionIds },
        );
      }
      const attempt =
        listing.sourceState === "not-scanned" && listing.incomplete
          ? "increment-unscanned"
          : (listing.sourceState ?? (listing.incomplete ? "list-partial" : "complete"));
      if (antigravity) this.#sourceAttempts.set(retryKey, attempt);
      if (agent === "codex" && !this.store.codexClassificationPending(workspaceId))
        this.#classificationRetryAfter.delete(workspaceId);
      if (antigravity && deferredScan(attempt)) {
        // Keep prior coverage and failures until the missing increment is accounted for.
        this.#deferSourceRetry(retryKey);
      } else if (
        listing.incomplete &&
        (!listing.issues?.length ||
          listing.issues.some(({ code }) => code !== ANTIGRAVITY_ACP_DISABLED))
      ) {
        const reasons = [
          ...new Set(
            listing.issues
              ?.filter(
                (issue) => issue.scope !== "unattributed" && isCatalogSourceReason(issue.code),
              )
              .map((issue) => issue.code),
          ),
        ].sort();
        const failureReasons = reasons.length ? reasons : [REMOTE_ERROR_CODES.sourcePartial];
        this.store.failure(
          workspaceId,
          agent,
          JSON.stringify(failureReasons),
          failureReasons.some(canRetrySessionSource),
        );
        if (antigravity) this.#deferSourceRetry(retryKey, failureReasons);
        if (failureReasons.some(canRetrySessionSource))
          this.#scheduleSourceRetry(workspaceId, agent);
        else if (AUTOMATIC_SOURCE_RETRY_AGENTS.has(agent))
          this.#clearSourceRetry(workspaceId, agent);
      } else if (antigravity && !listing.incomplete && !listing.sourceFailed) {
        this.#sourceRetryAfter.delete(retryKey);
      }
      if (!antigravity && !listing.incomplete && !listing.sourceFailed)
        this.#clearSourceRetry(workspaceId, agent);
      const current = this.store.status(workspaceId).find((status) => status.agent === agent);
      due.delete(agent);
      if (
        rowsChanged ||
        previousStatus?.error_key !== current?.error_key ||
        previousStatus?.error_detail !== current?.error_detail ||
        !!previousStatus?.last_success_at !== !!current?.last_success_at
      )
        this.#sourceChanged(false);
      // Most native metadata readers are synchronous. Yield between sources so
      // cached directory reads and committed-source invalidations can be served.
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    this.#assertCurrent(epoch);
    this.refreshed();
    return this.store.list(workspaceId);
  }
  #reportSkippedRecords(issues: NativeListing["issues"]): void {
    if (!issues?.length || this.#reportedRecordIssues.size >= MAX_REPORTED_RECORD_ISSUES) return;
    const summary = new Map<string, { category: string; count: number; ids: string[] }>();
    for (const issue of issues) {
      if (issue.scope === "source" || !sessionSourceReasonPattern.test(issue.code)) continue;
      const id = issue.id && nativeRecordIdPattern.test(issue.id) ? issue.id.toLowerCase() : "";
      const key = JSON.stringify([issue.code, issue.surface, id]);
      if (this.#reportedRecordIssues.has(key)) continue;
      this.#reportedRecordIssues.add(key);
      const category = summary.get(issue.code) ?? { category: issue.code, count: 0, ids: [] };
      category.count++;
      if (id) category.ids.push(id);
      summary.set(issue.code, category);
      if (this.#reportedRecordIssues.size >= MAX_REPORTED_RECORD_ISSUES) break;
    }
    // Every workspace may inspect the same store. Report new identities once, without paths or content.
    if (summary.size)
      console.warn("Skipped conversation records:", JSON.stringify([...summary.values()]));
  }
  /** AgentKib's own Claude runs start in print mode, yet they are the user's conversations. */
  #managed(agent: SessionAgent, sessions: NativeListing["sessions"]): NativeListing["sessions"] {
    if (agent !== "claude-code" || !sessions.some((session) => session.origin === "execution"))
      return sessions;
    let managed: ReadonlySet<string>;
    try {
      managed = this.managedClaudeIds();
    } catch {
      return sessions;
    }
    return sessions.map((session) =>
      session.origin === "execution" && managed.has(session.native_ref.toLowerCase())
        ? { ...session, origin: "interactive" as const }
        : session,
    );
  }
}
