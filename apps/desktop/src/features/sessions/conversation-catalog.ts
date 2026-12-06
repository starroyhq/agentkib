import { desktopReadScope, subscribeDesktopReadScope } from "./read-state-scope";
import { isBusyRead, retryBusyRead } from "@agentkib/session-ui";
import { useEffect, useMemo } from "react";
import { useDisabledLocalSessionProviders } from "@/features/agents/agent-provider-policy";
import { create } from "zustand";
import {
  ApiError,
  applyConversationCatalogPatch,
  conversationCatalogPatch,
  hasOnlyCatalogScanProgress,
  rememberConversationCatalogPatch,
  type ConversationCatalog,
  type ConversationCatalogPatch,
  type ConversationReadState,
} from "@agentkib/web-client";
import { createConversationStore, type SessionStreamEvent } from "@agentkib/conversation-state";
import {
  createDesktopConversationAdapter,
  desktopConversationRequest,
  hasDesktopConversation,
  type DesktopConversationBridge,
} from "@/core/conversation-bridge";
import type { ConversationSessionSummary } from "@/core/types";
import { canRetryCatalogRead } from "./catalog-read-error";
import { applySessionTitlePreview, subscribeSessionTitlePreviews } from "./session-preview-titles";
import {
  isStaleCatalogRead,
  mergeCatalogSessions,
  retryStaleCatalogRead,
  SESSION_CATALOG_RUNTIME_CHANGED,
  SESSION_CATALOG_TODOS_CHANGED,
  type IncompleteSessionSource,
} from "./session-query";

interface ConversationCatalogState {
  sessions: ConversationSessionSummary[];
  workspaces?: ConversationCatalog["workspaces"];
  indexEnabled?: boolean;
  ready: boolean;
  usable: boolean;
  refreshing: boolean;
  accessDenied: boolean;
  complete?: boolean;
  incompleteSources?: IncompleteSessionSource[];
  sourceIssues?: ConversationCatalog["sourceIssues"];
  failure?: { error: unknown; staleRefresh?: true };
  codexRuntimeReason?: ConversationCatalog["codexRuntimeReason"];
}

const useConversationCatalogStore = create<ConversationCatalogState>(() => ({
  sessions: [],
  ready: false,
  usable: false,
  refreshing: false,
  accessDenied: false,
}));
let generation = 0;
let invalidation = 0;
let pending: Promise<ConversationSessionSummary[]> | undefined;
let waitingForSettlement = false;
let settlement = 0;
let backgroundDirty = false;
let lastBackgroundRead = 0;
let pendingPatches: Map<string, ConversationCatalogPatch["updates"][number]> | undefined;
const BACKGROUND_READ_INTERVAL_MS = 3_000;
const READ_RETRY_DELAYS_MS = [2_000, 4_000, 8_000, 16_000, 30_000] as const;
const READ_FAILURE_GRACE_MS = 60_000;
let readFailure:
  | { error: unknown; firstAt: number; nextAt: number; delayIndex: number }
  | undefined;
let scheduledFailureNotice: ReturnType<typeof setTimeout> | undefined;
let observationError: unknown;
let retryObservation: (() => void) | undefined;
let catalogObservers = 0;
let stopCatalogObservation: (() => void) | undefined;
let stopReadScope: (() => void) | undefined;
let cacheBridge: DesktopConversationBridge | undefined;
let scheduledRefresh: ReturnType<typeof setTimeout> | undefined;
let cacheBootId: string | undefined;
const emptySessions: ConversationSessionSummary[] = [];

function clearReadFailure() {
  clearTimeout(scheduledFailureNotice);
  scheduledFailureNotice = undefined;
  readFailure = undefined;
}

function visibleReadFailure() {
  if (!readFailure) return;
  if (!useConversationCatalogStore.getState().usable) return { error: readFailure.error };
  if (Date.now() >= readFailure.firstAt + READ_FAILURE_GRACE_MS)
    return { error: readFailure.error, staleRefresh: true as const };
}

function recordReadFailure(error: unknown) {
  const now = Date.now();
  const firstAt = readFailure?.firstAt ?? now;
  const delayIndex = Math.min((readFailure?.delayIndex ?? -1) + 1, READ_RETRY_DELAYS_MS.length - 1);
  readFailure = { error, firstAt, delayIndex, nextAt: now + READ_RETRY_DELAYS_MS[delayIndex]! };
  const visible = visibleReadFailure();
  if (visible !== undefined) {
    useConversationCatalogStore.setState({ failure: visible });
  } else if (catalogObservers && scheduledFailureNotice === undefined) {
    scheduledFailureNotice = setTimeout(
      () => {
        scheduledFailureNotice = undefined;
        const failure = visibleReadFailure();
        if (failure !== undefined) useConversationCatalogStore.setState({ failure });
      },
      firstAt + READ_FAILURE_GRACE_MS - now,
    );
  }
}

function resetBackgroundRefresh() {
  if (scheduledRefresh) clearTimeout(scheduledRefresh);
  scheduledRefresh = undefined;
  backgroundDirty = false;
  lastBackgroundRead = 0;
  clearReadFailure();
}

function resetConversationCatalog() {
  generation += 1;
  pending = undefined;
  waitingForSettlement = false;
  pendingPatches = undefined;
  resetBackgroundRefresh();
  observationError = undefined;
  cacheBootId = undefined;
  useConversationCatalogStore.setState({
    sessions: emptySessions,
    workspaces: undefined,
    indexEnabled: undefined,
    ready: false,
    usable: false,
    refreshing: false,
    accessDenied: false,
    complete: undefined,
    incompleteSources: undefined,
    sourceIssues: undefined,
    failure: undefined,
    codexRuntimeReason: undefined,
  });
}

function keepCatalogScope() {
  if (stopReadScope) return;
  stopReadScope = subscribeDesktopReadScope(() => {
    // Local history remains readable on this computer. Only account-owned
    // receipts and obsolete responses must disappear at the identity boundary.
    generation++;
    invalidation++;
    pending = undefined;
    pendingPatches = undefined;
    waitingForSettlement = false;
    resetBackgroundRefresh();
    observationError = undefined;
    useConversationCatalogStore.setState((current) => ({
      sessions: mergeCatalogSessions(
        current.sessions,
        current.sessions.map((session) =>
          session.readState ? { ...session, readState: undefined } : session,
        ),
      ),
      ready: false,
      refreshing: false,
      failure: undefined,
    }));
    if (catalogObservers && desktopReadScope().ready) scheduleCatalogRefresh();
  });
}

function armBackgroundRefresh() {
  if (pending || scheduledRefresh || !catalogObservers) return;
  if (!backgroundDirty && (!readFailure || waitingForSettlement)) return;
  scheduledRefresh = setTimeout(
    () => {
      scheduledRefresh = undefined;
      if (pending) return;
      lastBackgroundRead = Date.now();
      void refreshConversationCatalog({ background: true }).catch(() => {});
    },
    readFailure
      ? Math.max(0, readFailure.nextAt - Date.now())
      : Math.max(40, lastBackgroundRead + BACKGROUND_READ_INTERVAL_MS - Date.now()),
  );
}

function scheduleCatalogRefresh() {
  settlement++;
  backgroundDirty = true;
  useConversationCatalogStore.setState({ ready: false });
  armBackgroundRefresh();
}

function applyScopedCatalogPatch(
  sessions: ConversationSessionSummary[],
  workspaces: ConversationCatalog["workspaces"] | undefined,
  patch: ConversationCatalogPatch,
) {
  const allowed = new Set(workspaces?.map((workspace) => workspace.id));
  return applyConversationCatalogPatch(sessions, patch, (row, previous) =>
    allowed.has(row.workspace_id)
      ? projectDesktopRow({ ...row, readState: previous?.readState })
      : undefined,
  );
}

function projectDesktopRow(
  session: ConversationCatalog["sessions"][number],
): ConversationSessionSummary {
  return applySessionTitlePreview({
    ...session,
    readState: desktopReadScope().ready ? session.readState : undefined,
    indexedSessionIds:
      session.indexedSessionIds ??
      (session.indexedSessionId ? [session.indexedSessionId] : undefined),
    created_at: session.created_at ?? undefined,
    git_branch: session.git_branch ?? undefined,
    forked_from_session_id: session.forked_from_session_id ?? undefined,
    spawned_by_session_id: session.spawned_by_session_id ?? undefined,
    worktree: session.worktree ?? undefined,
  });
}

function applyCatalogPatch(patch: ConversationCatalogPatch) {
  if (pendingPatches) rememberConversationCatalogPatch(pendingPatches, patch);
  useConversationCatalogStore.setState((current) => {
    const sessions = applyScopedCatalogPatch(current.sessions, current.workspaces, patch);
    return sessions === current.sessions ? current : { sessions };
  });
}

function readStateVersionMatches(
  current: ConversationReadState | undefined,
  expectedVersion: string | null | undefined,
  expectedManualVersion?: string | null,
  checkManualVersion = false,
): boolean {
  if (current?.version !== expectedVersion) return false;
  if (checkManualVersion) {
    return (current?.manualVersion ?? null) === (expectedManualVersion ?? null);
  }
  return true;
}

export function applyDesktopReadState(
  scopeKey: string,
  sessionId: string,
  readState: ConversationReadState,
  catalogVersionAtDispatch: string | null | undefined,
  catalogManualVersionAtDispatch?: string | null,
) {
  const scope = desktopReadScope();
  if (!scope.ready || scope.key !== scopeKey) return;
  const current = useConversationCatalogStore.getState();
  const index = current.sessions.findIndex((session) => session.id === sessionId);
  if (index < 0) return;
  const session = current.sessions[index]!;
  const checkManualVersion =
    catalogManualVersionAtDispatch !== undefined ||
    (catalogVersionAtDispatch == null && session.readState?.manualVersion != null);
  if (
    !readStateVersionMatches(
      session.readState,
      catalogVersionAtDispatch,
      catalogManualVersionAtDispatch,
      checkManualVersion,
    )
  ) {
    // The directory may already reflect a write from another device.
    if (
      !readStateVersionMatches(
        session.readState,
        readState.version,
        readState.manualVersion,
        readState.version == null,
      )
    ) {
      scheduleCatalogRefresh();
    }
    return;
  }
  // Reconcile any catalog response that began before this confirmed update.
  invalidation++;
  const sessions = [...current.sessions];
  sessions[index] = { ...session, readState };
  useConversationCatalogStore.setState({ sessions });
}

export function refreshConversationCatalog({
  joinPending = false,
  background = false,
  respectBackoff = false,
}: {
  joinPending?: boolean;
  background?: boolean;
  respectBackoff?: boolean;
} = {}): Promise<ConversationSessionSummary[]> {
  if (!hasDesktopConversation()) return Promise.resolve([]);
  const bridge = window.desktopConversation;
  if (bridge !== cacheBridge) {
    resetConversationCatalog();
    stopReadScope?.();
    stopReadScope = undefined;
    cacheBridge = bridge;
  }
  // The workspace scan's automatic completion is another background wakeup.
  if (respectBackoff && readFailure && Date.now() < readFailure.nextAt) {
    armBackgroundRefresh();
    return pending ?? Promise.resolve(useConversationCatalogStore.getState().sessions);
  }
  if (joinPending && pending) return pending;
  if (!background) {
    retryObservation?.();
    invalidation++;
  }
  if (pending) return pending;
  if (scheduledRefresh) clearTimeout(scheduledRefresh);
  scheduledRefresh = undefined;
  backgroundDirty = false;
  useConversationCatalogStore.setState({ ready: false, refreshing: true });
  const request = generation;
  let blockedVersion: number | undefined;
  const task = (async () => {
    let retriedNotification = false;
    while (true) {
      const version = invalidation;
      const settlementVersion = settlement;
      const patches = new Map<string, ConversationCatalogPatch["updates"][number]>();
      pendingPatches = patches;
      let catalog: ConversationCatalog;
      try {
        catalog = await retryStaleCatalogRead(() =>
          retryBusyRead(() => desktopConversationRequest<ConversationCatalog>("catalog")),
        );
      } catch (error) {
        if (generation === request && (isBusyRead(error) || isStaleCatalogRead(error))) {
          waitingForSettlement = true;
          blockedVersion = settlementVersion;
          // Settlement can arrive before the rejected read returns. Consume that
          // notification once; otherwise wait without turning contention into an error.
          if (version !== invalidation) continue;
          if (!background && !retriedNotification && settlementVersion !== settlement) {
            retriedNotification = true;
            backgroundDirty = false;
            continue;
          }
        }
        throw error;
      }
      const sessions = catalog.sessions.map(projectDesktopRow);
      if (generation !== request) return useConversationCatalogStore.getState().sessions;
      if (version !== invalidation) continue;
      const current = useConversationCatalogStore.getState();
      if (
        backgroundDirty &&
        catalog.complete !== false &&
        !sessions.length &&
        current.sessions.length
      ) {
        // An invalidated empty result cannot prove deletion. An explicit caller
        // may catch up once; sustained notifications wait for the trailing read.
        waitingForSettlement = false;
        if (background || retriedNotification) return current.sessions;
        retriedNotification = true;
        backgroundDirty = false;
        continue;
      }
      const incompleteSources = catalog.incompleteSources ?? [];
      const patch = { updates: [...patches.values()] };
      const next = mergeCatalogSessions(
        applyScopedCatalogPatch(current.sessions, catalog.workspaces, patch),
        applyScopedCatalogPatch(sessions, catalog.workspaces, patch),
        incompleteSources,
        catalog.complete === false && !catalog.incompleteSources?.length,
      );
      const usable = catalog.complete !== false || current.usable || next.length > 0;
      clearReadFailure();
      useConversationCatalogStore.setState({
        sessions: next,
        workspaces: catalog.workspaces,
        indexEnabled: catalog.indexEnabled,
        usable,
        ready: !backgroundDirty && usable,
        accessDenied: false,
        complete: catalog.complete !== false,
        incompleteSources,
        sourceIssues: catalog.sourceIssues,
        failure: observationError === undefined ? undefined : { error: observationError },
        codexRuntimeReason: catalog.codexRuntimeReason,
      });
      waitingForSettlement = false;
      // Stream invalidations have their own trailing read. Only an explicit
      // request after a mutation invalidates a successful result in this loop.
      return next;
    }
  })()
    .catch((error: unknown) => {
      if (
        generation === request &&
        error instanceof ApiError &&
        (error.status === 401 || error.status === 403)
      ) {
        resetConversationCatalog();
        useConversationCatalogStore.setState({ accessDenied: true, failure: { error } });
        throw error;
      }
      if (generation === request && !isBusyRead(error) && !isStaleCatalogRead(error)) {
        waitingForSettlement = false;
        if (canRetryCatalogRead(error)) recordReadFailure(error);
        else {
          clearReadFailure();
          backgroundDirty = false;
          useConversationCatalogStore.setState({ failure: { error } });
        }
      }
      throw error;
    })
    .finally(() => {
      if (pending !== task) return;
      pending = undefined;
      pendingPatches = undefined;
      useConversationCatalogStore.setState({ refreshing: false });
      if (generation === request && waitingForSettlement && blockedVersion !== settlement)
        backgroundDirty = true;
      armBackgroundRefresh();
    });
  pending = task;
  return task;
}

function catalogSnapshot(state: ConversationCatalogState): ConversationCatalog | undefined {
  const bridge = globalThis.window?.desktopConversation;
  const {
    sessions,
    workspaces,
    indexEnabled,
    usable,
    accessDenied,
    complete,
    incompleteSources,
    sourceIssues,
  } = state;
  if (!bridge || bridge !== cacheBridge || !usable || accessDenied || indexEnabled === undefined)
    return undefined;
  return { sessions, workspaces, indexEnabled, complete, incompleteSources, sourceIssues };
}

/** Reuse the local directory already displayed when opening a known readable session. */
export function cachedConversationCatalog(sessionId: string): ConversationCatalog | undefined {
  const catalog = catalogSnapshot(useConversationCatalogStore.getState());
  if (
    catalog?.indexEnabled &&
    catalog.sessions.some(
      (session) => session.id === sessionId && session.availability === "readable",
    )
  )
    return catalog;
}

/** An embedded conversation in the same window already shares the scoped directory. */
export function observeConversationCatalog(receive: (catalog: ConversationCatalog) => void) {
  const notify = (current: ConversationCatalogState, previous?: ConversationCatalogState) => {
    if (
      previous &&
      current.sessions === previous.sessions &&
      current.workspaces === previous.workspaces &&
      current.indexEnabled === previous.indexEnabled &&
      current.complete === previous.complete &&
      current.incompleteSources === previous.incompleteSources &&
      current.sourceIssues === previous.sourceIssues &&
      current.usable === previous.usable
    )
      return;
    const catalog = catalogSnapshot(current);
    if (catalog) receive(catalog);
  };
  const stop = useConversationCatalogStore.subscribe(notify);
  notify(useConversationCatalogStore.getState());
  return stop;
}

function releaseCatalogObserver() {
  catalogObservers -= 1;
  if (catalogObservers > 0) return;
  stopCatalogObservation?.();
  stopCatalogObservation = undefined;
  if (scheduledRefresh) clearTimeout(scheduledRefresh);
  scheduledRefresh = undefined;
  clearReadFailure();
}

/** Includes managed tasks before they have appeared in the native history index. */
export function useConversationCatalog(enabled: boolean, indexEnabled = enabled) {
  const state = useConversationCatalogStore();
  const disabled = useDisabledLocalSessionProviders(enabled && indexEnabled);
  const visible = useMemo(
    () => ({
      sessions: disabled.size
        ? state.sessions.filter(({ agent }) => !disabled.has(agent))
        : state.sessions,
      issues: state.sourceIssues?.filter(({ agent }) => !disabled.has(agent)),
      incomplete: state.incompleteSources?.filter(({ agent }) => !disabled.has(agent)),
    }),
    [disabled, state.sessions, state.sourceIssues, state.incompleteSources],
  );
  const bridge = globalThis.window?.desktopConversation;
  useEffect(() => {
    if (bridge !== cacheBridge) {
      resetConversationCatalog();
      stopReadScope?.();
      stopReadScope = undefined;
      cacheBridge = bridge;
    }
    if (!indexEnabled || !bridge) {
      if (catalogObservers === 0) {
        resetConversationCatalog();
        stopReadScope?.();
        stopReadScope = undefined;
      }
      return;
    }
    keepCatalogScope();
    if (!enabled || !hasDesktopConversation()) {
      return;
    }
    catalogObservers += 1;
    if (catalogObservers > 1) return releaseCatalogObserver;
    clearReadFailure();
    observationError = undefined;
    useConversationCatalogStore.setState({ ready: false, failure: undefined });
    void refreshConversationCatalog().catch(() => {});
    const store = createConversationStore("");
    let closed = false;
    let resyncing = false;
    let exhausted = false;
    let resets = 0;
    let stop: (() => void) | undefined;
    const resync = (error: unknown) => {
      resyncing = true;
      queueMicrotask(() => {
        if (closed) return;
        stop?.();
        resets += 1;
        if (resets > 3) {
          exhausted = true;
          observationError = error;
          useConversationCatalogStore.setState({ failure: { error } });
          return;
        }
        store.reset();
        resyncing = false;
        connect();
      });
    };
    const connect = () => {
      stop = createDesktopConversationAdapter().stream("", {
        open: () => {},
        error: (error) => {
          if (closed) return;
          observationError = error;
          useConversationCatalogStore.setState({ failure: { error } });
        },
        event: (type, data) => {
          if (closed || resyncing) return false;
          if (type === "control-changed") {
            if (pending || waitingForSettlement) settlement++;
            if (waitingForSettlement && !pending) {
              backgroundDirty = true;
              armBackgroundRefresh();
            }
            return false;
          }
          if (type === "session-ready") {
            try {
              const ready = JSON.parse(data) as { cursor?: string };
              const state = store.getSnapshot();
              if (state.cursor && state.cursor === ready.cursor && !state.resyncRequired) {
                resets = 0;
                if (useConversationCatalogStore.getState().failure?.error === observationError)
                  useConversationCatalogStore.setState({ failure: visibleReadFailure() });
                observationError = undefined;
              }
            } catch {
              // Invalid readiness never resets the consecutive failure limit.
            }
            return false;
          }
          if (type !== "session-event") return false;
          let event: SessionStreamEvent;
          let previous = store.getSnapshot();
          let state = previous;
          try {
            event = JSON.parse(data) as SessionStreamEvent;
            if (event.type === "snapshot" && typeof event.runtimeBootId === "string") {
              if (cacheBootId && cacheBootId !== event.runtimeBootId) {
                resetConversationCatalog();
                window.dispatchEvent(new Event(SESSION_CATALOG_RUNTIME_CHANGED));
              }
              cacheBootId = event.runtimeBootId;
            }
            previous = store.getSnapshot();
            state = store.dispatch(event);
          } catch (error) {
            resync(error);
            return false;
          }
          if (state.resyncRequired) {
            resync(new Error("catalog-resync-required"));
            return false;
          }
          if (
            state !== previous &&
            (event.type === "snapshot" ||
              (event.type === "invalidate" && event.payload.domains.includes("catalog")))
          ) {
            const patch = event.type === "invalidate" && conversationCatalogPatch(event.payload);
            if (!patch) window.dispatchEvent(new Event(SESSION_CATALOG_TODOS_CHANGED));
            if (patch) applyCatalogPatch(patch);
            else if (event.type !== "snapshot" || !pending) scheduleCatalogRefresh();
          }
          return state.cursor ?? false;
        },
      });
    };
    const retry = () => {
      if (closed || !exhausted) return;
      exhausted = false;
      resyncing = false;
      resets = 0;
      store.reset();
      connect();
    };
    retryObservation = retry;
    connect();
    const stopPreviews = subscribeSessionTitlePreviews(() => {
      useConversationCatalogStore.setState((current) => {
        let changed = false;
        const sessions = current.sessions.map((item) => {
          const next = applySessionTitlePreview(item);
          if (next !== item) changed = true;
          return next;
        });
        return changed ? { sessions } : current;
      });
    });
    stopCatalogObservation = () => {
      closed = true;
      if (retryObservation === retry) retryObservation = undefined;
      stopPreviews();
      stop?.();
    };
    return releaseCatalogObserver;
  }, [enabled, indexEnabled, bridge]);
  const currentHost = bridge === cacheBridge;
  const { failure, ...catalogState } = state;
  return {
    ...catalogState,
    sessions: enabled && indexEnabled && currentHost ? visible.sessions : emptySessions,
    incompleteSources: enabled && indexEnabled && currentHost ? visible.incomplete : undefined,
    error: enabled && indexEnabled && currentHost ? failure?.error : undefined,
    staleRefresh: enabled && indexEnabled && currentHost && failure?.staleRefresh === true,
    codexRuntimeReason:
      enabled && indexEnabled && currentHost ? state.codexRuntimeReason : undefined,
    usable: !enabled || !indexEnabled || !bridge || (currentHost && state.usable),
    refreshing: enabled && indexEnabled && currentHost && state.refreshing,
    accessDenied: enabled && indexEnabled && currentHost && state.accessDenied,
    ready:
      !enabled || !indexEnabled || !bridge || (currentHost && catalogObservers > 0 && state.ready),
    complete: !enabled || !indexEnabled || !bridge || (currentHost && state.complete),
    progressOnly: currentHost && hasOnlyCatalogScanProgress(state.incompleteSources),
    sourceIssues: enabled && indexEnabled && currentHost ? visible.issues : undefined,
  };
}
