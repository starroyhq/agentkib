import { subscribeSessionInvalidation } from "@agentkib/conversation-state";
import { nextQueueObservationOrder } from "./queue-read-order";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Archive,
  ArrowUp,
  CornerDownRight,
  ListEnd,
  ListPlus,
  Paperclip,
  Pause,
  Pencil,
  Play,
  RotateCw,
  Trash2,
} from "lucide-react";
import {
  ApiError,
  sessionMessageFits,
  sessionMessageLimit,
  type Access,
  type ConversationSessionSummary,
  type Live,
  type ResolvedHistoryReference,
  type SessionCapabilities,
  type SessionQueue,
  type WebClient,
} from "@agentkib/web-client";
import {
  canDeleteLockedQueue,
  canReadSessionQueue,
  lockedClaudeQueue,
  moveQueuedItemUp,
  queueActionGranted,
  queueAccessGranted,
  queueItemOutstanding,
  queueItemPending,
  queueItemPreview,
  queueResumeAccessGranted,
  reorderableQueueItems,
  sessionQueuePanel,
  type SessionQueuePanelAgent,
} from "../../agents/session-queue";
import type { InteractionLocale } from "../../interaction-model";
import { isSendEnter, useEnterSends } from "../../session-composer-input";
import { resolveSessionProvider } from "../../session-provider";
import { retryBusyRead } from "../../session-read-retry";
import { useSessionPlatform } from "../../session-platform";
import { sessionCopy, sessionCopyForSurface, sessionReason } from "./session-copy";
import { sessionAgentCopy } from "./session-agent-copy";
import { composerLayoutCopy } from "./composer-layout-copy";
import { InlineQueueRecoveryContext } from "./inline-queue-context";
import { useQueueReadAccess } from "./queue-read-access";
export { InlineQueueRecoveryContext } from "./inline-queue-context";
import { latestSessionSchedule } from "./session-unavailable-slot";
import {
  isQueueResumable,
  nextInlineQueueReadVersion,
  sessionStopPausesQueue,
  type InlineQueueSnapshot,
} from "./inline-queue-state";
import "./inline-send-queue.css";
import {
  bindQueueAction,
  matchesQueueRead,
  queueWriteAllowed,
  queueWriteGrant,
} from "./queue-write-grant";

type QueueControl = "update" | "delete" | "reorder" | "steer" | "pause" | "resume";
type QueueAction = `queue-${QueueControl}`;
type QueueFields = { queuedSubmissionId?: string; queuedSubmissionIds?: string[]; text?: string };

type SendQueueSession = {
  selected: string;
  client: WebClient;
  current?: ConversationSessionSummary;
  capabilities?: SessionCapabilities;
  runSessionAction: (action: QueueAction | "queue-add", fields?: QueueFields) => Promise<unknown>;
  blocksOutcome?: (action: QueueAction) => boolean;
  busy: boolean;
  online: boolean;
  controlReady: boolean;
  locale: InteractionLocale;
  access?: Access | null;
  live?: Live;
};

export function SessionSendQueue({
  agent,
  session,
  composerLocked = false,
  onQueueHeld,
  reloadSignal = 0,
  onSnapshotChange,
}: {
  agent: SessionQueuePanelAgent;
  session: SendQueueSession;
  composerLocked?: boolean;
  onQueueHeld?: (sessionId: string | undefined) => void;
  reloadSignal?: number;
  onSnapshotChange?: (snapshot: InlineQueueSnapshot | undefined) => void;
}) {
  const {
    kind,
    copy: { unavailableReason },
    components: { Button, Textarea },
  } = useSessionPlatform();
  const {
    selected,
    client,
    capabilities,
    runSessionAction,
    blocksOutcome,
    busy,
    online,
    controlReady,
    locale,
    access,
    live,
  } = session;
  const limit = sessionMessageLimit(access?.messageTextLimitBytes, live?.messageTextLimitBytes);
  const copy = sessionCopyForSurface(locale, kind);
  const agentCopy = sessionAgentCopy[locale];
  const panel = sessionQueuePanel(
    agent,
    resolveSessionProvider({ id: selected, agent }, capabilities),
    live?.sessionId === selected ? live.executionMode : undefined,
  );
  const serial = panel?.serial === true;
  const locked = composerLocked || (live?.sessionId === selected && lockedClaudeQueue(live));
  const schedule = latestSessionSchedule(selected, live, capabilities);
  const stopPausesQueue = sessionStopPausesQueue(capabilities, selected);
  // A stop-pauses-queue host can pause or drain its queue at idle without projecting live.schedule.
  const stopPauseIdle =
    stopPausesQueue && live?.sessionId === selected ? live.status === "idle" : undefined;
  // An automatic queue can drain at a turn boundary without a local action.
  const automaticTurn =
    (panel?.automatic || serial) && live?.sessionId === selected ? live.turnId : undefined;
  const queueList =
    capabilities?.sessionId === selected ? capabilities.features["queue-list"] : undefined;
  const queueReadUnavailable = queueList?.available === false;
  const queueReadUnsupported = capabilities?.sessionId === selected && queueList === undefined;
  const readable =
    canReadSessionQueue(panel, selected, capabilities, access) &&
    (!panel?.automatic || queueList?.available === true);
  const permitted = !!panel && queueAccessGranted(access);
  const { scope, generation, blocked, released, reason, canRetainReleased } = useQueueReadAccess(
    session,
    permitted,
    panel?.readBindingRefusals,
  );
  const bootId = access?.bootId;
  const deviceId = access?.device?.id;
  const runtimeBootId = live?.sessionId === selected ? live.runtimeBootId : undefined;
  const [manual, setManual] = useState<{
    scope: typeof scope;
    reason?: string;
    sequence: number;
  }>();
  const startedManual = useRef<typeof manual>(undefined);
  const activeRead = useRef<AbortController>(undefined);
  const [activeReadVersion, setActiveReadVersion] = useState(0);
  const manualRead =
    !blocked &&
    permitted &&
    !readable &&
    queueReadUnavailable &&
    manual?.scope === scope &&
    manual.reason === reason
      ? manual
      : undefined;
  const requestManual = () => {
    activeRead.current?.abort();
    setManual({ scope, reason, sequence: nextInlineQueueReadVersion() });
  };
  const mayDisplayRows = blocked ? canRetainReleased : readable || !!manualRead;
  const authority = useMemo(
    () => ({ scope, agent, mayDisplayRows }),
    [scope, agent, mayDisplayRows],
  );
  const [snapshot, setSnapshot] = useState<{
    authority: typeof authority;
    readKey: string;
    readVersion: number;
    queue?: SessionQueue;
    grant?: ReturnType<typeof queueWriteGrant>;
    error?: "too-large" | "unavailable";
    retryable?: boolean;
  }>();
  const [edit, setEdit] = useState<{ readVersion: number; id: string; text: string }>();
  const composing = useRef(false);
  const enterSaves = useEnterSends();
  const [operation, setOperation] = useState(false);
  const [reload, setReload] = useState(0);
  const readEnabled = permitted && !blocked && readable;
  useLayoutEffect(() => {
    // Returning to the same refusal does not reopen a completed manual read.
    if (manual && !manualRead) setManual(undefined);
  }, [manual, manualRead]);
  const refreshQueue = useCallback(() => {
    activeRead.current?.abort();
    setReload((n) => n + 1);
  }, []);
  const readKey = JSON.stringify([
    generation,
    manualRead
      ? [manualRead.sequence]
      : [reload, reloadSignal, automaticTurn, schedule?.revision, schedule?.paused, stopPauseIdle],
  ]);
  const current = snapshot?.authority === authority ? snapshot : undefined;
  const queue = mayDisplayRows ? current?.queue : undefined;
  // Dispatch is tracked by the active turn. Keep the full snapshot when verifying a locked writer.
  const rows =
    panel?.hideDispatchedInline && !locked
      ? queue?.data.filter((item) => item.status !== "dispatched")
      : queue?.data;
  const error =
    current?.error === "too-large" ? copy.queueTooLarge : current?.error && copy.unavailableQueue;
  const settled =
    online && !blocked && current?.readKey === readKey && current.readVersion === activeReadVersion;
  const writeGrant =
    readEnabled && settled && current.grant?.isCurrent() ? current.grant : undefined;
  const queueWrite = writeGrant?.isCurrent;
  const lastKnown = !!rows?.length && !queueWrite;
  const activeEdit = queueWrite && edit?.readVersion === current?.readVersion ? edit : undefined;
  const editing = activeEdit?.id;
  const text = activeEdit?.text ?? "";
  useEffect(() => {
    composing.current = false;
  }, [editing, authority]);
  // The live state changes with every streamed chunk; the queue is read again only when the
  // host says it changed. DSH reports a queued message before the host has finished the
  // control that queued it, and the host turns reads away until then, so a settled control
  // ("receipts") is a reason to read again too.
  useEffect(() => {
    if (!readEnabled) return;
    return subscribeSessionInvalidation(client, (id, domains) => {
      if (
        scope.readCurrent(generation) &&
        (!id || id === selected) &&
        (domains.includes("queue") || domains.includes("receipts"))
      )
        refreshQueue();
    });
  }, [client, selected, readEnabled, scope, generation, refreshQueue]);
  useLayoutEffect(() => {
    if ((!readEnabled && !manualRead) || !online || !scope.readCurrent(generation)) return;
    if (manualRead && startedManual.current === manualRead) return;
    if (manualRead) startedManual.current = manualRead;
    const abort = new AbortController();
    activeRead.current = abort;
    const readVersion = nextInlineQueueReadVersion();
    const started = nextQueueObservationOrder();
    // A same-key refresh still starts a new observation and must revoke the previous write grant.
    setActiveReadVersion(readVersion);
    const isCurrent = (read?: number) =>
      !abort.signal.aborted && scope.readCurrent(generation, read);
    retryBusyRead(() => client.sessionQueue(selected, agent, abort.signal), abort.signal).then(
      (value) => {
        if (!isCurrent(started)) return;
        if (!matchesQueueRead(value, selected)) {
          scope.invalidateQueue();
          setSnapshot((prior) => ({
            authority,
            readKey,
            readVersion,
            queue: prior?.authority === authority ? prior.queue : undefined,
            error: "unavailable",
            retryable: true,
          }));
          return;
        }
        setSnapshot({
          authority,
          readKey,
          readVersion,
          queue: value,
          grant: readEnabled
            ? queueWriteGrant(scope, selected, generation, started, abort.signal, value)
            : undefined,
        });
      },
      (reason) => {
        if (!isCurrent()) return;
        if (scope.rejectQueueRead(reason, started, panel?.readBindingRefusals)) return;
        // Keep the last known items in view; the note says they may be out of date.
        setSnapshot((prior) => ({
          authority,
          readKey,
          readVersion,
          queue: prior?.authority === authority ? prior.queue : undefined,
          retryable:
            !(reason instanceof ApiError) ||
            (reason.code !== "queue_too_large" && reason.status !== 401 && reason.status !== 403),
          error:
            reason instanceof ApiError && reason.code === "queue_too_large"
              ? "too-large"
              : "unavailable",
        }));
      },
    );
    return () => abort.abort();
  }, [
    client,
    selected,
    agent,
    readEnabled,
    manualRead,
    online,
    readKey,
    authority,
    scope,
    generation,
    panel?.readBindingRefusals,
  ]);
  const queuePaused = queue?.paused === true || queue?.requiresResume === true;
  const queueHeld =
    !blocked &&
    serial &&
    (queuePaused || queue?.data.some((item) => !item.archived) || schedule?.paused === true);
  useLayoutEffect(() => {
    if (!queueHeld || !onQueueHeld) return;
    onQueueHeld(selected);
    return () => onQueueHeld(undefined);
  }, [onQueueHeld, queueHeld, selected]);
  const queueActionAvailable = (action: QueueControl) =>
    !!(
      queueActionGranted(panel, action, access) &&
      capabilities?.sessionId === selected &&
      capabilities.features[`queue-${action}`]?.available
    );
  const hasRows = !!rows?.length;
  const hasPendingItems = !!queue?.data.some(queueItemOutstanding);
  const retryRead = !blocked && online && !locked && current?.retryable === true;
  const retry = () => {
    if (manualRead) requestManual();
    else refreshQueue();
  };
  const resumeQueue = isQueueResumable({
    sessionId: selected,
    access,
    live,
    capabilities,
    queue,
    queueActionAllowed: stopPausesQueue
      ? queueResumeAccessGranted(panel, access)
      : queueActionGranted(panel, "resume", access),
    readError: !queueWrite,
    requireExperimental: stopPausesQueue,
  });
  const queueAction = resumeQueue ? "resume" : "pause";
  const toggleQueue =
    !stopPausesQueue &&
    !blocked &&
    !locked &&
    rows?.some((item) => !item.archived) &&
    !error &&
    schedule?.reason !== "released" &&
    live?.state?.lease.reason !== "takeover-unconfirmed" &&
    (resumeQueue || (!queuePaused && queueActionAvailable("pause")));
  const reportInlineRecovery = useContext(InlineQueueRecoveryContext);
  const inlineRecovery =
    !stopPausesQueue && ((resumeQueue && toggleQueue) || (hasRows && retryRead));
  useLayoutEffect(() => {
    if (!inlineRecovery || !reportInlineRecovery) return;
    reportInlineRecovery(selected);
    return () => reportInlineRecovery(undefined);
  }, [inlineRecovery, reportInlineRecovery, selected]);
  const hasPanel = Boolean(panel);
  const snapshotFresh = !!queueWrite;
  const snapshotReadVersion = current?.readVersion ?? 0;
  useLayoutEffect(() => {
    onSnapshotChange?.(
      hasPanel && (readable || blocked)
        ? {
            sessionId: selected,
            bootId,
            deviceId,
            runtimeBootId,
            queue,
            hasPendingItems,
            error: blocked ? (released ? copy.queueReleased : copy.queueReadFailed) : error,
            fresh: snapshotFresh,
            retryRead,
            readVersion: snapshotReadVersion,
            isCurrent: queueWrite,
            writeGrant,
          }
        : undefined,
    );
  }, [
    onSnapshotChange,
    hasPanel,
    readable,
    blocked,
    released,
    copy.queueReleased,
    copy.queueReadFailed,
    selected,
    bootId,
    deviceId,
    runtimeBootId,
    queue,
    hasPendingItems,
    error,
    snapshotFresh,
    retryRead,
    snapshotReadVersion,
    queueWrite,
    writeGrant,
  ]);
  useLayoutEffect(
    () => () => {
      onSnapshotChange?.(undefined);
    },
    [onSnapshotChange],
  );
  if (!panel) return null;
  const reorderable = reorderableQueueItems(rows, panel);
  const enabled = (action: QueueControl) =>
    !!(
      access?.experimentalEnabled &&
      !busy &&
      !operation &&
      online &&
      (locked
        ? action === "delete" && canDeleteLockedQueue(live, capabilities, access)
        : controlReady) &&
      queueWrite &&
      !blocksOutcome?.(`queue-${action}`) &&
      queueActionAvailable(action)
    );
  async function run(action: QueueControl, fields?: QueueFields) {
    const operation = `queue-${action}` as const;
    const bound = bindQueueAction(operation, writeGrant, fields);
    if (!bound || !queueWriteAllowed(operation, bound, selected, client) || !enabled(action))
      return;
    setOperation(true);
    try {
      if (await runSessionAction(operation, bound)) {
        setEdit(undefined);
        if (
          serial ||
          action === "pause" ||
          action === "resume" ||
          (action === "reorder" && !panel?.automatic)
        )
          refreshQueue();
      }
    } finally {
      setOperation(false);
    }
  }
  const releaseNotice = (released || (lastKnown && hasRows && queuePaused)) && (
    <p role={released ? "status" : undefined} className="mx-4 py-1 text-xs text-muted-foreground">
      {released && copy.queueReleased}
      {hasRows && queuePaused && (
        <>
          {released ? " · " : ""}
          {agentCopy.queuePaused}
        </>
      )}
    </p>
  );
  if (released && !hasRows) return releaseNotice;
  if (blocked && !released)
    return permitted ? (
      <p role="status" className="mx-4 text-xs text-muted-foreground">
        {reason
          ? sessionReason(locale, reason, kind, unavailableReason).text
          : copy.queueReadFailed}
      </p>
    ) : null;
  if (!released && !readable && !manualRead) {
    if (locked) return null;
    if (queueReadUnsupported)
      return <p className="mx-4 text-xs text-muted-foreground">{copy.queueUnsupported}</p>;
    if (queueReadUnavailable && permitted)
      return (
        <div role="status" className="mx-4 flex items-center gap-2 text-xs text-muted-foreground">
          <span>
            {reason && panel.readBindingRefusals
              ? sessionReason(locale, reason, kind, unavailableReason).text
              : copy.queueReadFailed}
          </span>
          <Button type="button" size="sm" variant="ghost" onClick={requestManual}>
            {composerLayoutCopy[locale].retry}
          </Button>
        </div>
      );
    return null;
  }
  if (!hasRows && !retryRead) return null;
  const showResume = toggleQueue && resumeQueue;
  const ActionIcon = retryRead ? RotateCw : showResume ? Play : Pause;
  const retryLabel = composerLayoutCopy[locale].retry;
  const actionLabel = retryRead
    ? retryLabel
    : showResume
      ? agentCopy.resumeQueueAction
      : agentCopy.pauseQueue;
  const compactLabel = retryRead ? actionLabel : agentCopy.queueShort;
  const actionEnabled = retryRead ? settled : enabled(queueAction);
  const showBay = !stopPausesQueue && (toggleQueue || retryRead);
  const inlineRetryOnly = stopPausesQueue && retryRead;
  const isPausedVisual = released
    ? queuePaused
    : (lastKnown && queuePaused) ||
      (stopPausesQueue
        ? hasRows &&
          schedule?.paused !== false &&
          !retryRead &&
          (queuePaused || (schedule?.paused === true && schedule.reason !== "released"))
        : showResume);
  const showRowNumbers = stopPausesQueue || showBay;
  let queuePosition = 0;
  return (
    // Opaque: the conversation scrolls behind the composer area.
    <div
      role="region"
      aria-label={copy.queue}
      data-tone={retryRead ? "retry" : isPausedVisual ? "paused" : "running"}
      className={`inline-send-queue @container overflow-hidden border bg-card text-sm ${composerLocked ? "rounded-2xl" : "mx-4 -mb-6 rounded-t-2xl border-b-0"}`}
    >
      {releaseNotice}
      <div className={`grid ${showBay ? "grid-cols-[auto_minmax(0,1fr)]" : "grid-cols-1"}`}>
        {showBay && (
          <div className="inline-queue-control flex w-14 flex-col border-r @min-[460px]:w-auto">
            <button
              type="button"
              className="flex min-h-10 flex-1 flex-col items-center justify-center gap-0.5 px-1 text-[11px] leading-none font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset @min-[460px]:flex-row @min-[460px]:gap-1.5 @min-[460px]:px-3 @min-[460px]:text-xs"
              aria-label={actionLabel}
              title={actionEnabled ? actionLabel : undefined}
              disabled={!actionEnabled}
              onClick={() => {
                if (retryRead) retry();
                else void run(queueAction);
              }}
            >
              <ActionIcon
                size={14}
                aria-hidden="true"
                className={showResume ? "shrink-0 fill-current" : "shrink-0"}
              />
              <span aria-hidden="true" className="@min-[460px]:hidden">
                {compactLabel}
              </span>
              <span aria-hidden="true" className="hidden @min-[460px]:inline">
                {actionLabel}
              </span>
            </button>
            {!composerLocked && <div aria-hidden="true" className="h-6 shrink-0" />}
          </div>
        )}
        <div className="min-w-0">
          <ul aria-label={copy.queue} className="inline-queue-items divide-y empty:hidden">
            {rows?.map((item, index) => {
              const archived = item.archived === true;
              if (!archived) queuePosition++;
              const pending = queueItemPending(item, panel);
              const preview = archived ? item.text : queueItemPreview(item.text);
              const itemStatus = archived
                ? copy.queueArchived
                : item.status === "unknown"
                  ? agentCopy.queueItemUnconfirmed
                  : item.reason && panel.itemStatusReasons?.includes(item.reason)
                    ? sessionReason(locale, item.reason, kind, unavailableReason).text
                    : undefined;
              const editable =
                !archived && (pending || (!panel.strictItemActions && !serial && !panel.automatic));
              const removable = panel.strictItemActions
                ? (item.actions?.delete?.available ?? pending)
                : editable ||
                  (item.status === "unknown" &&
                    (!panel.automatic || item.actions?.delete?.available));
              const editableText =
                editable && !item.hasAttachments && item.actions?.update?.available !== false;
              const canEdit = editableText && enabled("update");
              const canSave = canEdit && !!text.trim() && sessionMessageFits(text, limit);
              const canRemove =
                enabled("delete") &&
                (archived
                  ? item.actions?.delete?.available === true
                  : (locked ? item.status === "pending" : removable) &&
                    item.actions?.delete?.available !== false);
              const removeLabel = archived ? copy.queueDiscardArchived : copy.queueDelete;
              const canSteer =
                pending &&
                enabled("steer") &&
                (panel.strictItemActions
                  ? item.actions?.steer?.available === true
                  : item.actions?.steer?.available !== false);
              const reorderIndex = reorderable.findIndex((entry) => entry.id === item.id);
              const canMoveUp = reorderIndex > 0 && enabled("reorder");
              return (
                <li
                  key={item.id}
                  className={`flex min-h-10 min-w-0 items-center pr-2 pl-2.5 @min-[460px]:gap-1 @min-[460px]:pr-2.5 @min-[460px]:pl-3 ${locked && !canRemove ? "text-muted-foreground" : ""}`}
                >
                  {archived ? (
                    <Archive
                      size={16}
                      aria-hidden="true"
                      className="mr-1 shrink-0 text-muted-foreground"
                    />
                  ) : showRowNumbers ? (
                    <span
                      aria-hidden="true"
                      className="inline-queue-number mr-1 inline-flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold tabular-nums @min-[460px]:mr-0"
                    >
                      {queuePosition}
                    </span>
                  ) : (
                    <ListEnd
                      size={16}
                      aria-hidden="true"
                      className="mr-1 shrink-0 text-muted-foreground"
                    />
                  )}
                  {!locked && editing === item.id && editableText ? (
                    <form
                      className="flex min-w-0 flex-1 items-center gap-2 py-1"
                      onSubmit={(event) => {
                        event.preventDefault();
                        if (canSave) void run("update", { queuedSubmissionId: item.id, text });
                      }}
                    >
                      <Textarea
                        aria-label={copy.text}
                        className="max-h-40 min-w-0 flex-1 resize-y overflow-y-auto"
                        value={text}
                        autoFocus
                        onChange={(event) =>
                          current &&
                          setEdit({
                            readVersion: current.readVersion,
                            id: item.id,
                            text: event.target.value,
                          })
                        }
                        onCompositionStart={() => {
                          composing.current = true;
                        }}
                        onCompositionEnd={() => {
                          composing.current = false;
                        }}
                        onBlur={() => {
                          composing.current = false;
                        }}
                        onKeyDown={(event) => {
                          if (event.key === "Escape") {
                            setEdit(undefined);
                            return;
                          }
                          if (!enterSaves || !isSendEnter(event, composing.current)) return;
                          event.preventDefault();
                          if (!event.repeat && canSave) event.currentTarget.form?.requestSubmit();
                        }}
                      />
                      <Button type="submit" size="sm" variant="outline" disabled={!canSave}>
                        {copy.queueSave}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => setEdit(undefined)}
                      >
                        {copy.cancel}
                      </Button>
                    </form>
                  ) : (
                    <>
                      {/* DSH edits text only, so a message with images can be withdrawn but not edited. */}
                      {item.hasAttachments && (
                        <span className="mr-1 shrink-0 text-muted-foreground @min-[460px]:mr-0">
                          <Paperclip size={14} role="img" aria-label={copy.queueAttachments} />
                        </span>
                      )}
                      <span
                        className={`mr-1 min-w-0 flex-1 @min-[460px]:mr-0 ${archived ? "max-h-24 overflow-y-auto py-2 whitespace-pre-wrap wrap-anywhere" : "truncate"}`}
                        title={preview}
                      >
                        {preview || (item.hasAttachments ? "" : item.id)}
                      </span>
                      {itemStatus && (
                        <span
                          role="status"
                          className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground"
                        >
                          {itemStatus}
                        </span>
                      )}

                      {!archived &&
                        !locked &&
                        (!panel.automatic || panel.actions.includes("steer")) && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="size-7 shrink-0 text-muted-foreground @min-[460px]:size-8"
                            aria-label={copy.queueSteerItem}
                            title={canSteer ? copy.queueSteerItem : undefined}
                            disabled={!canSteer}
                            onClick={() =>
                              canSteer && void run("steer", { queuedSubmissionId: item.id })
                            }
                          >
                            <CornerDownRight size={16} aria-hidden="true" />
                          </Button>
                        )}

                      <Button
                        type="button"
                        variant="ghost"
                        size={archived ? "sm" : "icon"}
                        className={
                          archived
                            ? "shrink-0 text-muted-foreground"
                            : "size-7 shrink-0 text-muted-foreground @min-[460px]:size-8"
                        }
                        aria-label={removeLabel}
                        title={canRemove ? removeLabel : undefined}
                        disabled={!canRemove}
                        onClick={() =>
                          canRemove && void run("delete", { queuedSubmissionId: item.id })
                        }
                      >
                        {archived ? removeLabel : <Trash2 size={16} aria-hidden="true" />}
                      </Button>

                      {!archived && !locked && (
                        <>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="size-7 shrink-0 text-muted-foreground @min-[460px]:size-8"
                            aria-label={copy.queueUp}
                            title={canMoveUp ? copy.queueUp : undefined}
                            disabled={!canMoveUp}
                            onClick={() =>
                              canMoveUp &&
                              void run("reorder", {
                                queuedSubmissionIds: moveQueuedItemUp(reorderable, reorderIndex),
                              })
                            }
                          >
                            <ArrowUp size={16} aria-hidden="true" />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="size-7 shrink-0 text-muted-foreground @min-[460px]:size-8"
                            aria-label={copy.queueEditItem}
                            title={canEdit ? copy.queueEditItem : undefined}
                            disabled={!canEdit}
                            onClick={() =>
                              canEdit &&
                              queueWrite?.() &&
                              current &&
                              setEdit({
                                readVersion: current.readVersion,
                                id: item.id,
                                text: item.text ?? "",
                              })
                            }
                          >
                            <Pencil size={16} aria-hidden="true" />
                          </Button>
                        </>
                      )}
                      {inlineRetryOnly && index === 0 && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="size-7 shrink-0 text-muted-foreground @min-[460px]:size-8"
                          aria-label={retryLabel}
                          title={settled ? retryLabel : undefined}
                          disabled={!settled}
                          onClick={retry}
                        >
                          <RotateCw size={15} aria-hidden="true" />
                        </Button>
                      )}
                    </>
                  )}
                </li>
              );
            })}
          </ul>
          {error &&
            (inlineRetryOnly && !hasRows ? (
              <div className="flex min-h-10 items-center justify-between gap-2 px-3 py-1.5">
                <p role="status" className="min-w-0 truncate text-xs text-muted-foreground">
                  {error}
                </p>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  className="h-[26px] shrink-0 gap-1 rounded-[7px] px-2.5 text-xs font-medium"
                  disabled={!settled}
                  onClick={retry}
                >
                  <RotateCw size={12} aria-hidden="true" />
                  {retryLabel}
                </Button>
              </div>
            ) : (
              <p
                role="status"
                className={
                  hasRows
                    ? "sr-only"
                    : "flex min-h-10 items-center px-3 py-2.5 text-xs text-muted-foreground"
                }
              >
                {error}
              </p>
            ))}
          {!composerLocked && <div aria-hidden="true" className="h-6 shrink-0" />}
        </div>
      </div>
    </div>
  );
}

/** Queue controls for a basic composer. The current session and device own the pending draft. */
export function useBasicSendQueue(
  session: SendQueueSession & {
    current?: ConversationSessionSummary;
    historyReferences?: readonly ResolvedHistoryReference[];
    message: string;
    setMessage(value: string): void;
  },
) {
  const {
    components: { Button },
  } = useSessionPlatform();
  const {
    access,
    busy,
    capabilities,
    runSessionAction: dispatch,
    controlReady,
    current,
    historyReferences = [],
    live,
    locale,
    message,
    online,
    selected,
    setMessage,
  } = session;
  const panel =
    current?.id === selected
      ? sessionQueuePanel(current.agent, resolveSessionProvider(current, capabilities))
      : undefined;
  if (panel?.surface !== "basic") return {};

  const text = message.trim();
  const limit = sessionMessageLimit(access?.messageTextLimitBytes, live?.messageTextLimitBytes);
  const readable = canReadSessionQueue(panel, selected, capabilities, access);
  const canQueue =
    access?.experimentalEnabled &&
    online &&
    !busy &&
    controlReady &&
    readable &&
    queueActionGranted(panel, "add", access) &&
    capabilities?.features["queue-add"]?.available === true &&
    !!text &&
    sessionMessageFits(text, limit) &&
    !historyReferences.length;
  const label = sessionCopy[locale].queueAdd;
  return {
    list: (
      <SessionSendQueue
        key={JSON.stringify([selected, access?.bootId, access?.device?.id])}
        agent={panel.agent}
        session={session}
      />
    ),
    action: panel.actions.includes("add") && (
      <Button
        type="button"
        variant="ghost"
        size="icon"
        aria-label={label}
        title={canQueue ? label : undefined}
        disabled={!canQueue}
        onClick={() => {
          if (canQueue)
            void dispatch("queue-add", { text }).then((result) => {
              if (result) setMessage("");
            });
        }}
      >
        <ListPlus size={16} aria-hidden="true" />
      </Button>
    ),
  };
}
