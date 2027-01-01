import {
  useQueueResumeFeedback,
  type QueueResumeHold,
  type QueueResumeObservation,
} from "./queue-resume-feedback";
import { subscribeSessionInvalidation } from "@agentkib/conversation-state";
import { nextQueueObservationOrder } from "./queue-read-order";
import {
  bindQueueAction,
  matchesQueueRead,
  queueWriteAllowed,
  queueWriteGrant,
} from "./queue-write-grant";
import { permanentDeleteButtonClassName, SessionDeleteImpact } from "./session-delete-impact";
import {
  ApiError,
  sessionMessageFits,
  sessionMessageLimit,
  sessionManagementCapabilities,
  type Access,
  type ConversationSessionSummary,
  type Live,
  type ManagedOptions,
  type SessionAction,
  type SessionActionBody,
  type SessionActionResult,
  type SessionCapabilities,
  type SessionQueue,
  type SessionQueueAction,
  type SessionSettings,
  type WebClient,
} from "@agentkib/web-client";
import { ShieldAlert } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  canReadSessionQueue,
  moveQueuedItemUp,
  queueActionGranted,
  queueAccessGranted,
  queueItemPending,
  queueItemPreview,
  sessionQueuePlacement,
  reorderableQueueItems,
} from "../../agents/session-queue";
import { ComposerModelPicker } from "../../composer-model-picker";
import { sessionComposerSurface } from "../../session-composer-access";
import { sessionTurnStatus } from "../../session-turn-status";
import { activeSettingsEvidence, settingsTurnLocked } from "../../session-settings-access";
import type { InteractionLocale } from "../../interaction-model";
import { useSessionPlatform } from "../../session-platform";
import { resolveSessionProvider } from "../../session-provider";
import { nativeAppControlsSession } from "../../agents/codex/settings-ownership";
import { composerSettingsStatus } from "./composer-layout-copy";
import {
  OperationCopy,
  OperationDisclosure,
  OperationGroup,
  OperationRow,
} from "./operation-layout";
import { sessionQueueRecoveryCopy } from "./session-unavailable-slot";
import { blockedWhileCompacting } from "./session-activity";
import {
  latestSessionSchedule,
  personStoppedQueue,
  sessionStopPausesQueue,
  nextInlineQueueReadVersion,
} from "./inline-queue-state";
import { queuePauseReason, type QueueResumeIntent } from "./queue-pause-recovery";
import { sessionAgentCopy } from "./session-agent-copy";
import { archiveQueueCopy } from "./archive-queue-copy";
import {
  runDirectArchiveDiscard,
  type ArchiveDiscardResult,
  type QueueReadSettlement,
} from "./archive-queue-discard";
import {
  classifyArchivedDiscard,
  classifyUnverifiedQueueItem,
  partitionQueueItems,
} from "./archive-queue-model";
import { ArchiveCopyButton, ArchiveQueueTray } from "./archive-queue-tray";
import "./inline-send-queue.css";
import { CLAUDE_MISSING_HISTORY_REASON } from "../../reason-code-presentation";
import { sessionDeleteDetail } from "../../agents/session-delete-copy";
import { sessionCopyForSurface, sessionReason } from "./session-copy";
import { webLayoutCopy } from "./web-layout-copy";
import { useQueueReadAccess } from "./queue-read-access";

type ActionFields = Omit<
  Partial<SessionActionBody>,
  "requestId" | "bootId" | "sessionId" | "expectedRevision"
>;

export type SessionToolsProps = {
  open?: boolean;
  onOpenChange?: (value: boolean) => void;
  showTrigger?: boolean;
  ownership?: ReactNode;
  shortcuts?: ReactNode;
  sessionInfo?: ReactNode;
};

type SessionToolsSession = {
  blocksOutcome?(action: SessionAction): boolean;
  current?: ConversationSessionSummary;
  selected: string;
  client: WebClient;
  capabilities?: SessionCapabilities;
  runSessionAction(
    action: SessionAction,
    fields?: ActionFields,
  ): Promise<SessionActionResult | undefined>;
  discardArchivedQueueItem?: (fields?: ActionFields) => Promise<ArchiveDiscardResult>;
  busy: boolean;
  online: boolean;
  controlReady: boolean;
  locale: InteractionLocale;
  access?: Access | null;
  live?: Live;
  refresh(manual: boolean): Promise<unknown>;
  notice?: string;
  noticeSource?: string;
  noticeReason?: string;
  queueResumeObservation?: QueueResumeObservation;
  queueResumeHold?: QueueResumeHold;
  clearQueueResumeNotice?: (observation: QueueResumeObservation) => void;
  settingsNotice?: {
    status: "writing" | "uncertain" | "notDispatched";
    reason?: string;
  };
  t: { notDispatched: string };
};

export function SessionTools({
  session,
  onNavigate,
  open: controlledOpen,
  onOpenChange,
  showTrigger = true,
  ownership,
  shortcuts,
  sessionInfo,
}: SessionToolsProps & { session: SessionToolsSession; onNavigate(sessionId?: string): void }) {
  const {
    kind,
    copy: { unavailableReason },
    components: {
      Button,
      Input,
      Textarea,
      SessionDialog,
      Disclosure,
      DisclosureSummary,
      touchTargetClassName,
    },
    controls: { restrictedModelControls },
  } = useSessionPlatform();
  const {
    current,
    selected,
    client,
    capabilities,
    runSessionAction,
    discardArchivedQueueItem,
    busy,
    online,
    controlReady,
    locale,
    access,
    live,
    refresh,
    settingsNotice,
    t,
  } = session;
  const limit = sessionMessageLimit(access?.messageTextLimitBytes, live?.messageTextLimitBytes);
  const copy = sessionCopyForSurface(locale, kind);
  const explainReason = (reason?: string) => sessionReason(locale, reason, kind, unavailableReason);
  const agentCopy = sessionAgentCopy[locale];
  const archiveCopy = archiveQueueCopy[locale];
  const provider = resolveSessionProvider(current, capabilities);
  const stopPausesQueue = sessionStopPausesQueue(capabilities, selected);
  const lan = client?.connection?.type === "lan-http";
  const registeredQueue = sessionQueuePlacement(
    session,
    provider,
    !!access && sessionComposerSurface(current, access) === "managed",
    stopPausesQueue,
  );
  const operationsQueue =
    provider?.operations.execution && registeredQueue?.surface === "operations"
      ? registeredQueue
      : undefined;
  const queueAgent = operationsQueue?.agent;
  // LAN Codex capabilities only grant queue actions for this device's own waiting item.
  const lanWaitQueue = lan && operationsQueue?.connection === "native-app";
  const queueReadable = lanWaitQueue
    ? access?.status === "approved" &&
      access.device?.send === true &&
      capabilities?.sessionId === selected &&
      capabilities.features["queue-list"]?.available === true
    : canReadSessionQueue(operationsQueue, selected, capabilities, access);
  const queuePermitted =
    !!operationsQueue &&
    (lanWaitQueue
      ? access?.status === "approved" && access.device?.send === true
      : queueAccessGranted(access));
  const {
    scope: queueScope,
    generation: queueGeneration,
    archivedRevokedSince,
    released: queueReleased,
    blocked: queueBlocked,
    reason: queueRefusal,
    canRetainReleased,
  } = useQueueReadAccess(session, queuePermitted, operationsQueue?.readBindingRefusals);
  const mayDisplayQueue = queueBlocked ? canRetainReleased : queueReadable;
  const queueAuthority = useMemo(
    () => ({ scope: queueScope, mayDisplayQueue }),
    [queueScope, mayDisplayQueue],
  );
  const isClaude = current?.agent === "claude-code";
  const modelsInOperations = restrictedModelControls === "operation-panel";
  const modelAccessMode = modelsInOperations ? access?.device?.accessMode : undefined;
  const modelProvider = provider && "models" in provider ? provider : undefined;
  const limitedSettings =
    modelsInOperations &&
    modelProvider?.composer?.modelPicker === true &&
    (modelProvider.connection?.kind === "native-app" ||
      modelProvider.models.selection === "variants") &&
    modelAccessMode !== "full";
  const [context, setContext] = useState<unknown>();
  const [localOpen, setLocalOpen] = useState(false);
  const open = controlledOpen ?? localOpen;
  function setOpen(value: boolean) {
    setLocalOpen(value);
    onOpenChange?.(value);
  }
  const layout = webLayoutCopy[locale];
  const [revision, setRevision] = useState(0);
  const activeRead = useRef<AbortController>(undefined);
  const loadQueueRef = useRef<(() => Promise<QueueReadSettlement>) | undefined>(undefined);
  const [queueSnapshot, setQueueSnapshot] = useState<{
    authority: typeof queueAuthority;
    readVersion: number;
    started: number;
    queue?: SessionQueue;
    grant?: ReturnType<typeof queueWriteGrant>;
    error?: string;
  }>();
  const currentQueue = queueSnapshot?.authority === queueAuthority ? queueSnapshot : undefined;
  const queue = mayDisplayQueue ? currentQueue?.queue : undefined;
  const queueError = !queueBlocked ? currentQueue?.error : undefined;
  const currentQueueStarted = currentQueue?.started ?? 0;
  const currentQueueStartedRef = useRef(0);
  currentQueueStartedRef.current = currentQueueStarted;
  const mayDisplayArchivedQueue =
    !queueBlocked && !queueReleased && queueReadable && currentQueueStarted > archivedRevokedSince;
  const { activeItems: activeQueueItems, archivedItems: rawArchivedQueueItems } = useMemo(
    () => partitionQueueItems(queue?.data),
    [queue?.data],
  );
  const archivedQueueItems = mayDisplayArchivedQueue ? rawArchivedQueueItems : [];
  const isQueueAuthorityRevoked = useCallback(() => {
    const observed = queueScope.getSnapshot();
    return (
      queueBlocked ||
      queueReleased ||
      observed.blocked !== undefined ||
      observed.archivedRevokedSince >= currentQueueStartedRef.current
    );
  }, [queueBlocked, queueReleased, queueScope]);
  const hostLifecycleRef = useRef({ mounted: true, sessionId: selected });
  hostLifecycleRef.current.sessionId = selected;
  useEffect(() => {
    hostLifecycleRef.current.mounted = true;
    return () => {
      hostLifecycleRef.current.mounted = false;
    };
  }, []);
  const isHostSessionCurrent = useCallback(
    (targetSessionId: string) =>
      hostLifecycleRef.current.mounted && hostLifecycleRef.current.sessionId === targetSessionId,
    [],
  );
  const revokeArchivedQueueAuthority = useCallback(() => {
    queueScope.revokeArchivedAuthority();
  }, [queueScope]);
  const [options, setOptions] = useState<ManagedOptions>();
  const [name, setName] = useState("");
  const [queueEdit, setQueueEdit] = useState<{
    grant: NonNullable<typeof currentQueue>["grant"];
    id: string;
    text: string;
  }>();
  const editing =
    queueEdit?.grant?.isCurrent() && queueEdit.grant === currentQueue?.grant
      ? queueEdit.id
      : undefined;
  const text = editing ? (queueEdit?.text ?? "") : "";
  const [operation, setOperation] = useState(false);
  const [archiveSubmitting, setArchiveSubmitting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  useEffect(() => {
    setContext(undefined);
    setOptions(undefined);
    setConfirmDelete(false);
  }, [selected]);
  useEffect(() => {
    setName(current?.title ?? "");
  }, [selected, current?.title]);
  useEffect(() => {
    if (queueBlocked) setQueueEdit(undefined);
  }, [queueBlocked]);
  useLayoutEffect(() => {
    if (!open || !selected || access?.status !== "approved") {
      loadQueueRef.current = undefined;
      return;
    }
    const abort = new AbortController();
    let flight = false;
    let dirty = false;
    const waiters: Array<(settlement: QueueReadSettlement) => void> = [];
    const resolveWaiters = (settlement: QueueReadSettlement) => {
      if (!waiters.length) return;
      const pending = waiters.splice(0, waiters.length);
      for (const resolve of pending) resolve(settlement);
    };
    const load = async () => {
      if (
        !queueAgent ||
        !queueReadable ||
        queueBlocked ||
        !queueScope.readCurrent(queueGeneration)
      ) {
        resolveWaiters(
          queueBlocked || queueReleased || queueScope.getSnapshot().blocked !== undefined
            ? { status: "revoked" }
            : { status: "failed" },
        );
        return;
      }
      activeRead.current?.abort();
      if (flight) {
        dirty = true;
        return;
      }
      flight = true;
      setQueueSnapshot((prior) =>
        prior?.authority === queueAuthority ? { ...prior, grant: undefined } : prior,
      );
      let lastSettlement: QueueReadSettlement = { status: "stale" };
      try {
        do {
          dirty = false;
          const read = (activeRead.current = new AbortController());
          const started = nextQueueObservationOrder();
          const readVersion = nextInlineQueueReadVersion();
          try {
            const result = await client.sessionQueue(selected, queueAgent, abort.signal);
            if (
              !abort.signal.aborted &&
              !read.signal.aborted &&
              queueScope.readCurrent(queueGeneration, started)
            ) {
              if (matchesQueueRead(result, selected)) {
                setQueueSnapshot({
                  authority: queueAuthority,
                  readVersion,
                  started,
                  queue: result,
                  grant: queueWriteGrant(
                    queueScope,
                    selected,
                    queueGeneration,
                    started,
                    read.signal,
                    result,
                  ),
                });
                lastSettlement =
                  queueScope.getSnapshot().archivedRevokedSince >= started
                    ? { status: "revoked" }
                    : !queueScope.queueReadIsLatest(started)
                      ? { status: "stale" }
                      : { status: "ok", queue: result, readVersion, started };
              } else {
                queueScope.invalidateQueue();
                setQueueSnapshot((prior) => ({
                  authority: queueAuthority,
                  readVersion,
                  started: prior?.authority === queueAuthority ? prior.started : 0,
                  queue: prior?.authority === queueAuthority ? prior.queue : undefined,
                  error: copy.unavailableQueue,
                }));
                lastSettlement = { status: "failed" };
              }
            } else {
              lastSettlement = { status: "stale" };
            }
          } catch (error) {
            if (
              !abort.signal.aborted &&
              !read.signal.aborted &&
              queueScope.readCurrent(queueGeneration)
            ) {
              if (
                queueScope.rejectQueueRead(error, started, operationsQueue?.readBindingRefusals)
              ) {
                lastSettlement = { status: "revoked" };
                return;
              }
              setQueueSnapshot((prior) => ({
                authority: queueAuthority,
                readVersion,
                started: prior?.authority === queueAuthority ? prior.started : 0,
                queue: prior?.authority === queueAuthority ? prior.queue : undefined,
                error:
                  error instanceof ApiError && error.code === "queue_too_large"
                    ? copy.queueTooLarge
                    : copy.unavailableQueue,
              }));
              lastSettlement = { status: "failed" };
            } else {
              lastSettlement = { status: "stale" };
            }
          }
        } while (dirty && !abort.signal.aborted && queueScope.readCurrent(queueGeneration));
      } finally {
        flight = false;
        resolveWaiters(abort.signal.aborted ? { status: "stale" } : lastSettlement);
      }
    };
    loadQueueRef.current = () =>
      new Promise<QueueReadSettlement>((resolve) => {
        waiters.push(resolve);
        void load();
      });
    void load();
    if (limitedSettings)
      void client
        .request<ManagedOptions>("managed/options", undefined, abort.signal)
        .then((value) => {
          if (!abort.signal.aborted) setOptions(value);
        })
        .catch(() => {
          if (!abort.signal.aborted) setOptions(undefined);
        });
    const unsubscribe = subscribeSessionInvalidation(client, (id, domains) => {
      if ((!id || id === selected) && (domains.includes("queue") || domains.includes("receipts")))
        void load();
    });
    return () => {
      loadQueueRef.current = undefined;
      abort.abort();
      resolveWaiters({ status: "stale" });
      unsubscribe();
    };
  }, [
    open,
    selected,
    client,
    access?.status,
    access?.device?.id,
    modelAccessMode,
    revision,
    copy.queueTooLarge,
    copy.unavailableQueue,
    limitedSettings,
    queueAgent,
    queueReadable,
    queueBlocked,
    queueReleased,
    operationsQueue?.readBindingRefusals,
    queueScope,
    queueGeneration,
    queueAuthority,
  ]);
  const schedule = latestSessionSchedule(selected, live, capabilities);
  const queueFeedback = useQueueResumeFeedback({
    session,
    live,
    schedule,
    grant: currentQueue?.grant,
  });
  if (!current || !provider?.operations.execution) return null;
  const turnActive = !!sessionTurnStatus(selected, live, current.externalTurn);
  const observedSettings =
    live?.sessionId === selected && live.settings?.sessionId === selected
      ? live.settings
      : undefined;
  const activeModelSettings = activeSettingsEvidence(live, capabilities, observedSettings);
  const effectiveOperation = operation || archiveSubmitting;
  const pauseReason = queuePauseReason(
    selected,
    schedule,
    queue,
    personStoppedQueue(selected, live, capabilities),
  );
  const resumeRefusal = queueFeedback.refusal;
  function enabled(
    action: SessionAction,
    fields?: ActionFields,
    intent: QueueResumeIntent = "manual",
  ) {
    return !!(
      access?.experimentalEnabled &&
      !busy &&
      !effectiveOperation &&
      !session.blocksOutcome?.(action) &&
      (action !== "queue-resume" || pauseReason === intent) &&
      (action === "settings"
        ? !turnActive ||
          (fields
            ? !settingsTurnLocked(action, fields, live, capabilities, observedSettings, turnActive)
            : activeModelSettings)
        : !(live?.activity === "compacting" && blockedWhileCompacting(action))) &&
      (action === "inspect" || action === "resume" || (online && controlReady)) &&
      capabilities?.sessionId === selected &&
      capabilities.features[action]?.available
    );
  }
  const removesMissingHistory =
    capabilities?.sessionId === selected && capabilities.reason === CLAUDE_MISSING_HISTORY_REASON;
  const archiveLabel = removesMissingHistory ? copy.removeFromList : copy.archive;
  const actionLabels: Record<string, string> = {
    inspect: copy.inspect,
    steer: copy.steer,
    "queue-add": copy.queueAdd,
    "queue-update": copy.queueUpdate,
    "queue-delete": copy.queueDelete,
    "queue-reorder": copy.queueUp,
    "queue-steer": copy.queueSteerItem,
    "queue-start": copy.queueStart,
    "queue-pause": agentCopy.pauseQueue,
    "queue-resume": agentCopy.resumeQueue,
    rename: copy.rename,
    archive: archiveLabel,
    unarchive: copy.unarchive,
    delete: copy.delete,
    fork: copy.fork,
    ...(modelsInOperations && { settings: copy.settings }),
    attachments: copy.attachment,
  };
  async function run(
    action: SessionAction,
    fields: ActionFields = {},
    intent: QueueResumeIntent = "manual",
  ): Promise<boolean> {
    const bound = bindQueueAction(action, currentQueue?.grant, fields, intent) ?? fields;
    if (!queueWriteAllowed(action, bound, selected, client) || !enabled(action, fields, intent))
      return false;
    setOperation(true);
    try {
      const result = await runSessionAction(action, bound);
      if (result) {
        if (action === "archive" && removesMissingHistory && result.accepted !== true) return false;
        if (action === "inspect") setContext(result.context);
        if (action === "fork" && result.sessionId && result.sessionId !== selected) {
          setOpen(false);
          onNavigate(result.sessionId);
        }
        if (action === "archive" || action === "delete") {
          setConfirmDelete(false);
          setOpen(false);
          onNavigate();
        }
        setQueueEdit(undefined);
        setRevision((n) => n + 1);
      }
      return !!result;
    } finally {
      setOperation(false);
    }
  }
  const actionButton = (
    action: SessionAction,
    label: string,
    fields = {},
    itemAvailable = true,
    size: "default" | "sm" = "sm",
  ) => {
    const available = itemAvailable && enabled(action);
    return (
      <div className="min-w-0 max-w-full">
        <Button
          type="button"
          variant="outline"
          size={size}
          className={touchTargetClassName}
          disabled={!available}
          onClick={() => available && void run(action, fields)}
        >
          {label}
        </Button>
      </div>
    );
  };
  const archiveAction = current.archived ? "unarchive" : "archive";
  const showArchive =
    sessionManagementCapabilities(
      current.agent,
      capabilities?.sessionId === selected ? capabilities : undefined,
    ).includes(archiveAction) &&
    (removesMissingHistory
      ? enabled(archiveAction)
      : !!(capabilities?.features.archive || capabilities?.features.unarchive));
  const reorderable = operationsQueue
    ? reorderableQueueItems(activeQueueItems, operationsQueue)
    : [];
  const offeredQueueAction = (action: SessionQueueAction) =>
    operationsQueue?.actions.includes(action) === true;
  const queueFresh = queueReadable && !queueBlocked && currentQueue?.grant?.isCurrent() === true;
  const queueDeleteStructurallyPermitted = !!(
    access?.experimentalEnabled &&
    (lanWaitQueue
      ? offeredQueueAction("delete")
      : queueActionGranted(operationsQueue, "delete", access)) &&
    capabilities?.sessionId === selected &&
    capabilities.features["queue-delete"]?.available
  );
  const queueDeleteCapabilitySynced = capabilities?.sessionId === selected;
  const queueActionAllowed = (action: SessionQueueAction) =>
    queueFresh &&
    (lanWaitQueue
      ? action === "delete" && offeredQueueAction(action)
      : queueActionGranted(operationsQueue, action, access));
  const queueDeleteRealtimeEnabled = queueActionAllowed("delete") && enabled("queue-delete");
  const queueDeleteAfterDiscardReady = !!(
    queueDeleteStructurallyPermitted &&
    !busy &&
    online &&
    controlReady &&
    !session.blocksOutcome?.("queue-delete") &&
    !(live?.activity === "compacting" && blockedWhileCompacting("queue-delete"))
  );
  const getDialogArchiveDiscardAvailability = (item: SessionQueue["data"][number]) =>
    classifyArchivedDiscard(item, {
      deleteCapabilitySynced: queueDeleteCapabilitySynced,
      deleteStructurallyPermitted: queueDeleteStructurallyPermitted,
      deleteRealtimeEnabled: queueDeleteRealtimeEnabled,
    });
  const isDialogFreshArchiveDiscardReady = (item: SessionQueue["data"][number]) =>
    classifyArchivedDiscard(item, {
      deleteCapabilitySynced: queueDeleteCapabilitySynced,
      deleteStructurallyPermitted: queueDeleteStructurallyPermitted,
      deleteRealtimeEnabled: queueDeleteAfterDiscardReady,
    }) === "ready";
  const runDialogArchiveDiscard = async (
    _item: SessionQueue["data"][number],
    bound: { queuedSubmissionId: string },
  ): Promise<ArchiveDiscardResult> => {
    if (discardArchivedQueueItem) return discardArchivedQueueItem(bound);
    return runDirectArchiveDiscard(runSessionAction, bound, {
      client,
      sessionId: selected,
      runtimeBootId: live?.sessionId === selected ? live.runtimeBootId : undefined,
      agent: queueAgent,
      isStillCurrent: () => {
        const latest = queueScope.getSnapshot();
        return (
          latest.generation === queueGeneration &&
          latest.archivedRevokedSince === archivedRevokedSince
        );
      },
    });
  };
  const refreshDialogQueueReadOnly = (): Promise<QueueReadSettlement> => {
    if (queueBlocked || queueReleased || queueScope.getSnapshot().blocked !== undefined) {
      return Promise.resolve({ status: "revoked" });
    }
    return loadQueueRef.current ? loadQueueRef.current() : Promise.resolve({ status: "failed" });
  };
  const queuePaused =
    schedule?.paused === true || queue?.requiresResume === true || queue?.paused === true;
  const recoveryReason = resumeRefusal ?? (pauseReason === "manual" ? undefined : pauseReason);
  const queueRecovery =
    recoveryReason &&
    sessionQueueRecoveryCopy(
      locale,
      recoveryReason,
      live?.sessionId === selected ? live : undefined,
    );
  const queuePauseAction = queuePaused ? "resume" : "pause";
  // A follower write requires a fresh privileged settings read from the current owner.
  const followerModelReadOnly = nativeAppControlsSession(live, selected);
  const limitedModelWritable = enabled("settings") && !followerModelReadOnly;
  const limitedModel: SessionSettings | undefined =
    limitedSettings && options?.available
      ? {
          sessionId: selected,
          revision: live?.revision ?? 0,
          available: true,
          current: observedSettings?.current ?? {
            modelId: live?.sessionId === selected ? live.model : undefined,
          },
          selected: observedSettings?.selected,
          defaults: {},
          writable: {
            model: {
              available:
                limitedModelWritable &&
                (!turnActive || observedSettings?.writable.model?.available === true),
            },
            effort: {
              available:
                limitedModelWritable &&
                (!turnActive || observedSettings?.writable.effort?.available === true),
            },
            mode: { available: false },
            serviceTier: { available: false },
            policy: { available: false },
            restoreDefaults: { available: false },
          },
          options: {
            models: (options.models ?? []).map((model) => ({
              ...model,
              efforts: model.efforts ?? [],
              serviceTierIds: [],
            })),
            serviceTiers: [],
            policies: [],
          },
        }
      : undefined;
  const settingsStatus =
    limitedSettings && settingsNotice
      ? composerSettingsStatus(
          settingsNotice,
          (reason) => explainReason(reason).text,
          t.notDispatched,
        )
      : undefined;
  return (
    <>
      {showTrigger && (
        <Button variant="ghost" size="sm" onClick={() => setOpen(true)}>
          {layout.actions}
        </Button>
      )}
      {open && (
        <SessionDialog
          panel
          title={layout.actions}
          closeLabel={copy.close}
          onClose={() => setOpen(false)}
          className="sm:max-w-[520px] md:max-w-[520px]"
          bodyClassName="space-y-4 leading-5"
        >
          {shortcuts}

          <OperationGroup title={layout.management}>
            <OperationRow className={kind === "web" ? "flex-wrap" : undefined}>
              <label
                className={
                  kind === "web"
                    ? "flex min-w-0 flex-1 basis-56 items-center gap-3"
                    : "flex min-w-0 flex-1 items-center gap-3"
                }
              >
                <span className="shrink-0 text-muted-foreground">{copy.name}</span>
                <Input value={name} maxLength={200} onChange={(e) => setName(e.target.value)} />
              </label>
              <Button
                variant="outline"
                className={kind === "web" ? touchTargetClassName : "h-8"}
                disabled={!enabled("rename") || !name.trim()}
                onClick={() => void run("rename", { name: name.trim() })}
              >
                {copy.rename}
              </Button>
            </OperationRow>
            <OperationRow className="block space-y-2">
              <div className="flex flex-wrap items-start gap-2">
                {showArchive &&
                  actionButton(
                    archiveAction,
                    archiveAction === "unarchive" ? copy.unarchive : archiveLabel,
                    {},
                    true,
                    "default",
                  )}
                {actionButton("fork", copy.fork, {}, true, "default")}
                {capabilities?.features.delete && (
                  <div className="min-w-0 max-w-full">
                    <Button
                      type="button"
                      variant="outline"
                      className={touchTargetClassName}
                      disabled={!enabled("delete") || confirmDelete}
                      onClick={() => setConfirmDelete(true)}
                    >
                      {copy.delete}
                    </Button>
                  </div>
                )}
              </div>
            </OperationRow>
            {confirmDelete && (
              <OperationRow className="block">
                <div
                  role="group"
                  aria-labelledby="session-delete-title"
                  aria-describedby={
                    current?.orchestration
                      ? "session-delete-detail session-delete-impact"
                      : "session-delete-detail"
                  }
                  className="grid gap-2"
                >
                  <p id="session-delete-title" className="font-medium">
                    {copy.deleteTitle}
                  </p>
                  <p id="session-delete-detail" className="text-xs leading-5 text-muted-foreground">
                    {sessionDeleteDetail(current?.agent, locale)}
                  </p>
                  <SessionDeleteImpact
                    id="session-delete-impact"
                    orchestration={current?.orchestration}
                    locale={locale}
                    inline
                  />
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      variant="destructive"
                      className={`${touchTargetClassName ?? ""} ${permanentDeleteButtonClassName}`}
                      disabled={!enabled("delete")}
                      onClick={() => void run("delete")}
                    >
                      {copy.deleteConfirm}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      className={touchTargetClassName}
                      disabled={operation}
                      onClick={() => setConfirmDelete(false)}
                    >
                      {copy.cancel}
                    </Button>
                  </div>
                </div>
              </OperationRow>
            )}
          </OperationGroup>
          {provider.connection?.kind === "terminal-bridge" && ownership}
          {limitedSettings && (
            <OperationGroup title={copy.settings}>
              <OperationRow className="flex-wrap">
                <ComposerModelPicker
                  locale={locale}
                  settings={limitedModel}
                  selection={limitedModel?.selected ?? limitedModel?.current}
                  disabled={!limitedModelWritable}
                  triggerDisabled={!limitedModel && !limitedModelWritable}
                  readOnly={followerModelReadOnly}
                  saving={operation}
                  side="bottom"
                  onOpen={() => {}}
                  onChange={(change) =>
                    limitedModelWritable ? run("settings", change) : Promise.resolve(false)
                  }
                />
              </OperationRow>
              {settingsStatus && !session.blocksOutcome?.("settings") && (
                <OperationRow className="flex-wrap">
                  <p role="alert" className="text-xs text-destructive-text">
                    {settingsStatus}
                  </p>
                  {settingsNotice?.status !== "uncertain" && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => void refresh(true)}
                    >
                      {copy.refresh}
                    </Button>
                  )}
                </OperationRow>
              )}
            </OperationGroup>
          )}
          {operationsQueue && (
            <OperationGroup title={operationsQueue.title?.(locale) ?? copy.queue}>
              {queueReleased ? (
                <OperationRow>
                  <p role="status" className="text-xs text-muted-foreground">
                    {copy.queueReleased}
                  </p>
                </OperationRow>
              ) : queueBlocked ? (
                <OperationRow>
                  <p role="status">
                    {queueRefusal ? explainReason(queueRefusal).text : copy.queueReadFailed}
                  </p>
                </OperationRow>
              ) : (
                !queueReadable && (
                  <OperationRow>
                    <Button type="button" variant="outline" size="sm" disabled>
                      {copy.queue}
                    </Button>
                  </OperationRow>
                )
              )}
              {(queuePaused || !stopPausesQueue) && (
                <OperationRow className="flex-wrap gap-2">
                  {queuePaused && (
                    <span
                      role="status"
                      className="rounded-full bg-muted px-2 py-1 text-xs text-muted-foreground"
                    >
                      {agentCopy.sessionQueuePaused}
                    </span>
                  )}
                  {(!queuePaused || pauseReason === "manual") &&
                    !queueReleased &&
                    !stopPausesQueue &&
                    actionButton(
                      `queue-${queuePauseAction}`,
                      queuePauseAction === "resume" ? agentCopy.resumeQueue : agentCopy.pauseQueue,
                      {},
                      queueActionAllowed(queuePauseAction) &&
                        !!queue &&
                        (queuePauseAction === "resume"
                          ? queuePaused
                          : !queuePaused && activeQueueItems.length > 0),
                      "sm",
                    )}
                </OperationRow>
              )}
              {queueRecovery && !queueBlocked && !queueReleased && (
                <OperationRow className="flex-wrap gap-2">
                  <OperationCopy title={queueRecovery.label}>{queueRecovery.hint}</OperationCopy>
                  {queueRecovery.confirm && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={
                        !currentQueue?.grant?.isCurrent() ||
                        !activeQueueItems.some((item) => item.status !== "dispatched") ||
                        !enabled("queue-resume", undefined, "restart")
                      }
                      onClick={() => void run("queue-resume", {}, "restart")}
                    >
                      {queueRecovery.confirm}
                    </Button>
                  )}
                  {queueRecovery.check && !queueRecovery.confirm && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!online || busy || operation}
                      onClick={async () => {
                        setOperation(true);
                        try {
                          await refresh(true);
                          await refreshDialogQueueReadOnly();
                        } finally {
                          setOperation(false);
                        }
                      }}
                    >
                      {queueRecovery.check}
                    </Button>
                  )}
                </OperationRow>
              )}
              {queueError && (
                <OperationRow>
                  <p role="status">{queueError}</p>
                </OperationRow>
              )}
              {!lanWaitQueue && queueFresh && activeQueueItems.length === 0 && (
                <OperationRow>
                  <p className="text-muted-foreground">
                    {operationsQueue.partialReads ? copy.queueCompletenessUnknown : copy.queueEmpty}
                  </p>
                </OperationRow>
              )}
              {activeQueueItems.map((item) => {
                if (item.status === "unknown") {
                  const unverified = classifyUnverifiedQueueItem(item, {
                    locked: false,
                    strictItemActions: true,
                    automatic: operationsQueue.automatic === true,
                    deleteCapabilitySynced: queueDeleteCapabilitySynced,
                    deleteStructurallyPermitted: queueDeleteStructurallyPermitted,
                    deleteRealtimeEnabled: queueDeleteRealtimeEnabled,
                  });
                  const note =
                    unverified.state === "unverified-locked"
                      ? archiveCopy.unverifiedLockedNote
                      : archiveCopy.unverifiedRemovableNote;
                  const canCopyUnverified =
                    !queueBlocked && !queueReleased && Boolean(item.text?.trim());
                  return (
                    <OperationRow
                      key={item.id}
                      data-queue-item-state={unverified.state}
                      className="inline-queue-unverified-row archive-queue-surface block space-y-2"
                    >
                      <div className="flex items-center gap-1.5">
                        <ShieldAlert
                          size={15}
                          aria-hidden="true"
                          className="inline-queue-unverified-icon shrink-0"
                        />
                        <span
                          role="status"
                          className="inline-queue-unverified-badge shrink-0 rounded-full border px-2 py-0.5 text-[11px] leading-none font-medium"
                        >
                          {archiveCopy.unverifiedOutcomeBadge}
                        </span>
                      </div>
                      <p className="whitespace-pre-wrap break-words">
                        {queueItemPreview(item.text) || item.id}
                      </p>
                      <p className="inline-queue-unverified-note text-xs leading-snug">{note}</p>
                      {item.hasAttachments && (
                        <p className="text-xs text-muted-foreground">{copy.queueAttachments}</p>
                      )}
                      <div className="flex flex-wrap items-center gap-2">
                        {canCopyUnverified && (
                          <ArchiveCopyButton text={item.text!.trim()} locale={locale} showLabel />
                        )}
                        {unverified.state === "unverified-removable" &&
                          actionButton(
                            "queue-delete",
                            copy.queueDelete,
                            { queuedSubmissionId: item.id },
                            unverified.canRemove,
                            "sm",
                          )}
                      </div>
                    </OperationRow>
                  );
                }

                const pending = queueItemPending(item, operationsQueue);
                const reorderIndex = reorderable.findIndex((entry) => entry.id === item.id);
                const editable =
                  pending &&
                  queueActionAllowed("update") &&
                  !item.hasAttachments &&
                  item.actions?.update?.available !== false;
                const canEdit =
                  editable &&
                  enabled("queue-update") &&
                  (editing !== item.id || (!!text.trim() && sessionMessageFits(text, limit)));
                return (
                  <OperationRow
                    key={item.id}
                    data-queue-item-state="active"
                    className="block space-y-2"
                  >
                    <p className="whitespace-pre-wrap break-words">
                      {queueItemPreview(item.text) || item.id}
                    </p>
                    {item.reason && (
                      <span role="status" className="text-xs text-muted-foreground">
                        {explainReason(item.reason).text}
                      </span>
                    )}
                    {item.hasAttachments && (
                      <p className="text-xs text-muted-foreground">{copy.queueAttachments}</p>
                    )}
                    {editing === item.id && editable && (
                      <Textarea
                        aria-label={copy.text}
                        className="max-h-40 resize-y overflow-y-auto"
                        value={text}
                        onChange={(e) =>
                          setQueueEdit({
                            grant: currentQueue?.grant,
                            id: item.id,
                            text: e.target.value,
                          })
                        }
                      />
                    )}
                    <div className="flex flex-wrap gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={touchTargetClassName}
                        disabled={!canEdit}
                        onClick={() => {
                          if (!canEdit) return;
                          if (editing === item.id)
                            void run("queue-update", { queuedSubmissionId: item.id, text });
                          else
                            setQueueEdit({
                              grant: currentQueue?.grant,
                              id: item.id,
                              text: item.text ?? "",
                            });
                        }}
                      >
                        {copy.queueUpdate}
                      </Button>
                      {actionButton(
                        "queue-delete",
                        copy.queueDelete,
                        { queuedSubmissionId: item.id },
                        queueActionAllowed("delete") &&
                          (item.actions?.delete?.available ?? pending),
                        "sm",
                      )}
                      {actionButton(
                        "queue-reorder",
                        copy.queueUp,
                        reorderIndex > 0 &&
                          queueActionAllowed("reorder") &&
                          enabled("queue-reorder")
                          ? {
                              queuedSubmissionIds: moveQueuedItemUp(reorderable, reorderIndex),
                            }
                          : {},
                        reorderIndex > 0 && queueActionAllowed("reorder"),
                        "sm",
                      )}
                      {actionButton(
                        "queue-steer",
                        copy.queueSteerItem,
                        { queuedSubmissionId: item.id },
                        pending &&
                          queueActionAllowed("steer") &&
                          item.actions?.steer?.available === true,
                        "sm",
                      )}
                    </div>
                  </OperationRow>
                );
              })}
              {mayDisplayArchivedQueue && (
                <ArchiveQueueTray
                  variant="dialog"
                  sessionId={selected}
                  client={client}
                  locale={locale}
                  items={archivedQueueItems}
                  hasActiveRows={activeQueueItems.length > 0}
                  readVersion={currentQueue?.readVersion ?? 0}
                  writeGrant={queueFresh ? currentQueue?.grant : undefined}
                  online={online}
                  canCopy={mayDisplayArchivedQueue}
                  isAuthorityRevoked={isQueueAuthorityRevoked}
                  readScope={queueScope}
                  isHostSessionCurrent={isHostSessionCurrent}
                  revokeArchivedAuthority={revokeArchivedQueueAuthority}
                  getDiscardAvailability={getDialogArchiveDiscardAvailability}
                  isFreshItemDiscardReady={isDialogFreshArchiveDiscardReady}
                  onDiscard={runDialogArchiveDiscard}
                  onRefreshReadOnly={refreshDialogQueueReadOnly}
                  onConfirmedDiscardRefresh={() => setRevision((n) => n + 1)}
                  onSubmittingChange={setArchiveSubmitting}
                />
              )}
            </OperationGroup>
          )}
          {sessionInfo}
          <OperationDisclosure
            title={layout.diagnostics}
            className="overflow-hidden rounded-xl border border-border/75 bg-card"
          >
            <div className="grid gap-1">
              <h3>{copy.capabilities}</h3>
              <p className="break-words text-xs text-muted-foreground">
                {capabilities
                  ? `${capabilities.status}${capabilities.reason ? ` · ${explainReason(capabilities.reason).text}` : ""}`
                  : copy.unavailable}
              </p>
            </div>
            <ul className="space-y-1 text-xs text-muted-foreground empty:hidden">
              {Object.entries(capabilities?.features ?? {})
                .filter(
                  ([action, feature]) =>
                    !feature?.available &&
                    (action !== "resume" || isClaude) &&
                    (action !== "queue-start" ||
                      (offeredQueueAction("start") && !operationsQueue?.automatic)),
                )
                .map(([action, feature]) => {
                  const explanation = explainReason(feature?.reason);
                  return (
                    <li key={action}>
                      {actionLabels[action] ?? action}: {explanation.text}
                      {explanation.technical && (
                        <Disclosure>
                          <DisclosureSummary>{copy.context}</DisclosureSummary>
                          <code className="break-all">{feature?.reason}</code>
                        </Disclosure>
                      )}
                    </li>
                  );
                })}
            </ul>
            <div className="flex flex-wrap items-start gap-2">
              <Button
                variant="outline"
                size="sm"
                className={touchTargetClassName}
                disabled={busy}
                onClick={() => {
                  setRevision((n) => n + 1);
                  void refresh(true);
                }}
              >
                {copy.refresh}
              </Button>
              {actionButton("inspect", copy.inspect)}
            </div>
            {context !== undefined && (
              <pre className="whitespace-pre-wrap break-words text-xs">
                {JSON.stringify(context, null, 2)}
              </pre>
            )}
          </OperationDisclosure>
        </SessionDialog>
      )}
    </>
  );
}
