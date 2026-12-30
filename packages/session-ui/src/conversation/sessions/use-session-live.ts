import {
  liveAdmissionEvidence,
  type LiveAdmissionObservation,
  type SendAdmission,
} from "./session-send-admission";
import { stopPermit } from "./session-send-admission";
import { useEffect, useState, type Dispatch, type SetStateAction, type RefObject } from "react";
import {
  ApiError,
  conversationReconnectDelay,
  type Access,
  type ConversationEventPage,
  type ConversationEvent,
  type Live,
  type WebClient,
} from "@agentkib/web-client";
import {
  createConversationStore,
  conversationBlockSourceScope,
  mergeConversationItems,
  type SessionStreamEvent,
  publishSessionInvalidation,
  beginHistoryRead,
  mergeLatestHistoryWarnings,
  mergeOrderedPersistedHistory,
  mergePersistedHistoryWithLive,
  removePersistedOverlays,
  mergeNativeCoverage,
  mergeRemovedConversationItems,
  nativeIdOfClaudeFollowerTool,
  sessionStreamItemWireId,
  type NativeCoverage,
  createHistoryPagination,
  conversationAddresses,
  rememberLiveObservations,
  retireNativeObservations,
  normalizeHistoryPage,
  recordLatestHistoryPage,
  observeNativeHistorySource,
  rememberNativeBlockScopes,
  shouldRereadHistorySource,
  removeSupersededHistoryRows,
  retainHistoryForSource,
  verifiedHistoryPrecedesOverlay,
} from "@agentkib/conversation-state";
import { checkLiveSession, endedSessionAccess, retryBusyRead } from "../../session-read-retry";
import type { useSessionHistoryRead } from "../../session-controller-history";
import { warmSessionAuthority, type WarmSessionStreamPool } from "../../warm-session-stream";
type Setter<T> = Dispatch<SetStateAction<T>>;
// These fields cannot grant control or remove an execution/authorization fence.
// Unknown fields conservatively count as control boundaries.
// `permission` only describes the mode the CLI reports: it is shown to the user and neither
// grants nor revokes control, so a permission-only patch must not force a control re-read.
// `apiRetry` and `turnStartError` also report what the CLI observed without changing controls.
const nativeProgressFields = new Set([
  "revision",
  "streamText",
  "streamTextTruncated",
  "transcriptTurnId",
  "settings",
  "usage",
  "tokenUsage",
  "activity",
  "apiRetry",
  "turnStartError",
  "goal",
  "permission",
]);
type ProgressPatch = Map<string, { value: unknown; revision: number }>;
const nativeRevision = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0;
export type WarmSessionNavigation = {
  park?: (nextId?: string) => void;
  verifyStop?: () => void;
  resume?: { generation: number; onCold: () => void; suppressSyntheticOnline?: () => boolean };
};
type SettingsWrite = { sessionId: string; generation: number; controlChanged?: boolean };
type ReadSettingsControls = RefObject<
  ((sessionId: string, accept?: (live: Live) => boolean) => Promise<void>) | undefined
>;
interface LiveSyncOptions {
  surface: "desktop" | "web";
  settingsInFlight?: RefObject<SettingsWrite | undefined>;
  readSettingsControls?: ReadSettingsControls;
  isSettingsWriteActive?: (sessionId: string) => boolean;
  warmStreams: WarmSessionStreamPool;
  warmScope?: string;
  warmNavigation: RefObject<WarmSessionNavigation>;
  selectionVisit?: number;
  liveValue: RefObject<Live | undefined>;
  streamReady: RefObject<boolean>;
  controlReconciliationPending: RefObject<AbortController | undefined>;
  nativeCoverage: RefObject<NativeCoverage>;
  history: Pick<ReturnType<typeof useSessionHistoryRead>, "complete" | "failed">;
  streamEpoch: number;
  workspaceEpoch: RefObject<number>;
  authorityEpoch?: RefObject<number>;
  noteTransport?: (ready: boolean) => void;
  activeAdmission?: () => SendAdmission;
  invalidateControlEvidence?: () => void;
  liveDelivery: RefObject<number>;
  access: Access | undefined;
  selected: string;
  selection: RefObject<string>;
  generation: RefObject<number>;
  client: WebClient;
  fail: (error: unknown, generation?: number) => void;
  readBusy: (wake: number, generation?: number) => void;
  refreshWake: RefObject<number>;
  clear: () => void;
  accessRef: RefObject<Access | undefined>;
  setLive: (
    live: Live | undefined,
    display?: Live,
    observationOnly?: boolean,
    admission?: LiveAdmissionObservation,
  ) => boolean | void;
  setOnline: Setter<boolean>;
  setError: Setter<boolean>;
  hasDurablePending: (sessionId: string) => boolean;
  readinessEpoch: RefObject<number>;
  refreshRequired: RefObject<boolean>;
  setControlReady: Setter<boolean>;
  setAccess: Setter<Access | undefined>;
  setPage: Setter<ConversationEventPage | undefined>;
  setLiveContentVersion?: Setter<number>;
  setUsageEpoch?: Setter<string>;
  setSettingsObservation?: Setter<number>;
  onControlChanged?: (sessionId: string) => void;
}
type WorkerReportConversationEvent = ConversationEvent & { worker_reports?: unknown };

function hasWorkerReport(item: ConversationEvent): item is WorkerReportConversationEvent {
  return (
    "worker_reports" in item && (item as WorkerReportConversationEvent).worker_reports !== undefined
  );
}

export function useSessionLive({
  surface,
  warmStreams,
  warmScope,
  warmNavigation,
  selectionVisit,
  liveValue,
  streamReady,
  controlReconciliationPending,
  nativeCoverage,
  history: { complete: completeHistoryRead, failed: failHistoryRead },
  access,
  selected,
  selection,
  generation,
  client,
  fail,
  readBusy,
  refreshWake,
  clear,
  accessRef,
  setLive,
  setOnline,
  setError,
  hasDurablePending,
  readinessEpoch,
  refreshRequired,
  setControlReady,
  setAccess,
  setPage,
  streamEpoch,
  workspaceEpoch,
  authorityEpoch,
  noteTransport,
  activeAdmission,
  invalidateControlEvidence,
  liveDelivery,
  setLiveContentVersion,
  setUsageEpoch,
  setSettingsObservation,
  settingsInFlight,
  readSettingsControls,
  isSettingsWriteActive,
  onControlChanged,
}: LiveSyncOptions) {
  const desktop = surface === "desktop";
  const [retryingSession, setRetryingSession] = useState<string>();
  useEffect(() => {
    if (!selected || access?.status !== "approved" || access.protocolVersion !== 2) return;
    const releaseControlReconciliation = () => {
      const pending = controlReconciliationPending.current;
      controlReconciliationPending.current = undefined;
      pending?.abort();
    };
    streamReady.current = false;
    releaseControlReconciliation();
    const id = selected;
    const g = generation.current;
    const workspace = workspaceEpoch.current,
      authority = authorityEpoch?.current;
    let store = createConversationStore<Live>(id);
    const resume =
      warmNavigation.current.resume?.generation === g ? warmNavigation.current.resume : undefined;
    if (resume) warmNavigation.current.resume = undefined;
    let closed = false;
    let closeStream: (() => void) | undefined;
    let resets = 0;
    let consecutiveRestarts = 0;
    let readyAt: number | undefined;
    let resetPending = false;
    let resetTimer: number | undefined;
    let connectionEpoch = 0;
    let itemGeneration = 0;
    let historyRequest = 0;
    let historyBootId: string | undefined;
    let historyLoading = false;
    let historyDirty = false;
    let historyRetry: number | undefined;
    let historyRecoveryPending = false;
    let historyWaitingForSettings = false;
    let webSettingsHistory: "waiting" | "retry" | undefined;
    let settingsHistoryWake = 0;
    let controlRequest = 0;
    let controlGeneration = 0;
    let progressPatch: ProgressPatch | undefined;
    let needsDomainRecovery = false;
    // Keep identities across a gap reset so an authoritative replacement can
    // remove the previously rendered native tail without touching older pages.
    let sourceItems: ConversationEvent[] = nativeCoverage.current.items;
    const current = () =>
      !closed &&
      g === generation.current &&
      selection.current === id &&
      workspace === workspaceEpoch.current &&
      authority === authorityEpoch?.current;
    const selectedSettingsWrite = () => {
      const write = settingsInFlight?.current;
      return write?.sessionId === id && write.generation === g ? write : undefined;
    };
    let historyRetriedForWrite: SettingsWrite | undefined;
    const waitingForSettings = () => historyWaitingForSettings || webSettingsHistory === "waiting";
    const scheduleHistory = () => {
      if (historyWaitingForSettings) return;
      window.clearTimeout(historyRetry);
      // Only an invalidated read waits for native updates to settle. Token
      // delivery by itself never schedules a historical read.
      historyRetry = window.setTimeout(() => {
        historyRetry = undefined;
        if (current() && historyDirty) loadHistory();
      }, 50);
    };
    const wakeSettingsHistory = () => {
      settingsHistoryWake++;
      if (!waitingForSettings()) return;
      if (desktop) historyWaitingForSettings = false;
      else webSettingsHistory = "retry";
      if (!historyLoading && historyDirty) scheduleHistory();
    };
    const loadHistory = () => {
      historyLoading = true;
      historyDirty = false;
      const itemsAtRequest = itemGeneration;
      const request = historyRequest;
      const attempt = beginHistoryRead(nativeCoverage.current);
      const wake = refreshWake.current;
      const settingsWakeAtRead = settingsHistoryWake;
      const writeAtRead = selectedSettingsWrite();
      const retryAfterSettings = webSettingsHistory === "retry";
      webSettingsHistory = undefined;
      const duringSettings = isSettingsWriteActive?.(id);
      void client
        .events(id)
        .then((rawPage) => {
          if (!current()) return;
          // Completion can publish coverage after its history invalidation.
          // Preserve the newer native state and finish that read after it.
          if (request !== historyRequest || itemsAtRequest !== itemGeneration) {
            historyDirty = true;
            return;
          }
          const recovered = historyRecoveryPending;
          historyRecoveryPending = false;
          // A full refresh can apply a newer latest page while this read is
          // pending. Its history, cursor and warnings must remain one projection.
          if ((nativeCoverage.current.historyPagination?.latestReadOrder ?? 0) > attempt.id) return;
          const historyFailed = nativeCoverage.current.historyRecoveryFailed;
          const pagination = (nativeCoverage.current.historyPagination ??=
            createHistoryPagination());
          // Snapshot raw identities before registering this response. Rollback
          // can remove every displayed raw row without clearing the pager.
          const previousPersistedIds = new Set(pagination.persisted.keys());
          const replacedSource = observeNativeHistorySource(nativeCoverage.current, rawPage);
          const page = normalizeHistoryPage(nativeCoverage.current, rawPage, true, attempt);
          const nextCursor = recordLatestHistoryPage(pagination, page, attempt.id);
          const previousItems = store.getSnapshot().items;
          const projected = store.reconcileNativeBlockScopes(
            pagination.nativeBlockScopes,
            pagination.blockSourceScope,
            replacedSource,
          );
          store.rememberNativeBlocks(page.events);
          const { items } = projected;
          if (items !== previousItems) {
            sourceItems = items;
            nativeCoverage.current.items = items;
          }
          if (replacedSource && projected.live)
            setLive({ ...projected.live, streamText: projected.streamText }, undefined, true);
          completeHistoryRead(nativeCoverage.current, attempt);
          if (historyFailed && !nativeCoverage.current.historyRecoveryFailed) setError(false);
          setPage((old) => {
            const previous = replacedSource
              ? []
              : retainHistoryForSource(
                  removeSupersededHistoryRows(old?.events ?? [], page.events),
                  pagination,
                );
            const retained = removePersistedOverlays(
              previous,
              page.events,
              nativeCoverage.current.preserveItemsOutsideCoverage,
            );
            const hasLiveReport = retained.some((item) => hasWorkerReport(item));
            const ordered = hasLiveReport
              ? mergePersistedHistoryWithLive(
                  retained.filter(
                    (item) => !hasWorkerReport(item) || previousPersistedIds.has(item.id),
                  ),
                  page.events,
                  retained.filter(
                    (item) => hasWorkerReport(item) && !previousPersistedIds.has(item.id),
                  ),
                  // This read has no cursor, so its persisted page is a
                  // latest window. Live rows are kept separate and appended
                  // after that page instead of participating in the direction.
                  "latest",
                  nativeCoverage.current.preserveItemsOutsideCoverage,
                )
              : mergeOrderedPersistedHistory(
                  previous,
                  page.events,
                  !retained.some((item) => previousPersistedIds.has(item.id)) ? "older" : "latest",
                  nativeCoverage.current.preserveItemsOutsideCoverage,
                );
            return {
              ...page,
              events: mergeNativeCoverage(
                recovered ? mergeConversationItems(ordered, retained) : ordered,
                nativeCoverage.current,
              ),
              next_cursor: nextCursor,
              warnings: mergeLatestHistoryWarnings(old?.warnings, page.warnings),
            };
          });
        })
        .catch((error) => {
          if (current() && request === historyRequest) {
            if (error instanceof ApiError && error.code === "operation_busy") {
              if (desktop) {
                const activeWrite = selectedSettingsWrite();
                const write = activeWrite ?? writeAtRead;
                if (write && historyRetriedForWrite !== write) {
                  // Keep the invalidation when the native write still holds admission.
                  historyRetriedForWrite = write;
                  historyDirty = true;
                  historyWaitingForSettings =
                    !!activeWrite &&
                    !activeWrite.controlChanged &&
                    settingsWakeAtRead === settingsHistoryWake;
                  return;
                }
              } else if (!retryAfterSettings && (duringSettings || isSettingsWriteActive?.(id))) {
                historyDirty = true;
                webSettingsHistory =
                  settingsWakeAtRead === settingsHistoryWake ? "waiting" : "retry";
                return;
              }
              readBusy(wake, g);
              return;
            }
            // Live delivery proves connectivity, not that a failed history read
            // recovered. Keep its error until a history response is applied.
            failHistoryRead(error, attempt, g);
          }
        })
        .finally(() => {
          historyLoading = false;
          if (current() && historyDirty && webSettingsHistory !== "waiting") scheduleHistory();
        });
    };
    const readHistory = () => {
      historyRequest++;
      historyDirty = true;
      if (historyLoading || waitingForSettings()) return;
      if (historyRetry !== undefined) scheduleHistory();
      else loadHistory();
    };
    const resync = () => {
      if (!current() || resetPending) return;
      releaseControlReconciliation();
      setControlReady(false);
      streamReady.current = false;
      noteTransport?.(false);
      needsDomainRecovery = true;
      connectionEpoch++;
      if (++resets > 3) {
        closeStream?.();
        setRetryingSession(undefined);
        setOnline(false);
        setError(true);
        return;
      }
      if (readyAt !== undefined && Date.now() - readyAt >= 10_000) consecutiveRestarts = 0;
      readyAt = undefined;
      const retryDelay = conversationReconnectDelay(consecutiveRestarts++, 500, 10_000);
      setRetryingSession(id);
      setOnline(false);
      resetPending = true;
      itemGeneration++;
      queueMicrotask(() => {
        if (!current()) return;
        closeStream?.();
        // Release the failed lease before waiting. Other sessions retain their streams.
        resetTimer = window.setTimeout(() => {
          resetTimer = undefined;
          if (!current()) return;
          store.reset();
          resetPending = false;
          connect();
        }, retryDelay);
      });
    };
    const connect = (warmReturn?: typeof resume) => {
      const scope = warmScope ?? "";
      let lease = warmStreams.claim(scope, id);
      if (lease.checkpoint && !warmReturn) {
        lease.release();
        lease = warmStreams.claim(scope, id);
      }
      const checkpoint = lease.checkpoint;
      if (checkpoint) {
        store = createConversationStore(id, checkpoint.state);
        nativeCoverage.current = checkpoint.coverage;
        sourceItems = checkpoint.coverage.items;
        setUsageEpoch?.(JSON.stringify([checkpoint.state.runtimeBootId, checkpoint.state.epoch]));
        setPage((page) => page);
      } else warmReturn?.onCold();
      closeStream = () => lease.release();
      warmNavigation.current.park = (nextId) => {
        const projection = liveValue.current;
        const coverage = nativeCoverage.current;
        if (
          !active() ||
          !warmScope ||
          warmScope !== warmSessionAuthority(accessRef.current, streamEpoch) ||
          !streamReady.current ||
          controlReconciliationPending.current ||
          refreshRequired.current ||
          hasDurablePending(id) ||
          historyLoading ||
          historyDirty ||
          historyRecoveryPending ||
          !coverage.historyPagination ||
          coverage.historyRecoveryFailed ||
          projection?.sessionId !== id
        )
          return;
        const accepted = store.replaceLive(projection);
        if (accepted.live && accepted.cursor)
          lease.release({ state: accepted, coverage }, desktop ? nextId : undefined);
      };
      const connection = ++connectionEpoch;
      const active = () => current() && connection === connectionEpoch;
      let snapshotSeen = !!checkpoint;
      let readyReconciled = false;
      let controlsReadFailed = false;
      const reconcileControls = (
        quiet = false,
        accept?: (live: Live) => boolean,
      ): Promise<void> => {
        const settingsRead = quiet || (!desktop && isSettingsWriteActive?.(id));
        const ownsFence = !settingsRead || !!controlReconciliationPending.current;
        if (ownsFence) {
          releaseControlReconciliation();
          controlReconciliationPending.current = new AbortController();
          setControlReady(false);
        }
        if (!quiet) publishSessionInvalidation(client, id, ["receipts"]);
        const request = ++controlRequest;
        const wake = refreshWake.current;
        const boundary = controlGeneration;
        const readiness = readinessEpoch.current;
        const started = activeAdmission?.();
        const currentResponse = () => {
          if (!active() || request !== controlRequest) return false;
          if (!quiet || readiness === readinessEpoch.current) return true;
          // A newer refresh owns readiness. This quiet read may not replace its projection.
          progressPatch = undefined;
          releaseControlReconciliation();
          return false;
        };
        const progress: ProgressPatch = new Map();
        progressPatch = progress;
        const read = () => client.live(id);
        return (
          settingsRead
            ? retryBusyRead(read, undefined, () => {
                if (active() && request === controlRequest) invalidateControlEvidence?.();
              })
            : read()
        )
          .then((live) => {
            if (!active() || request !== controlRequest) return;
            if (
              activeAdmission &&
              (boundary !== controlGeneration || (quiet && readiness !== readinessEpoch.current))
            ) {
              setLive(live, undefined, false, { started, source: "read", publish: false });
            }
            if (!currentResponse()) return;
            if (boundary !== controlGeneration) {
              // A changed owner, native control state or host fence requires a
              // fresh complete projection. Text/revision progress alone does not.
              return reconcileControls(quiet, accept);
            }
            progressPatch = undefined;
            releaseControlReconciliation();
            checkLiveSession(live, id);
            if (accept && !accept(live)) {
              setControlReady(false);
              return;
            }
            controlsReadFailed = false;
            const projected: Live & Record<string, unknown> = { ...live };
            // Preserve only native progress observed at/after this response's
            // revision. Never turn a null/unknown host projection into a usable
            // CAS version or overwrite its send/stop/approval permission gates.
            if (nativeRevision(live.revision) && live.status !== "outcome-unknown")
              for (const [field, patch] of progress)
                if (patch.revision >= live.revision) projected[field] = patch.value;
            const reconciled = { ...projected, streamText: store.getSnapshot().streamText };
            if (setLive(reconciled, undefined, false, { started, source: "read" }) === false)
              return;
            store.replaceLive(reconciled);
            // Host control fences also supersede older full-refresh responses,
            // even when no native event advances the transport cursor.
            liveDelivery.current++;
            if (streamReady.current) {
              setOnline(true);
              if (!nativeCoverage.current.historyRecoveryFailed) setError(false);
            }
            setControlReady(streamReady.current && !refreshRequired.current);
          })
          .catch((error) => {
            if (!currentResponse()) return;
            if (settingsRead) {
              progressPatch = undefined;
              // Settled settings do not certify controls when this read took over their fence.
              controlsReadFailed ||= ownsFence;
              releaseControlReconciliation();
              setControlReady(false);
              // The write has settled. A failed read cannot make its receipt unknown.
              if (error instanceof ApiError && [401, 403].includes(error.status)) fail(error, g);
              return;
            }
            if (error instanceof ApiError && error.code === "operation_busy") {
              progressPatch = undefined;
              releaseControlReconciliation();
              readBusy(wake, g);
            } else {
              // Readiness confirms delivery, not the out-of-band controls that failed to load.
              controlsReadFailed = true;
              releaseControlReconciliation();
              setControlReady(false);
              fail(error, g);
            }
          });
      };
      const verifyWarmStop = (replayed = false) => {
        const projection = liveValue.current;
        const admission = activeAdmission?.();
        if (
          checkpoint &&
          active() &&
          !controlReconciliationPending.current &&
          (controlRequest === 0 || replayed) &&
          admission &&
          !stopPermit(admission) &&
          projection &&
          liveAdmissionEvidence(projection, "retained", true).stop?.target
        )
          void reconcileControls(true);
      };
      if (readSettingsControls) {
        readSettingsControls.current = async (sessionId, accept) => {
          if (sessionId !== id || !active()) return;
          if (!desktop) wakeSettingsHistory();
          await reconcileControls(true, accept);
          if (desktop && active()) wakeSettingsHistory();
        };
      }
      const disconnected = () => {
        needsDomainRecovery = true;
        if (readyAt !== undefined && Date.now() - readyAt >= 10_000) consecutiveRestarts = 0;
        readyAt = undefined;
        snapshotSeen = false;
        readyReconciled = false;
        controlRequest++;
        progressPatch = undefined;
        releaseControlReconciliation();
        streamReady.current = false;
        noteTransport?.(false);
        setOnline(false);
        setControlReady(false);
      };
      const started = lease.start({
        // Transport open alone gives no proof that the selected data is current.
        open: () => {},
        error: (error, recovery) => {
          if (!active()) return;
          disconnected();
          if (desktop && error instanceof ApiError && error.code === "stream_limit")
            warmStreams.discardParked();
          if (
            recovery === "stopped" ||
            (error instanceof ApiError && error.code === "incompatible_protocol")
          ) {
            setRetryingSession(undefined);
            fail(error, g);
          } else setRetryingSession(id);
        },
        event: (type, data) => {
          if (!active() || resetPending) return false;
          if (type === "access-ended") {
            if (client.connection.type === "lan-http") client.reset();
            clear();
            accessRef.current = endedSessionAccess();
            setAccess(accessRef.current);
            return;
          }
          if (type === "unavailable") {
            disconnected();
            setRetryingSession(id);
            return;
          }
          if (type === "session-ready") {
            try {
              const ready = JSON.parse(data) as { cursor?: string };
              const state = store.getSnapshot();
              if (
                state.live &&
                state.cursor &&
                state.cursor === ready.cursor &&
                !state.resyncRequired
              ) {
                // A baseline alone is not proof that the stream caught up. Only
                // matching readiness ends a consecutive recovery failure streak.
                resets = 0;
                readyAt ??= Date.now();
                if (needsDomainRecovery && snapshotSeen)
                  // An expired cursor replaces missed invalidations with a
                  // baseline. Refresh mounted detail consumers once, not history.
                  publishSessionInvalidation(client, id, [
                    "queue",
                    "settings",
                    "goal",
                    "usage",
                    "capabilities",
                    "receipts",
                  ]);
                needsDomainRecovery = false;
                if (!desktop || !selectedSettingsWrite()) wakeSettingsHistory();
                const synthetic =
                  lease.isReplayingParked() && !!warmReturn?.suppressSyntheticOnline?.();
                setRetryingSession(undefined);
                if (!synthetic) setOnline(true);
                if (!nativeCoverage.current.historyRecoveryFailed) setError(false);
                streamReady.current = true;
                noteTransport?.(true);
                if (checkpoint) {
                  if (synthetic) warmNavigation.current.verifyStop = () => verifyWarmStop(true);
                  else if (lease.isReplayingParked()) verifyWarmStop(true);
                  else verifyWarmStop();
                }
                if (!snapshotSeen && !readyReconciled) {
                  readyReconciled = true;
                  setControlReady(false);
                  // Out-of-band control fences are not part of replay. Reconcile
                  // once after a replay-only reconnect, without reloading history.
                  reconcileControls();
                } else if (snapshotSeen && !controlsReadFailed && !synthetic)
                  setControlReady(
                    !controlReconciliationPending.current && !refreshRequired.current,
                  );
                return state.cursor;
              }
            } catch {
              /* A malformed readiness marker cannot enable controls. */
            }
            return false;
          }
          if (type === "control-changed") {
            try {
              const changed = JSON.parse(data) as { sessionId?: string };
              if (changed.sessionId !== id) return false;
              onControlChanged?.(id);
              if (!desktop) wakeSettingsHistory();
              const write = selectedSettingsWrite();
              if (write) write.controlChanged = true;
              else void reconcileControls();
              if (desktop) wakeSettingsHistory();
            } catch {
              return false;
            }
            return false;
          }
          if (type !== "session-event") return false;
          try {
            const event = JSON.parse(data) as SessionStreamEvent<Live>;
            if (event.sessionId !== id) return false;
            let previous = store.getSnapshot();
            const pagination = nativeCoverage.current.historyPagination;
            if (
              pagination?.blockSourceScope &&
              pagination.blockSourceScope !== previous.blockSourceScope &&
              (previous.runtimeBootId === undefined ||
                previous.runtimeBootId === event.runtimeBootId)
            ) {
              // Manual refresh and stale-cursor recovery can establish a new
              // source while the stream remains open.
              previous = store.reconcileNativeBlockScopes(
                pagination.nativeBlockScopes,
                pagination.blockSourceScope,
              );
              sourceItems = previous.items;
              nativeCoverage.current.items = previous.items;
            }
            const addresses = conversationAddresses(nativeCoverage.current);
            const next = store.dispatch(
              event,
              pagination?.nativeBlockScopes,
              pagination?.blockSourceScope,
              addresses,
            );
            if (next.resyncRequired) {
              resync();
              return false;
            }
            if (next === previous) return next.cursor ?? false;
            const previousSource = pagination?.blockSourceScope ?? previous.blockSourceScope;
            const previousBootId = historyBootId ?? previous.runtimeBootId;
            const runtimeChanged =
              previousBootId !== undefined && previousBootId !== next.runtimeBootId;
            historyBootId = next.runtimeBootId;
            // Opaque block evidence belongs to one boot. Keep the last verified source
            // so the next source can retire its pages even after an unscoped frame.
            if (pagination && runtimeChanged) {
              delete pagination.nativeBlockScopes;
              delete pagination.rawHistoryIds;
              delete pagination.investigatedBlockSources;
            }
            const currentSource = next.blockSourceScope;
            const advertisedSource =
              event.type === "snapshot"
                ? conversationBlockSourceScope(event.payload.blockSourceScope)
                : undefined;
            const foreignSource =
              event.type === "snapshot" &&
              !!currentSource &&
              !!next.streamBlockSourceScope &&
              currentSource !== next.streamBlockSourceScope;
            const rereadSource =
              foreignSource &&
              shouldRereadHistorySource(
                (nativeCoverage.current.historyPagination ??= createHistoryPagination()),
                advertisedSource,
                currentSource,
              );
            const advertisedHistoryEpoch =
              event.type === "snapshot" ? event.payload.historyCacheEpoch : undefined;
            const historyCacheEpoch = advertisedHistoryEpoch && next.blockHistoryEpoch;
            const resetHistory =
              (runtimeChanged && !!advertisedSource && previousSource !== advertisedSource) ||
              (historyCacheEpoch !== undefined &&
                historyCacheEpoch !== nativeCoverage.current.historyCacheEpoch);
            if (resetHistory) {
              // A new boot's explicit source or a cache epoch reset invalidates the old pages.
              nativeCoverage.current = {
                items: [],
                addresses,
                authoritativeTurnIds: [],
                removedTurnIds: [],
                historyCacheEpoch,
                historyRecoveryFailed: nativeCoverage.current.historyRecoveryFailed,
              };
              sourceItems = [];
              historyRequest++;
              itemGeneration++;
              historyRecoveryPending = true;
              setPage(undefined);
            } else if (runtimeChanged && nativeCoverage.current.historyReads) {
              // Fence old requests while keeping displayed history until a source is verified.
              nativeCoverage.current.historyReads = {
                ...nativeCoverage.current.historyReads,
                omissions: undefined,
              };
            }
            liveDelivery.current++;
            if (
              event.type !== "snapshot" &&
              (next.items !== previous.items || next.streamText !== previous.streamText)
            )
              setLiveContentVersion?.((version) => version + 1);
            if (event.type === "snapshot") {
              controlsReadFailed = false;
              controlGeneration++;
              controlRequest++;
              progressPatch = undefined;
              releaseControlReconciliation();
            } else if (event.type === "state") {
              if (next.live) setSettingsObservation?.((observation) => observation + 1);
              const before = previous.live as (Live & Record<string, unknown>) | undefined;
              const revision = next.live?.revision;
              for (const [field, value] of Object.entries(event.payload)) {
                if (JSON.stringify(before?.[field]) === JSON.stringify(value)) continue;
                if (!nativeProgressFields.has(field)) controlGeneration++;
                else if (nativeRevision(revision)) progressPatch?.set(field, { value, revision });
              }
              // A revision reset can represent a replacement native owner even
              // before the rest of its control fields have changed.
              if (
                nativeRevision(before?.revision) &&
                (!nativeRevision(revision) || revision < before.revision)
              )
                controlGeneration++;
            }
            if (next.live) {
              const accepted = liveValue.current;
              const phaseOnly =
                event.type === "state" &&
                "reconciliation" in event.payload &&
                Object.keys(event.payload).length === 1;
              if (event.type === "snapshot") {
                setUsageEpoch?.(JSON.stringify([next.runtimeBootId, next.epoch]));
                streamReady.current = true;
                snapshotSeen = true;
              }
              if (event.type === "snapshot" || (event.type === "state" && !phaseOnly)) {
                const accepted = setLive(
                  { ...next.live, streamText: next.streamText },
                  undefined,
                  false,
                  {
                    completeSnapshot: event.type === "snapshot",
                    replayed: lease.isReplayingParked(),
                  },
                );
                if (event.type === "snapshot" && accepted !== false) noteTransport?.(true);
              } else if (
                (phaseOnly || next.streamText !== previous.streamText) &&
                accepted?.sessionId === id &&
                accepted.runtimeBootId === next.live.runtimeBootId &&
                accepted.executionMode === next.live.executionMode
              ) {
                // A detail read may be ahead of the stream. Keep its controls when a
                // packet observes reconciliation or text without observing controls.
                const projected = {
                  ...accepted,
                  ...(phaseOnly && { reconciliation: next.live.reconciliation }),
                  streamText: next.streamText,
                };
                store.replaceLive(projected);
                setLive(projected, undefined, true);
              }
              const synthetic =
                lease.isReplayingParked() && !!warmReturn?.suppressSyntheticOnline?.();
              if (!synthetic) setOnline(true);
              if (!nativeCoverage.current.historyRecoveryFailed) setError(false);
              if (!controlsReadFailed && !synthetic)
                setControlReady(
                  streamReady.current &&
                    !controlReconciliationPending.current &&
                    !refreshRequired.current,
                );
            }
            if (next.items !== previous.items && !foreignSource) {
              rememberLiveObservations(
                nativeCoverage.current,
                previous.items,
                next.items,
                next.blockSourceScope,
                runtimeChanged,
              );
              if (event.type !== "snapshot" || next.cursor !== previous.cursor) itemGeneration++;
              if (historyRetry !== undefined) scheduleHistory();
              const replace = event.type === "snapshot" && event.payload.replaceItems === true;
              const preserveOutsideCoverage =
                event.type === "snapshot" && event.payload.preserveItemsOutsideCoverage === true;
              const removedTurns = new Set(
                event.type === "snapshot" ? (event.payload.removedTurnIds ?? []) : [],
              );
              const replacedItems =
                replace && !preserveOutsideCoverage
                  ? new Map(sourceItems.map((item) => [sessionStreamItemWireId(item), item]))
                  : undefined;
              const replacedBySnapshot = (item: ConversationEvent) => {
                if (!replacedItems) return false;
                if (item.ephemeral) return true;
                const overlay = replacedItems.get(item.id);
                return (
                  overlay !== undefined &&
                  !verifiedHistoryPrecedesOverlay(
                    item,
                    overlay,
                    nativeCoverage.current.historyPagination,
                  )
                );
              };
              const removedIds =
                event.type === "snapshot" ? addresses.removed(event.payload.removedItemIds) : [];
              const retiredPreviews = new Set(removedIds.map(nativeIdOfClaudeFollowerTool));
              const withdrawn =
                event.type === "item-upsert" &&
                event.payload.ephemeral === true &&
                event.payload.block_identity === null
                  ? event.payload.id
                  : event.type === "text-delta" && event.payload.block_identity === null
                    ? event.payload.itemId
                    : undefined;
              if (withdrawn)
                nativeCoverage.current.observations?.withdrawPreview(addresses.address(withdrawn));
              const removedBySnapshot =
                event.type === "snapshot"
                  ? retireNativeObservations(
                      nativeCoverage.current,
                      event.payload.items ?? [],
                      removedTurns,
                      event.payload.authoritativeTurnIds ?? [],
                      replace && !preserveOutsideCoverage,
                      event.payload.blockSourceScope ?? next.streamBlockSourceScope,
                    )
                  : undefined;
              sourceItems = next.items;
              nativeCoverage.current = {
                items: next.items,
                addresses,
                observations: nativeCoverage.current.observations,
                authoritativeTurnIds:
                  event.type === "snapshot"
                    ? (event.payload.authoritativeTurnIds ?? [])
                    : nativeCoverage.current.authoritativeTurnIds,
                authoritativeBlockScopes:
                  event.type === "snapshot"
                    ? rememberNativeBlockScopes(undefined, event.payload.items ?? [])
                    : nativeCoverage.current.authoritativeBlockScopes,
                snapshotBlockSourceScope:
                  event.type === "snapshot"
                    ? event.payload.blockSourceScope
                    : nativeCoverage.current.snapshotBlockSourceScope,
                removedTurnIds: [
                  ...new Set([...nativeCoverage.current.removedTurnIds, ...removedTurns]),
                ],
                removedItemIds: mergeRemovedConversationItems(
                  nativeCoverage.current.removedItemIds,
                  removedIds,
                  event.type === "snapshot" ? next.items : undefined,
                ),
                preserveItemsOutsideCoverage:
                  event.type === "snapshot"
                    ? preserveOutsideCoverage
                    : nativeCoverage.current.preserveItemsOutsideCoverage,
                historyCacheEpoch: nativeCoverage.current.historyCacheEpoch,
                historyRecoveryFailed: nativeCoverage.current.historyRecoveryFailed,
                historyReads: nativeCoverage.current.historyReads,
                historyPagination: nativeCoverage.current.historyPagination,
              };
              if (next.items.length || replace || withdrawn)
                setPage((page) => ({
                  ...page,
                  events: mergeNativeCoverage(
                    (page?.events ?? []).filter(
                      (item) =>
                        !removedBySnapshot?.(item) &&
                        (!item.ephemeral ||
                          !withdrawn ||
                          item.id !== addresses.address(withdrawn)) &&
                        (!item.ephemeral ||
                          item.kind !== "tool-summary" ||
                          !retiredPreviews.has(item.id)) &&
                        !replacedBySnapshot(item),
                    ),
                    nativeCoverage.current,
                  ),
                  next_cursor: page?.next_cursor,
                  warnings: page?.warnings ?? [],
                }));
            }
            if (
              runtimeChanged ||
              resetHistory ||
              rereadSource ||
              (!foreignSource &&
                advertisedHistoryEpoch &&
                advertisedHistoryEpoch !== historyCacheEpoch)
            )
              readHistory();
            if (event.type === "invalidate") {
              publishSessionInvalidation(client, id, event.payload.domains);
              // History is fetched only when its authoritative index reports a
              // change; token delivery never causes a historical page reload.
              if (event.payload.domains.includes("history")) readHistory();
              store.clearInvalidations();
            }
            return next.cursor ?? false;
          } catch {
            resync();
            return false;
          }
        },
      });
      if (!started && checkpoint && current()) {
        nativeCoverage.current = { items: [], authoritativeTurnIds: [], removedTurnIds: [] };
        sourceItems = [];
        store.reset();
        warmReturn?.onCold();
        connect();
      }
    };
    connect(resume);
    return () => {
      closed = true;
      setRetryingSession((retrying) => (retrying === id ? undefined : retrying));
      warmNavigation.current.park = undefined;
      warmNavigation.current.verifyStop = undefined;
      if (readSettingsControls) readSettingsControls.current = undefined;
      window.clearTimeout(historyRetry);
      window.clearTimeout(resetTimer);
      releaseControlReconciliation();
      streamReady.current = false;
      setControlReady(false);
      closeStream?.();
    };
  }, [
    selected,
    warmStreams,
    warmScope,
    warmNavigation,
    selectionVisit,
    liveValue,
    access?.status,
    access?.protocolVersion,
    access?.historySearch,
    access?.historySearchScope,
    client,
    clear,
    fail,
    accessRef,
    setAccess,
    setLive,
    setOnline,
    setError,
    hasDurablePending,
    readinessEpoch,
    refreshRequired,
    setControlReady,
    setPage,
    setLiveContentVersion,
    setSettingsObservation,
    selection,
    generation,
    streamEpoch,
    workspaceEpoch,
    authorityEpoch,
    noteTransport,
    activeAdmission,
    invalidateControlEvidence,
    liveDelivery,
    readBusy,
    refreshWake,
    streamReady,
    controlReconciliationPending,
    nativeCoverage,
    completeHistoryRead,
    failHistoryRead,
    desktop,
    settingsInFlight,
    readSettingsControls,
    isSettingsWriteActive,
  ]);
  return retryingSession === selected;
}
