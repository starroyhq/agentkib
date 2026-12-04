import { createHash } from "node:crypto";
import { accessSync, constants, lstatSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { isDeepStrictEqual } from "node:util";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type {
  ConversationReadResult,
  ConversationReadState,
  ConversationReadStateMark,
} from "@agentkib/runtime-protocol";
import type { BackendStore } from "./store";
import type { SessionReaders } from "./session-readers";
import { commitReadHistory, observeReadHistory, readStateFileVersion } from "./read-state-history";
import { conversationReadKey, ReadStateLedger } from "./read-state-ledger";
import { canonicalize, pathIdentity } from "./paths";
import { within } from "./files";
import { getSessionProviderReader, sessionProviderReaders } from "./sessions/providers";
import type {
  NativeReadStateObserver,
  NativeReadStateTarget,
  ReadStateActiveTurn,
  ReadStateProvider,
  ReadStateTarget,
} from "./sessions/read-state-provider";

export type { ReadStateTarget } from "./sessions/read-state-provider";

type Target = ReadStateTarget & { key: string; reader: ReadStateProvider };
type Candidate = {
  reader: ReadStateProvider;
  target?: Target;
  stale: boolean;
  observedFile?: { path: string; version: string };
  observedWorkspace?: string;
};

const observationWindowMs = 12_000;
const maxPollActiveMs = 50;
const catalogWindowSize = 20;
const backgroundWindowSize = 8;
const pendingObservationLimit = 64;

function recentCatalogIds(
  rows: readonly Record<string, unknown>[],
  known: (id: string) => boolean,
) {
  const recent: Array<{ id: string; at: number }> = [];
  for (const { id, origin, updated_at } of rows) {
    if (typeof id !== "string" || origin === "auxiliary" || !known(id)) continue;
    if (recent.some((entry) => entry.id === id)) continue;
    const time = typeof updated_at === "string" ? Date.parse(updated_at) : NaN;
    const at = Number.isFinite(time) ? time : -Infinity;
    const position = recent.findIndex((entry) => entry.at < at);
    if (position === -1) {
      if (recent.length < catalogWindowSize) recent.push({ id, at });
    } else {
      recent.splice(position, 0, { id, at });
      if (recent.length > catalogWindowSize) recent.pop();
    }
  }
  return recent.map(({ id }) => id);
}

type MeasurePollWork = <T>(work: () => T) => T;
const unmetered: MeasurePollWork = (work) => work();

/** Count only synchronous work invoked by this pass. Nested measurements count once. */
class ReadStatePollBudget {
  used = 0;
  #measuring = false;

  measure: MeasurePollWork = (work) => {
    if (this.#measuring) return work();
    const start = performance.now();
    this.#measuring = true;
    try {
      return work();
    } finally {
      this.used += performance.now() - start;
      this.#measuring = false;
    }
  };
}

function transcriptStamp(file: string | null): string | undefined {
  if (!file) return;
  try {
    const stat = lstatSync(file, { bigint: true });
    if (!stat.isFile()) return;
    accessSync(file, constants.R_OK);
    return readStateFileVersion(stat);
  } catch {
    return;
  }
}

function readStateProvider(agent: unknown): ReadStateProvider | undefined {
  return typeof agent === "string" ? getSessionProviderReader(agent)?.readState : undefined;
}

const unknown = (source: ConversationReadState["source"]): ConversationReadState => ({
  source,
  status: "unknown",
  freshness: "stale",
  version: null,
  firstUnread: null,
  latestResult: null,
});
function readStateFailure(error: unknown): Error {
  return error instanceof Error &&
    [
      REMOTE_ERROR_CODES.readStateConflictDetail,
      REMOTE_ERROR_CODES.readStateUnavailableDetail,
      REMOTE_ERROR_CODES.readStateUnsupportedDetail,
    ].some((code) => code === error.message)
    ? error
    : new Error(REMOTE_ERROR_CODES.readStateUnavailableDetail);
}

/** Host-wide observation, with acknowledgements isolated by the authenticated reader scope. */
export class ConversationReadStates {
  readonly ledger: ReadStateLedger;
  readonly #native = new Map<ReadStateProvider, NativeReadStateObserver>();
  readonly #managedReaders: NonNullable<ReadStateProvider["managed"]>[] = [];
  #candidates = new Map<string, Candidate>();
  #catalogWindows = new Map<string, { ids: readonly string[]; at: number }>();
  #pendingObservation = new Set<string>();
  #stopIndexActivity: () => void;
  #indexedAgents: string[] = [];
  #backgroundCursor = "";
  #pollRound = 0;
  #interested = new Map<string, number>();
  #nativeSeeds = new Map<string, { id: string; target: Target }>();
  #timer: ReturnType<typeof setInterval>;
  #cursor = 0;
  #homeCursor = 0;
  #polling = false;
  #closed = false;
  #flights = new Map<string, Promise<Target>>();
  #sources = new Map<string, ConversationReadState["source"]>();
  #lastNative = new Map<string, ConversationReadState>();
  #proofViews = new Map<string, { state: ConversationReadState; result: ConversationReadState }>();
  constructor(
    readonly store: BackendStore,
    readonly sessions: SessionReaders,
    readonly dataDir: string,
    readonly environment: NodeJS.ProcessEnv,
    readonly claudeManagedTarget: (id: string) => ReadStateTarget | null,
    readonly changed: () => void,
    readonly observed: (sessionId: string) => boolean,
    activeTurn?: ReadStateActiveTurn,
  ) {
    this.ledger = new ReadStateLedger(dataDir);
    for (const { readState } of sessionProviderReaders()) {
      if (readState) this.#indexedAgents.push(readState.agent);
      if (readState?.native)
        this.#native.set(readState, readState.native.observe(environment, changed, activeTurn));
      if (readState?.managed) this.#managedReaders.push(readState.managed);
    }
    // A managed session may have a readable identity before it appears in the index.
    this.#managedReaders.sort((left, right) => left.priority - right.priority);
    this.#stopIndexActivity = store.sessions.observeIndexActivity(
      new Set(this.#indexedAgents),
      (ids) => {
        for (const id of ids) {
          this.#pendingObservation.add(id);
          if (this.#pendingObservation.size > pendingObservationLimit)
            this.#pendingObservation.delete(this.#pendingObservation.keys().next().value!);
        }
      },
    );
    this.#timer = setInterval(() => void this.#poll(), 5_000);
    this.#timer.unref();
  }

  async close(): Promise<void> {
    this.#closed = true;
    clearInterval(this.#timer);
    this.#stopIndexActivity();
    await Promise.all([...this.#native.values()].map((observer) => observer.close()));
  }

  #nativeTarget(target: Target) {
    const observer = this.#native.get(target.reader);
    const executable = target.reader.native?.executable(this.environment);
    return observer && executable ? { observer, target: { ...target, executable } } : null;
  }

  async #resolveIndexed(id: string, measure: MeasurePollWork): Promise<ReadStateTarget> {
    const reader = measure(() => readStateProvider(this.store.sessions.get(id)?.agent));
    if (!reader) throw new Error(REMOTE_ERROR_CODES.readStateUnsupportedDetail);
    const source = await measure(() => this.sessions.resolve(id));
    return measure(() => {
      if (!source.workspace) throw new Error(REMOTE_ERROR_CODES.readStateUnavailableDetail);
      const nativeReader = readStateProvider(source.native.agent);
      const workspace = nativeReader?.indexedWorkspace
        ? nativeReader.indexedWorkspace(this, source)
        : source.workspace;
      if (!workspace || !within(canonicalize(workspace), canonicalize(source.workspace)))
        throw new Error(REMOTE_ERROR_CODES.readStateUnavailableDetail);
      return {
        provider: reader.agent,
        home: reader.home(this),
        nativeId: source.native.native_ref,
        workspace,
        transcript: "transcript" in source ? (source.transcript ?? null) : null,
      };
    });
  }

  async #resolve(id: string, measure: MeasurePollWork = unmetered): Promise<Target> {
    const flight = this.#flights.get(id);
    if (flight) return flight;
    const known = this.#candidates.get(id)?.target;
    if (known?.reader.reuseTarget && this.store.sessions.get(id)?.agent === known.provider)
      return known;
    const work = (async (): Promise<Target> => {
      let target: ReadStateTarget | null = null;
      for (const managed of this.#managedReaders) {
        const resolved = measure(() => managed.resolve(this, id));
        if (!resolved) continue;
        target = resolved instanceof Promise ? await resolved : resolved;
        break;
      }
      const resolved = target ?? (await this.#resolveIndexed(id, measure));
      return measure(() => {
        const target = resolved;
        const reader = readStateProvider(target.provider);
        if (!reader) throw new Error(REMOTE_ERROR_CODES.readStateUnsupportedDetail);
        const result = {
          ...target,
          reader,
          key: conversationReadKey(target.provider, target.home, target.nativeId),
        };
        const candidate = this.#candidates.get(id) ?? {
          reader,
          stale: true,
        };
        candidate.target = result;
        this.#candidates.set(id, candidate);
        return result;
      });
    })().catch((error: unknown) => {
      throw readStateFailure(error);
    });
    this.#flights.set(id, work);
    try {
      return await work;
    } finally {
      if (this.#flights.get(id) === work) this.#flights.delete(id);
    }
  }

  async #observe(
    id: string,
    target: Target,
    scope: string,
    measure: MeasurePollWork = unmetered,
  ): Promise<ConversationReadState> {
    const native = measure(() => this.#nativeTarget(target));
    const nativeSource = target.reader.native?.source;
    const sourceKey = JSON.stringify([target.key, scope]);
    if (native && nativeSource) {
      const value = await measure(() => native.observer.refresh(native.target, scope));
      if (this.#closed) throw new Error(REMOTE_ERROR_CODES.readStateUnavailableDetail);
      if (value)
        return measure(() => {
          if (value.status === "unknown") {
            const persisted = this.ledger.nativeSnapshot(target.key)?.state;
            if (persisted?.status === "unread")
              return { ...persisted, source: nativeSource, freshness: "stale", version: null };
          }
          this.#sources.set(sourceKey, nativeSource);
          this.#lastNative.set(sourceKey, value);
          const revision = native.observer.revision(native.target);
          if (revision && value.freshness === "current") {
            try {
              this.ledger.saveNative(target.key, value, revision);
            } catch {
              return { ...value, freshness: "stale" };
            }
          }
          return value;
        });
    } else if (nativeSource) {
      // Missing executable is temporary; never silently switch an authoritative source.
      const previous =
        this.#lastNative.get(sourceKey) ?? this.ledger.nativeSnapshot(target.key)?.state;
      return {
        ...(previous ?? unknown(nativeSource)),
        source: nativeSource,
        freshness: "stale",
        version: null,
      };
    }
    const before = measure(() => this.ledger.get(target.key, scope));
    const { ledgerOnly, readTranscript, transcriptProvider } = target.reader;
    try {
      measure(() => this.ledger.retryObservations(target.key, !!ledgerOnly));
      if (ledgerOnly)
        return measure(() => {
          const state = ledgerOnly(this.ledger.get(target.key, scope));
          if (!isDeepStrictEqual(ledgerOnly(before), state)) this.changed();
          return state;
        });
      if (target.transcript && transcriptProvider) {
        const transcript = target.transcript;
        const file = readTranscript ? await measure(() => readTranscript(transcript)) : transcript;
        if (this.#closed) throw new Error(REMOTE_ERROR_CODES.readStateUnavailableDetail);
        const work = this.sessions.nativeHistory;
        const version =
          scope === "observer" && work ? measure(() => transcriptStamp(file)) : undefined;
        if (scope === "observer" && work && !version)
          throw new Error(REMOTE_ERROR_CODES.readStateUnavailableDetail);
        const observation = await (async () => {
          if (!work || !version)
            return measure(() =>
              observeReadHistory(this.ledger, target.key, transcriptProvider, file),
            );
          const saved = measure(() => this.ledger.checkpoint(target.key));
          const workspace = measure(() => this.#observedWorkspace(id, target));
          const sourceVersion =
            file !== transcript ? measure(() => transcriptStamp(transcript)) : version;
          const slice = await measure(() =>
            work.read("read-state-transcript", [saved, transcriptProvider, file, version]),
          );
          if (this.#closed) throw new Error(REMOTE_ERROR_CODES.readStateUnavailableDetail);
          const current = await this.#resolve(id, measure);
          return measure(() => {
            if (
              this.#closed ||
              current.key !== target.key ||
              current.transcript !== transcript ||
              current.workspace !== target.workspace ||
              workspace !== this.#observedWorkspace(id, current) ||
              transcriptStamp(file) !== version ||
              (file !== transcript &&
                (!sourceVersion || transcriptStamp(transcript) !== sourceVersion)) ||
              !isDeepStrictEqual(this.ledger.checkpoint(target.key), saved)
            )
              throw new Error(REMOTE_ERROR_CODES.readStateUnavailableDetail);
            return commitReadHistory(this.ledger, target.key, slice);
          });
        })();
        return measure(() => {
          if (this.#closed) throw new Error(REMOTE_ERROR_CODES.readStateUnavailableDetail);
          if (native && this.#sources.get(sourceKey) !== "agentkib" && observation.complete) {
            const persisted = this.ledger.nativeSnapshot(target.key);
            const verified = persisted?.state ?? native.observer.lastVerified(native.target, scope);
            if (
              verified &&
              !this.ledger.handoff(target.key, scope, verified, persisted?.fingerprint)
            )
              return { ...this.ledger.get(target.key, scope), freshness: "stale", version: null };
            this.#sources.set(sourceKey, "agentkib");
          }
          const state = this.ledger.get(target.key, scope);
          if (!isDeepStrictEqual(before, state)) this.changed();
          if (!observation.complete) {
            const verified = native ? this.ledger.nativeSnapshot(target.key)?.state : null;
            return verified?.status === "unread" && state.status !== "unread"
              ? { ...verified, source: "agentkib", freshness: "stale", version: null }
              : { ...state, freshness: "stale" };
          }
          return state;
        });
      }
      return { ...before, freshness: "stale" };
    } catch {
      return { ...before, freshness: "stale" };
    }
  }

  #requiresResultProof(target: Target, state: ConversationReadState): boolean {
    return (
      state.source === "agentkib" &&
      state.latestResult !== null &&
      !!(target.reader.verifyLedgerResult || target.reader.verifyTranscriptResult)
    );
  }

  async #withResultProof(
    target: Target,
    scope: string,
    state: ConversationReadState,
  ): Promise<ConversationReadState> {
    if (
      scope === "observer" ||
      state.status !== "unread" ||
      state.freshness !== "current" ||
      !state.version ||
      !state.latestResult ||
      !this.#requiresResultProof(target, state)
    )
      return state;
    const { verifyLedgerResult, verifyTranscriptResult, readTranscript } = target.reader;
    const result = state.latestResult;
    const proof = verifyLedgerResult
      ? await verifyLedgerResult(this, target, this.ledger, result)
      : target.transcript && verifyTranscriptResult
        ? await verifyTranscriptResult(
            this.ledger,
            target.key,
            result,
            readTranscript ? await readTranscript(target.transcript) : target.transcript,
            target.nativeId,
          )
        : undefined;
    if (this.#closed) throw new Error(REMOTE_ERROR_CODES.readStateUnavailableDetail);
    const current = this.ledger.get(target.key, scope);
    if (current.freshness !== "current" || current.version !== state.version)
      return { ...state, freshness: "stale" };
    // Legacy clients require a current version to acknowledge automatically.
    if (!proof)
      return { ...state, version: null, manualVersion: state.version, canAcknowledge: false };
    const verified = {
      ...result,
      turnId: proof.turnId ?? result.turnId,
      itemId: proof.itemId,
    };
    const digest = createHash("sha256")
      .update(JSON.stringify([state.version, verified, proof.evidence]))
      .digest("base64url");
    const firstUnread = state.firstUnread;
    return {
      ...state,
      version: `${state.version}.${digest}`,
      canAcknowledge: true,
      latestResult: verified,
      firstUnread:
        firstUnread?.type === "result" && firstUnread.resultId === verified.id
          ? { ...firstUnread, turnId: verified.turnId }
          : firstUnread,
    };
  }

  #observedWorkspace(id: string, target: Target): string | undefined {
    const row = this.store.sessions.get(id);
    if (!row || row.agent !== target.provider) return;
    try {
      const root = canonicalize(this.store.workspacePath(row.workspace_id));
      const cwd = canonicalize(target.workspace);
      if (within(cwd, root)) return JSON.stringify([row.workspace_id, root, cwd]);
    } catch {
      // The next observer read must resolve the source again.
    }
  }

  async workerContinuationResult(id: string): Promise<ConversationReadState | undefined> {
    const { key } = await this.#resolve(id);
    const state = this.ledger.get(key, "observer");
    if (state.freshness === "current") return state;
    return this.ledger.nativeSnapshot(key)?.state;
  }

  async workerEvidenceEvents(id: string, limit: number) {
    const target = await this.#resolve(id);
    const events = await this.sessions.workerEvidenceEvents(target, limit);
    const current = await this.#resolve(id);
    return current.key === target.key &&
      current.transcript === target.transcript &&
      current.workspace === target.workspace
      ? events
      : [];
  }

  async get(
    id: string,
    scope: string,
    measure: MeasurePollWork = unmetered,
  ): Promise<ConversationReadState> {
    if (this.#closed) throw new Error(REMOTE_ERROR_CODES.readStateUnavailableDetail);
    for (const managed of this.#managedReaders) {
      const state = managed.beforeGet?.(this, id);
      if (state) return state;
    }
    const target = await this.#resolve(id, measure);
    if (this.#closed) throw new Error(REMOTE_ERROR_CODES.readStateUnavailableDetail);
    const [workspace, before] = measure(
      () =>
        [
          this.#observedWorkspace(id, target),
          target.reader.native ? undefined : transcriptStamp(target.transcript),
        ] as const,
    );
    const value = await this.#observe(id, target, scope, measure)
      .then(async (state) => {
        const result = await measure(() => this.#withResultProof(target, scope, state));
        if (scope !== "observer" && this.#requiresResultProof(target, state)) {
          const key = JSON.stringify([target.key, scope]);
          const prior = this.#proofViews.get(key);
          if (
            prior &&
            isDeepStrictEqual(prior.state, state) &&
            !isDeepStrictEqual(prior.result, result)
          )
            this.changed();
          this.#proofViews.delete(key);
          this.#proofViews.set(key, { state, result });
          if (this.#proofViews.size > 256)
            this.#proofViews.delete(this.#proofViews.keys().next().value!);
        }
        return result;
      })
      .catch((error: unknown) => {
        throw readStateFailure(error);
      });
    return measure(() => {
      if (scope !== "observer") this.#interested.set(id, Date.now());
      const candidate = this.#candidates.get(id)!;
      candidate.stale = value.freshness !== "current";
      candidate.observedWorkspace =
        workspace === this.#observedWorkspace(id, target) ? workspace : undefined;
      if (target.reader.native) this.#nativeSeeds.set(pathIdentity(target.home), { id, target });
      else
        candidate.observedFile =
          target.transcript &&
          before &&
          !candidate.stale &&
          before === transcriptStamp(target.transcript)
            ? { path: target.transcript, version: before }
            : undefined;
      return value;
    });
  }

  async update(
    id: string,
    scope: string,
    expectedVersion: string,
    seenResultId: string | null,
    mark?: ConversationReadStateMark,
  ): Promise<ConversationReadState> {
    if (this.#closed) throw new Error(REMOTE_ERROR_CODES.readStateUnavailableDetail);
    const target = await this.#resolve(id);
    if (this.#closed) throw new Error(REMOTE_ERROR_CODES.readStateUnavailableDetail);
    const current = await this.#observe(id, target, scope).catch((error: unknown) => {
      throw readStateFailure(error);
    });
    if (current.freshness !== "current" || current.version === null)
      throw new Error(REMOTE_ERROR_CODES.readStateUnavailableDetail);
    if ((current.latestResult?.id ?? null) !== seenResultId)
      throw new Error(REMOTE_ERROR_CODES.readStateConflictDetail);
    const observed = mark
      ? current
      : await this.#withResultProof(target, scope, current).catch((error: unknown) => {
          throw readStateFailure(error);
        });
    // A manual action only compares the reader's ledger revision and result.
    const expected =
      mark && current.source === "agentkib"
        ? expectedVersion.replace(/^(agentkib:[A-Za-z0-9_-]{43})\.[A-Za-z0-9_-]{43}$/, "$1")
        : expectedVersion;
    if (observed.freshness !== "current")
      throw new Error(REMOTE_ERROR_CODES.readStateUnavailableDetail);
    if (observed.version !== expected) throw new Error(REMOTE_ERROR_CODES.readStateConflictDetail);
    if (!mark && this.#requiresResultProof(target, current) && observed.canAcknowledge !== true)
      throw new Error(REMOTE_ERROR_CODES.readStateUnavailableDetail);
    const native = this.#nativeTarget(target);
    if (current.source !== "agentkib") {
      if (!native) throw new Error(REMOTE_ERROR_CODES.readStateUnavailableDetail);
      const state = await native.observer.update(
        native.target,
        scope,
        expectedVersion,
        seenResultId,
        mark,
      );
      if (this.#closed) throw new Error(REMOTE_ERROR_CODES.readStateUnavailableDetail);
      const revision = native.observer.revision(native.target);
      if (revision) {
        try {
          this.ledger.saveNative(target.key, state, revision);
        } catch {
          throw new Error(REMOTE_ERROR_CODES.readStateUnavailableDetail);
        }
      }
      this.#lastNative.set(JSON.stringify([target.key, scope]), state);
      return state;
    }
    let result: ConversationReadState;
    try {
      result = this.ledger.update(target.key, scope, current.version, seenResultId, mark);
    } catch (error) {
      throw readStateFailure(error);
    }
    if (!isDeepStrictEqual(current, result)) this.changed();
    return target.reader.ledgerOnly?.(result) ?? result;
  }

  /** A not-modified reply renews only the window of the requesting source. */
  touchCatalogObservation(source: string, rows?: readonly Record<string, unknown>[]): void {
    const ids = rows
      ? recentCatalogIds(rows, (id) => this.#candidates.has(id))
      : this.#catalogWindows.get(source)?.ids;
    if (!ids) return;
    this.#catalogWindows.delete(source);
    this.#catalogWindows.set(source, { ids, at: Date.now() });
    if (this.#catalogWindows.size > 64)
      this.#catalogWindows.delete(this.#catalogWindows.keys().next().value!);
  }

  /** Does not await N native processes on a catalog request; the observer visits bounded pages. */
  project<T>(
    rows: T[],
    scope: string | undefined,
    observationSource: string | null = "catalog",
  ): T[] {
    if (!scope) return rows;
    const fallbackKeys = new Map<string, boolean>();
    const executables = new Map<ReadStateProvider, string | null>();
    const catalog: Record<string, unknown>[] = [];
    const projections = rows.map((row) => {
      if (
        !row ||
        typeof row !== "object" ||
        !("id" in row) ||
        !("agent" in row) ||
        typeof row.id !== "string"
      )
        return { row };
      const reader = readStateProvider(row.agent);
      if (!reader) return { row };
      let candidate = this.#candidates.get(row.id);
      if (!candidate) {
        if (this.#candidates.size >= 20_000) return { row };
        candidate = { reader, stale: true };
        this.#candidates.set(row.id, candidate);
      }
      if (observationSource !== null) catalog.push(row as Record<string, unknown>);
      const { target, stale } = candidate;
      const nativeSource = candidate.reader.native?.source;
      if (!target) return { row, state: unknown(nativeSource ?? "agentkib") };
      let executable = executables.get(target.reader);
      if (executable === undefined && target.reader.native) {
        executable = target.reader.native.executable(this.environment);
        executables.set(target.reader, executable);
      }
      if (executable) {
        const state = this.#native.get(target.reader)?.cached({ ...target, executable }, scope);
        if (state) return { row, state, stale };
      } else if (nativeSource) {
        return { row, state: unknown(nativeSource) };
      }
      fallbackKeys.set(target.key, !!nativeSource);
      return { row, fallbackKey: target.key, stale, ledgerOnly: target.reader.ledgerOnly };
    });
    if (observationSource !== null)
      this.touchCatalogObservation(JSON.stringify([observationSource, scope]), catalog);
    const fallbackStates = this.ledger.catalogStates(fallbackKeys, scope);
    return projections.map(({ row, state, fallbackKey, stale, ledgerOnly }) => {
      let readState = state;
      if (fallbackKey) {
        const kept = fallbackStates.get(fallbackKey) ?? unknown("agentkib");
        readState = ledgerOnly ? ledgerOnly(kept) : kept;
      }
      return readState
        ? { ...row, readState: stale ? { ...readState, freshness: "stale" } : readState }
        : row;
    });
  }

  async #poll(): Promise<void> {
    if (this.#polling || this.#closed) return;
    this.#polling = true;
    try {
      const budget = new ReadStatePollBudget();
      const now = Date.now();
      const ids: string[] = [];
      for (const [id, touched] of this.#interested) {
        if (now - touched >= observationWindowMs && !this.observed(id)) {
          this.#interested.delete(id);
          continue;
        }
        ids.push(id);
      }
      const onScreen = new Set(ids);
      for (const { ids, at } of this.#catalogWindows.values())
        if (now - at < observationWindowMs) for (const id of ids) onScreen.add(id);
      // A catalog may refresh native receipts in one batch. Its rows do not
      // schedule individual history reads as though their details were open.
      const seeds = this.observed("") ? new Map(this.#nativeSeeds) : new Map();
      for (const id of onScreen) {
        const target = this.#candidates.get(id)?.target;
        if (target?.reader.native) seeds.set(pathIdentity(target.home), { id, target });
      }
      const homes = [...seeds.values()];
      if (homes.length) {
        const { target } = homes[this.#homeCursor++ % homes.length]!;
        const native = this.#nativeTarget(target);
        if (native) await native.observer.pollPage(native.target);
      }
      const recent = [...onScreen];
      const start = recent.length ? this.#cursor % recent.length : 0;
      const visible = [...recent.slice(start), ...recent.slice(0, start)];
      const changed = [...this.#pendingObservation].slice(0, catalogWindowSize);
      const background = budget.measure(() =>
        this.store.sessions.nextReadObservations(
          this.#backgroundCursor,
          this.#indexedAgents,
          backgroundWindowSize,
        ),
      );
      // Rotate the first slot among index activity, visible rows and background work.
      // Even a pass that can afford only one read moves a queue forward.
      const first = this.#pollRound++ % 3;
      const foreground = [
        ...new Set(first === 1 ? [...visible, ...changed] : [...changed, ...visible]),
      ].slice(0, catalogWindowSize);
      const firstBackground = first === 2 ? background[0] : undefined;
      const remainingBackground = firstBackground ? background.slice(1) : background;
      const candidates = [
        ...(firstBackground ? [{ id: firstBackground, slow: true }] : []),
        ...foreground.map((id) => ({ id, slow: false })),
        ...remainingBackground.map((id) => ({ id, slow: true })),
      ];
      const deadline = now + 4_500;
      let freshnessChanged = false;
      let resolvedNewBackground = false;
      const visited = new Set<string>();
      for (const { id, slow } of candidates) {
        if (visited.has(id)) {
          if (slow) this.#backgroundCursor = id;
          continue;
        }
        // An async resolver may complete synchronously. Give the IPC and heartbeat
        // an event-loop turn, then stop starting reads after this round's budget.
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (
          this.#closed ||
          (visited.size > 0 && (budget.used >= maxPollActiveMs || Date.now() >= deadline))
        )
          break;
        const candidate = this.#candidates.get(id);
        const target = candidate?.target;
        // Leave the cursor before the first deferred target for the next round.
        if (slow && !target && resolvedNewBackground) break;
        visited.add(id);
        if (onScreen.has(id)) this.#cursor++;
        if (slow) {
          this.#backgroundCursor = id;
          resolvedNewBackground ||= !target;
        }
        const needsRead = this.#pendingObservation.delete(id);
        const wasStale = candidate?.stale ?? true;
        const unchanged = budget.measure(() => {
          if (
            needsRead ||
            !target ||
            wasStale ||
            !candidate?.observedWorkspace ||
            candidate.observedWorkspace !== this.#observedWorkspace(id, target)
          )
            return false;
          const native = this.#nativeTarget(target);
          return native
            ? native.observer.keepUnchangedPoll?.(native.target)
            : candidate.observedFile &&
                target.transcript === candidate.observedFile.path &&
                transcriptStamp(target.transcript) === candidate.observedFile.version;
        });
        if (unchanged) continue;
        let stale = true;
        try {
          const value = await budget.measure(() => this.get(id, "observer", budget.measure));
          stale = value.freshness !== "current";
        } catch {
          // Failed observation stays stale and can be retried on the next visit.
        }
        const observed = this.#candidates.get(id);
        if (observed) observed.stale = stale;
        // Background discovery alone does not change a result or a reader cursor.
        if (!slow) freshnessChanged ||= wasStale !== stale;
      }
      // Native receipts and fallback results emit their own semantic invalidations.
      // An unchanged five-second revalidation must not restart the catalog refresh loop.
      if (freshnessChanged && !this.#closed) this.changed();
    } finally {
      this.#polling = false;
    }
  }

  recordTerminal(
    target: Omit<ReadStateTarget, "transcript">,
    result: ConversationReadResult,
    options?: { turnStartedAt?: string | null },
  ): void {
    if (this.#closed) return;
    if (
      this.ledger.record(
        conversationReadKey(target.provider, target.home, target.nativeId),
        result,
        !!readStateProvider(target.provider)?.ledgerOnly,
        options?.turnStartedAt,
      )
    )
      this.changed();
  }
}
