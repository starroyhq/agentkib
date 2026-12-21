import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import { AlertTriangle, ArrowDown, ArrowLeft, ChevronUp, Plus, Settings } from "lucide-react";
import { PROJECT_AGENT_WORKER_NOTICE_THRESHOLD } from "@agentkib/runtime-protocol";
import {
  extractProjectAgentFailure,
  SessionContinuationDot,
  sessionGroupActivity,
  type SessionManagementRowMenuProps,
  useProjectAgentRecoveryOrder,
  WindowedSessionRows,
} from "@agentkib/session-ui";
import type { ProjectAgentState } from "@agentkib/web-client";
import { Button } from "@agentkib/ui/button";
import { cn } from "cn";
import { useOptionalAppDialogs } from "@/components/AppDialogProvider";
import {
  hasProjectAgentControl,
  recheckProjectAgentWorker,
  requestProjectAgentControl,
} from "./conversation/features/sessions/project-agent-adapter";
import type { ConversationSessionSummary } from "@/core/types";
import { useI18n } from "@/core/useI18n";
import { displaySessionTitle } from "@/features/workspace/session-title";
import { SessionWorkerAssignmentDialog } from "./SessionWorkerAssignmentDialog";
import { SidebarWorkerRoleDialog } from "./SidebarWorkerRoleDialog";
import { SidebarWorkerRow, type WorkerStatusDetail } from "./SidebarWorkerRow";
import { useSessionViewStore } from "./session-view-store";
import { useWorkerDrawerMotion, type WorkerDrawerSnapshot } from "./useWorkerDrawerMotion";
import { workerDrawerCopy } from "./worker-drawer-copy";
import {
  isDrawerProviderDisabled,
  type DrawerProviderAccess,
  type WorkerDrawerModel,
} from "./worker-drawer-dnd";
import {
  advanceWorkerDrawerDrag,
  clampWorkerDrawerHeight,
  createWorkerDrawerDragState,
  measureWorkerDrawerLayout,
  reconcileWorkerDrawerDragBounds,
  resolveWorkerDrawerDragHeight,
  resolveWorkerDrawerHeight,
  resolveWorkerDrawerResizeCommit,
  UNMEASURED_WORKER_DRAWER_LAYOUT,
  WORKER_DRAWER_EMPTY_HEIGHT,
  WORKER_DRAWER_KEYBOARD_STEP,
  WORKER_DRAWER_MIN_HEIGHT,
  workerDrawerHeightUpperBound,
  type WorkerDrawerDragState,
  type WorkerDrawerLayoutBounds,
} from "./worker-drawer-height";

function noop() {}

export function SidebarWorkerDrawer({
  model,
  ready = true,
  sidebarActions,
  access,
  directoryElement,
  selectedSessionId,
  workerCandidateSessions,
  dropState,
  dropRefusal,
  operationBusy,
  transientOverTenNotice,
  statusRevision,
  onSelectSession,
  onOpenSettings,
  onChanged,
  onConnectTerminal,
  onOpenIntegrations,
  onOpenWorkspaces,
  onOpenLeadPanel,
  onStartRemoveDrag,
  onFinishDrag,
  onDragOver,
  onDragLeave,
  onDrop,
  onWorkerDetailsChange,
  onRequestRemoveWorker,
}: {
  model: WorkerDrawerModel;
  ready?: boolean;
  sidebarActions: (worker: ConversationSessionSummary) => SessionManagementRowMenuProps["sidebar"];
  access?: DrawerProviderAccess;
  directoryElement: HTMLDivElement | null;
  selectedSessionId?: string;
  workerCandidateSessions: ConversationSessionSummary[];
  dropState: "idle" | "valid" | "invalid";
  dropRefusal?: string;
  operationBusy: boolean;
  transientOverTenNotice: boolean;
  statusRevision: number;
  onSelectSession: (sessionId: string) => void;
  onOpenSettings: (leadSessionId: string) => void;
  onChanged: () => void | Promise<void>;
  onConnectTerminal?: (sessionId: string) => void;
  onOpenIntegrations?: () => void;
  onOpenWorkspaces?: () => void;
  onOpenLeadPanel?: (targetSessionId: string) => void;
  onStartRemoveDrag: (event: DragEvent, leadId: string, worker: ConversationSessionSummary) => void;
  onFinishDrag: () => void;
  onDragOver: (event: DragEvent) => void;
  onDragLeave: (event: DragEvent) => void;
  onDrop: (event: DragEvent) => void;
  onWorkerDetailsChange?: (leadId: string, workers: Map<string, WorkerStatusDetail>) => void;
  onRequestRemoveWorker: (
    leadId: string,
    worker: ConversationSessionSummary,
    detail?: WorkerStatusDetail,
  ) => void;
}) {
  const { locale, tr } = useI18n();
  const dialogs = useOptionalAppDialogs();
  const copy = workerDrawerCopy[locale];

  const expanded = useSessionViewStore((state) => state.workerDrawerOpen);
  const savedHeight = useSessionViewStore((state) => state.workerDrawerHeight);
  const setExpanded = useSessionViewStore((state) => state.setWorkerDrawerOpen);
  const setSavedHeight = useSessionViewStore((state) => state.setWorkerDrawerHeight);

  const overTenHintId = useId();
  const pointerFocusRef = useRef(false);
  const [keyboardFocusHint, setKeyboardFocusHint] = useState(false);
  const shellRef = useRef<HTMLElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const overTenBannerRef = useRef<HTMLDivElement>(null);
  const dropBannerRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const listViewportRef = useRef<HTMLDivElement>(null);
  const activeResizeDragRef = useRef<(() => void) | null>(null);
  const [assignOpen, setAssignOpen] = useState(false);
  const [editingRole, setEditingRole] = useState<{
    leadId: string;
    worker: ConversationSessionSummary;
    detail?: WorkerStatusDetail;
  } | null>(null);
  const [leadStatus, setLeadStatus] = useState<{
    leadId: string;
    workers: Map<string, WorkerStatusDetail>;
    recoveryScope?: object;
    snapshot: number;
  }>();
  const [localStatusRevision, setLocalStatusRevision] = useState(0);
  const { issue, withdraw, withdrawn } = useProjectAgentRecoveryOrder();
  const [stoppingWorkerId, setStoppingWorkerId] = useState<string>();
  const [activeDrag, setActiveDrag] = useState<WorkerDrawerDragState>();
  const activeDragRef = useRef<WorkerDrawerDragState | undefined>(undefined);
  const savedHeightRef = useRef(savedHeight);
  const [layoutBounds, setLayoutBounds] = useState<WorkerDrawerLayoutBounds>(
    UNMEASURED_WORKER_DRAWER_LAYOUT,
  );

  useLayoutEffect(() => {
    savedHeightRef.current = savedHeight;
  }, [savedHeight]);

  const liveOwnerLeadId =
    model.kind === "hidden" || model.kind === "disabled" ? undefined : model.ownerLead.id;
  const [trackedOwnerLeadId, setTrackedOwnerLeadId] = useState<string | undefined>(liveOwnerLeadId);
  if (trackedOwnerLeadId !== liveOwnerLeadId) {
    setTrackedOwnerLeadId(liveOwnerLeadId);
    if (assignOpen) setAssignOpen(false);
    if (editingRole !== null) setEditingRole(null);
    if (keyboardFocusHint) setKeyboardFocusHint(false);
  }

  useLayoutEffect(() => {
    if (!directoryElement) return;
    const measure = () => {
      const next = measureWorkerDrawerLayout(directoryElement);
      setLayoutBounds((prev) =>
        prev.containerHeight === next.containerHeight &&
        prev.nonScrollOverhead === next.nonScrollOverhead
          ? prev
          : next,
      );
      if (activeDragRef.current) {
        const reconciled = reconcileWorkerDrawerDragBounds(activeDragRef.current, {
          savedHeight: savedHeightRef.current,
          bounds: next,
        });
        if (reconciled !== activeDragRef.current) {
          activeDragRef.current = reconciled;
          setActiveDrag(reconciled);
        }
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(directoryElement);
    const headerElement = directoryElement.querySelector<HTMLElement>(".session-directory-header");
    if (headerElement) observer.observe(headerElement);
    return () => observer.disconnect();
  }, [directoryElement]);

  const activeLeadId =
    model.kind === "lead" || model.kind === "worker-team" ? model.ownerLead.id : undefined;
  const activeLeadReadOnly =
    model.kind === "lead" || model.kind === "worker-team" ? model.readOnly : true;
  const recoveryTargets =
    model.kind === "lead" || model.kind === "worker-team"
      ? JSON.stringify([
          model.ownerLead.workspace_id,
          model.providerDisabled,
          model.workers
            .map((worker) =>
              JSON.stringify([
                worker.id,
                worker.workspace_id,
                worker.agent,
                !!worker.remote,
                isDrawerProviderDisabled(access, worker),
                worker.continuation?.status,
                worker.externalTurn?.status,
              ]),
            )
            .sort(),
        ])
      : "";
  // An expanded drawer may still be painting an earlier team, or retain its cached metadata.
  const recoveryAuthority = JSON.stringify([
    activeLeadId,
    access?.bootId,
    access?.status,
    access?.device?.id,
    access?.device?.manage,
  ]);
  const recoveryScopeKey = JSON.stringify([
    recoveryAuthority,
    ready,
    expanded,
    activeLeadReadOnly,
    recoveryTargets,
    statusRevision,
  ]);
  const recoveryScope = useMemo(
    () => ({ authority: recoveryAuthority }),
    [recoveryAuthority, recoveryScopeKey],
  );
  const activeWorkersSignalKey =
    model.kind === "lead" || model.kind === "worker-team"
      ? [
          model.ownerLead.continuation?.status ?? "",
          model.ownerLead.updated_at ?? "",
          ...model.workers.map((worker) =>
            [
              worker.id,
              worker.continuation?.status ?? "",
              worker.externalTurn?.status ?? "",
              worker.readState?.status ?? "",
              worker.readState?.version ?? "",
              worker.updated_at ?? "",
            ].join(":"),
          ),
        ].join("\n")
      : "";

  // Normal status reads include the local recovery summary. Only the row's click runs a check.
  useEffect(() => {
    if (!expanded || !activeLeadId || activeLeadReadOnly || !hasProjectAgentControl()) return;
    let live = true;
    const snapshot = issue();
    const clearRecovery = () => {
      if (!live) return;
      setLeadStatus((status) =>
        status?.recoveryScope === recoveryScope ? { ...status, recoveryScope: undefined } : status,
      );
    };
    void requestProjectAgentControl({ operation: "lead-status", sessionId: activeLeadId }).then(
      (value) => {
        if (!live) return;
        if (!value || typeof value !== "object" || !("lead" in value)) return clearRecovery();
        const lead = (value as { lead?: Partial<ProjectAgentState> | null }).lead;
        if (!lead || !Array.isArray(lead.workers)) return clearRecovery();
        const workersMap = new Map(lead.workers.map((item) => [item.sessionId, item]));
        setLeadStatus({
          leadId: activeLeadId,
          workers: workersMap,
          snapshot,
          recoveryScope: lead.sessionId === activeLeadId ? recoveryScope : undefined,
        });
        onWorkerDetailsChange?.(activeLeadId, workersMap);
      },
      clearRecovery,
    );
    return () => {
      live = false;
    };
  }, [
    expanded,
    activeLeadId,
    activeLeadReadOnly,
    activeWorkersSignalKey,
    onWorkerDetailsChange,
    statusRevision,
    localStatusRevision,
    recoveryScope,
    issue,
  ]);

  const workerDetails = useMemo(
    () => (leadStatus && leadStatus.leadId === activeLeadId ? leadStatus.workers : undefined),
    [activeLeadId, leadStatus],
  );
  const refreshWorkerStatus = useCallback(
    () => setLocalStatusRevision((version) => version + 1),
    [setLocalStatusRevision],
  );

  const liveIsEmpty =
    model.kind === "hidden" || model.kind === "disabled" ? true : model.workers.length === 0;
  const liveCanResize =
    model.kind !== "hidden" && model.kind !== "disabled" && expanded && !liveIsEmpty;

  // Abort any in-flight resize pointer drag immediately when the drawer hides, disables, empties,
  // collapses, switches teams, or unmounts so stale window listeners never overwrite saved height.
  useLayoutEffect(() => {
    if (!liveCanResize) {
      activeResizeDragRef.current?.();
    }
    return () => {
      activeResizeDragRef.current?.();
    };
  }, [liveCanResize, liveOwnerLeadId]);

  const currentMaxHeight = workerDrawerHeightUpperBound(layoutBounds);
  const liveExpandedHeight = liveIsEmpty
    ? WORKER_DRAWER_EMPTY_HEIGHT
    : activeDrag !== undefined
      ? resolveWorkerDrawerDragHeight(activeDrag, { savedHeight, bounds: layoutBounds })
      : resolveWorkerDrawerHeight(savedHeight, layoutBounds);
  const liveOverTen =
    model.kind !== "hidden" &&
    model.kind !== "disabled" &&
    model.workers.length > PROJECT_AGENT_WORKER_NOTICE_THRESHOLD;
  const liveShowOverTenBanner =
    model.kind !== "hidden" &&
    model.kind !== "disabled" &&
    (transientOverTenNotice || (liveOverTen && keyboardFocusHint));
  const liveShowDropBanner =
    model.kind !== "hidden" &&
    model.kind !== "disabled" &&
    (dropState === "valid" || Boolean(dropRefusal)) &&
    !(expanded && liveIsEmpty);

  const isResizing = liveCanResize && activeDrag !== undefined;
  const { displaySnapshot, exitingBody, isExitingDrawer, takeOverForDrag } = useWorkerDrawerMotion({
    shellRef,
    surfaceRef,
    headerRef,
    overTenBannerRef,
    dropBannerRef,
    bodyRef,
    model,
    expanded,
    expandedHeight: liveExpandedHeight,
    maxHeight: currentMaxHeight,
    savedHeight,
    workerDetails,
    selectedSessionId,
    showOverTenBanner: liveShowOverTenBanner,
    showDropBanner: liveShowDropBanner,
    isDragging: isResizing,
    ready,
  });

  const handleStopWorker = useCallback(
    async (leadId: string, workerId: string) => {
      if (!hasProjectAgentControl() || stoppingWorkerId) return;
      setStoppingWorkerId(workerId);
      try {
        await requestProjectAgentControl({
          operation: "lead-worker-stop",
          sessionId: leadId,
          worker: workerId,
        });
        await onChanged();
        refreshWorkerStatus();
      } catch (error) {
        if (dialogs) {
          void dialogs.notify({ description: extractProjectAgentFailure(error, locale).phrase });
        }
      } finally {
        setStoppingWorkerId(undefined);
      }
    },
    [dialogs, locale, onChanged, refreshWorkerStatus, stoppingWorkerId],
  );

  const readLayoutBounds = () =>
    directoryElement ? measureWorkerDrawerLayout(directoryElement) : layoutBounds;

  const syncLayoutBounds = (next: WorkerDrawerLayoutBounds) => {
    setLayoutBounds((prev) =>
      prev.containerHeight === next.containerHeight &&
      prev.nonScrollOverhead === next.nonScrollOverhead
        ? prev
        : next,
    );
  };

  const handleResizePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || isExitingDrawer || !liveCanResize) return;
    if (activeResizeDragRef.current) return;
    event.preventDefault();

    const pointerId = typeof event.pointerId === "number" ? event.pointerId : undefined;
    const handleElement = event.currentTarget;
    const matchesPointer = (pointerEvent: globalThis.PointerEvent) =>
      pointerId === undefined || pointerEvent.pointerId === pointerId;

    let capturedPointer = false;
    if (pointerId !== undefined && typeof handleElement.setPointerCapture === "function") {
      try {
        handleElement.setPointerCapture(pointerId);
        capturedPointer = true;
      } catch {
        // Synthetic pointer events without an active browser pointer cannot be captured.
      }
    }

    const currentBounds = readLayoutBounds();
    syncLayoutBounds(currentBounds);
    const animatedHeight = takeOverForDrag(workerDrawerHeightUpperBound(currentBounds));
    let finished = false;
    const initialDrag = createWorkerDrawerDragState({
      startY: event.clientY,
      savedHeight,
      animatedHeight,
      bounds: currentBounds,
    });
    activeDragRef.current = initialDrag;
    setActiveDrag(initialDrag);

    const removeListeners = () => {
      window.removeEventListener("pointermove", handleMove);
      window.removeEventListener("pointerup", handleUp);
      window.removeEventListener("pointercancel", handleCancel);
      window.removeEventListener("blur", abortDrag);
      handleElement.removeEventListener("lostpointercapture", handleLostCapture);
      if (
        capturedPointer &&
        pointerId !== undefined &&
        typeof handleElement.releasePointerCapture === "function"
      ) {
        capturedPointer = false;
        try {
          if (
            typeof handleElement.hasPointerCapture !== "function" ||
            handleElement.hasPointerCapture(pointerId)
          ) {
            handleElement.releasePointerCapture(pointerId);
          }
        } catch {
          // Pointer capture may already have been released by the browser.
        }
      }
    };

    const abortDrag = () => {
      if (finished) return;
      finished = true;
      removeListeners();
      if (activeResizeDragRef.current === abortDrag) {
        activeResizeDragRef.current = null;
      }
      activeDragRef.current = undefined;
      setActiveDrag(undefined);
    };

    const handleCancel = (cancelEvent: globalThis.PointerEvent) => {
      if (!matchesPointer(cancelEvent)) return;
      abortDrag();
    };

    const handleLostCapture = (captureEvent: globalThis.PointerEvent) => {
      if (!matchesPointer(captureEvent)) return;
      capturedPointer = false;
      abortDrag();
    };

    const handleMove = (moveEvent: globalThis.PointerEvent) => {
      if (finished || !activeDragRef.current || !matchesPointer(moveEvent)) return;
      const nextBounds = readLayoutBounds();
      syncLayoutBounds(nextBounds);
      const nextDrag = advanceWorkerDrawerDrag(activeDragRef.current, {
        clientY: moveEvent.clientY,
        savedHeight,
        bounds: nextBounds,
      });
      if (nextDrag === activeDragRef.current) return;
      activeDragRef.current = nextDrag;
      setActiveDrag(nextDrag);
    };

    const handleUp = (upEvent: globalThis.PointerEvent) => {
      if (finished || !matchesPointer(upEvent)) return;
      finished = true;
      removeListeners();
      if (activeResizeDragRef.current === abortDrag) {
        activeResizeDragRef.current = null;
      }
      const finalDrag = activeDragRef.current;
      activeDragRef.current = undefined;
      setActiveDrag(undefined);
      if (!finalDrag || !finalDrag.hasMoved) return;
      const releaseBounds = readLayoutBounds();
      syncLayoutBounds(releaseBounds);
      const reconciled = reconcileWorkerDrawerDragBounds(finalDrag, {
        savedHeight,
        bounds: releaseBounds,
      });
      const roundedNetDelta = Math.round(reconciled.startY - reconciled.currentY);
      const direction = roundedNetDelta > 0 ? "up" : roundedNetDelta < 0 ? "down" : "none";
      const startDisplayAtRelease =
        animatedHeight !== undefined
          ? animatedHeight < WORKER_DRAWER_MIN_HEIGHT && direction === "down"
            ? resolveWorkerDrawerHeight(savedHeight, releaseBounds)
            : Math.round(
                Math.max(0, Math.min(workerDrawerHeightUpperBound(releaseBounds), animatedHeight)),
              )
          : resolveWorkerDrawerHeight(savedHeight, releaseBounds);
      const nextDisplayAtRelease = clampWorkerDrawerHeight(
        resolveWorkerDrawerDragHeight(reconciled, {
          savedHeight,
          bounds: releaseBounds,
        }),
        releaseBounds,
      );
      const nextToSave = resolveWorkerDrawerResizeCommit({
        startDisplayHeight: startDisplayAtRelease,
        nextDisplayHeight: nextDisplayAtRelease,
        savedHeight,
        direction,
        allowAdjustedDownward: reconciled.detachedBelowBaseline,
      });
      if (nextToSave !== undefined) {
        setSavedHeight(nextToSave);
      }
    };

    activeResizeDragRef.current = abortDrag;
    window.addEventListener("pointermove", handleMove);
    window.addEventListener("pointerup", handleUp);
    window.addEventListener("pointercancel", handleCancel);
    window.addEventListener("blur", abortDrag);
    handleElement.addEventListener("lostpointercapture", handleLostCapture);
  };

  const handleResizeKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isExitingDrawer || !liveCanResize) return;
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    const currentBounds = readLayoutBounds();
    syncLayoutBounds(currentBounds);
    const startHeight = resolveWorkerDrawerHeight(savedHeight, currentBounds);
    const delta =
      event.key === "ArrowUp" ? WORKER_DRAWER_KEYBOARD_STEP : -WORKER_DRAWER_KEYBOARD_STEP;
    const nextHeight = clampWorkerDrawerHeight(startHeight + delta, currentBounds);
    const nextToSave = resolveWorkerDrawerResizeCommit({
      startDisplayHeight: startHeight,
      nextDisplayHeight: nextHeight,
      savedHeight,
      direction: delta > 0 ? "up" : "down",
    });
    if (nextToSave !== undefined) {
      setSavedHeight(nextToSave);
    }
  };

  // Row E: hidden completely (0px, U140) once any exit animation finishes.
  if (!displaySnapshot) return null;

  const displayModel = displaySnapshot.model;
  const isDisabled = displayModel.kind === "disabled";
  const displayExpanded = !isDisabled && displaySnapshot.expanded;
  const count = isDisabled ? 0 : displayModel.workers.length;
  const overTen = !isDisabled && count > PROJECT_AGENT_WORKER_NOTICE_THRESHOLD;
  const isEmpty = count === 0;
  const activity =
    !isDisabled && count > 0 ? sessionGroupActivity(displayModel.workers, locale) : undefined;
  const assignDisabled = isDisabled ? true : !displayModel.canOpenAssign || operationBusy;
  const displayShowOverTenBanner = !isDisabled && displaySnapshot.showOverTenBanner;
  const dropBannerText =
    !isDisabled && displayModel.kind === "candidate" ? copy.makeLeadAndAdd : copy.addAsWorker;
  const locateLead =
    !isDisabled &&
    displayModel.kind === "worker-team" &&
    displayModel.ownerLead.availability === "readable"
      ? copy.locateLeadLabel(displaySessionTitle(displayModel.ownerLead.title, tr))
      : undefined;

  const clampDisplayHeight = (height: number) =>
    Number.isFinite(currentMaxHeight) ? Math.min(height, currentMaxHeight) : height;
  const sectionStyle: CSSProperties | undefined = displayExpanded
    ? { height: `${clampDisplayHeight(displaySnapshot.expandedHeight)}px` }
    : exitingBody !== null
      ? { height: `${clampDisplayHeight(exitingBody.expandedHeight)}px` }
      : undefined;
  const bodySnapshot = displayExpanded ? displaySnapshot : exitingBody;
  const isExitingBody = !displayExpanded && exitingBody !== null;
  const bodyInert = isExitingDrawer || isExitingBody;

  const renderDrawerBody = (snapshot: WorkerDrawerSnapshot, bodyExiting: boolean) => {
    if (snapshot.model.kind === "disabled") return null;
    const bodyModel = snapshot.model;
    const bodyCount = bodyModel.workers.length;
    const bodyIsEmpty = bodyCount === 0;
    const bodyDropState = bodyExiting ? "idle" : dropState;
    const bodyDropRefusal = bodyExiting ? undefined : dropRefusal;
    const bodyDropText = bodyModel.kind === "candidate" ? copy.makeLeadAndAdd : copy.addAsWorker;
    const BodyDropIcon = bodyDropRefusal ? AlertTriangle : ArrowDown;

    if (bodyIsEmpty) {
      return (
        <div className="flex min-h-0 flex-1 items-center justify-center p-2">
          <div className="worker-drawer-empty-zone flex h-full w-full items-center justify-center gap-1.5 rounded-lg text-xs font-medium">
            <BodyDropIcon className="size-3.5 shrink-0" aria-hidden="true" />
            <span role={bodyExiting ? undefined : "status"}>
              {bodyDropRefusal ?? (bodyDropState === "valid" ? bodyDropText : copy.dropPlaceholder)}
            </span>
          </div>
        </div>
      );
    }

    return (
      <div
        ref={listViewportRef}
        data-worker-drawer-list=""
        data-windowed-session-viewport=""
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-1.5 py-1"
      >
        <WindowedSessionRows
          items={bodyModel.workers}
          rowKey={(worker) => worker.id}
          estimate={34}
          listLabel={copy.title(bodyCount)}
          viewport={listViewportRef}
          enabled={bodyCount > 24}
          revealKey={bodyExiting ? undefined : bodyModel.selectedWorker?.id}
          render={(worker) => {
            const detail = snapshot.workerDetails?.get(worker.id);
            const currentRecovery =
              !bodyExiting &&
              ready &&
              expanded &&
              !bodyModel.readOnly &&
              !bodyModel.providerDisabled &&
              !isDrawerProviderDisabled(access, worker) &&
              bodyModel.ownerLead.id === activeLeadId &&
              access !== null &&
              access?.device?.manage !== false &&
              (access?.status === undefined || access.status === "approved") &&
              leadStatus?.recoveryScope === recoveryScope &&
              !worker.remote
                ? leadStatus.workers.get(worker.id)
                : undefined;
            const recovery =
              currentRecovery?.recoveryRecheck === true &&
              leadStatus &&
              !withdrawn(recoveryScope, currentRecovery, leadStatus.snapshot)
                ? {
                    evidence: currentRecovery.recoveryEvidence,
                    action: {
                      scope: JSON.stringify([
                        recoveryScopeKey,
                        worker.id,
                        currentRecovery.recoveryScope,
                      ]),
                      snapshot: leadStatus.snapshot,
                      issue,
                      request: () => recheckProjectAgentWorker(bodyModel.ownerLead.id, worker.id),
                      withdraw: (removed: boolean) =>
                        withdraw(recoveryScope, currentRecovery, removed),
                      refresh: refreshWorkerStatus,
                    },
                  }
                : undefined;
            return (
              <SidebarWorkerRow
                key={worker.id}
                worker={worker}
                sidebar={sidebarActions(worker)}
                onChanged={bodyExiting ? noop : onChanged}
                detail={detail}
                recovery={recovery}
                selected={snapshot.selectedSessionId === worker.id}
                readOnly={bodyModel.readOnly}
                providerDisabled={bodyModel.providerDisabled}
                exiting={bodyExiting}
                access={access}
                busy={!bodyExiting && (operationBusy || stoppingWorkerId === worker.id)}
                onSelect={bodyExiting ? noop : () => onSelectSession(worker.id)}
                onStop={
                  bodyExiting
                    ? noop
                    : () => void handleStopWorker(bodyModel.ownerLead.id, worker.id)
                }
                onEditRole={
                  bodyExiting
                    ? noop
                    : () => setEditingRole({ leadId: bodyModel.ownerLead.id, worker, detail })
                }
                onRemove={
                  bodyExiting
                    ? noop
                    : () => onRequestRemoveWorker(bodyModel.ownerLead.id, worker, detail)
                }
                onDragStart={
                  bodyExiting
                    ? noop
                    : (event) => onStartRemoveDrag(event, bodyModel.ownerLead.id, worker)
                }
                onDragEnd={onFinishDrag}
              />
            );
          }}
        />
      </div>
    );
  };

  return (
    <>
      <section
        ref={shellRef}
        data-worker-drawer=""
        data-worker-drawer-state={displayModel.kind}
        data-worker-drawer-exiting={isExitingDrawer ? "true" : undefined}
        data-drop-state={
          isExitingDrawer || isDisabled || dropState === "idle" ? undefined : dropState
        }
        aria-label={copy.title(count)}
        aria-hidden={isExitingDrawer || undefined}
        inert={isExitingDrawer || undefined}
        onDragOver={isExitingDrawer || isDisabled ? undefined : onDragOver}
        onDragLeave={isExitingDrawer || isDisabled ? undefined : onDragLeave}
        onDrop={isExitingDrawer || isDisabled ? undefined : onDrop}
        className="worker-drawer-shell shrink-0 overflow-hidden"
      >
        <div
          ref={surfaceRef}
          style={sectionStyle}
          className="worker-drawer relative flex flex-col overflow-hidden"
        >
          {!isExitingDrawer && !isDisabled && displayExpanded && !isEmpty && (
            <div
              role="separator"
              aria-orientation="horizontal"
              aria-label={copy.resizeLabel}
              tabIndex={0}
              onPointerDown={handleResizePointerDown}
              onKeyDown={handleResizeKeyDown}
              className="worker-drawer-resize-handle absolute inset-x-0 top-0 z-10 flex h-[5px] cursor-ns-resize items-center justify-center focus-visible:outline-2 focus-visible:outline-ring"
            />
          )}

          <div
            ref={headerRef}
            data-worker-drawer-header=""
            className="flex h-[38px] shrink-0 items-center gap-1 px-2"
          >
            <Button
              type="button"
              variant="bare"
              size="content"
              disabled={isDisabled}
              tabIndex={isExitingDrawer ? -1 : undefined}
              aria-expanded={isDisabled ? false : displayExpanded}
              aria-label={copy.title(count)}
              aria-describedby={!isDisabled && overTen ? overTenHintId : undefined}
              title={!isDisabled && overTen ? copy.overTenNotice : undefined}
              onPointerDown={() => {
                if (!isExitingDrawer && !isDisabled) pointerFocusRef.current = true;
              }}
              onFocus={() => {
                if (!isExitingDrawer && !isDisabled && !pointerFocusRef.current && overTen) {
                  setKeyboardFocusHint(true);
                }
                pointerFocusRef.current = false;
              }}
              onBlur={() => setKeyboardFocusHint(false)}
              onKeyDown={(event) => {
                if (event.key === "Escape") setKeyboardFocusHint(false);
              }}
              onClick={() => {
                if (isExitingDrawer || isDisabled) return;
                setExpanded(!expanded);
              }}
              className="worker-drawer-header-btn flex h-7 min-w-0 flex-1 items-center justify-start gap-1.5 rounded-md px-1.5 text-left text-xs font-semibold disabled:opacity-100"
            >
              <ChevronUp
                className="worker-drawer-chevron size-3.5 shrink-0"
                data-expanded={!isDisabled && displayExpanded ? "true" : "false"}
                aria-hidden="true"
              />
              <span className="truncate">
                {!isDisabled && overTen ? copy.titlePrefix : copy.title(count)}
              </span>
              {!isDisabled && overTen && (
                <span
                  data-worker-over-threshold="true"
                  title={copy.overTenNotice}
                  aria-hidden="true"
                  className="worker-drawer-amber-pill inline-flex shrink-0 items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[10.5px] font-semibold tabular-nums leading-3"
                >
                  <AlertTriangle className="size-2.5 shrink-0" aria-hidden="true" />
                  <span>{count}</span>
                </span>
              )}
            </Button>
            {!isDisabled && overTen && (
              <span id={overTenHintId} className="sr-only">
                {copy.overTenNotice}
              </span>
            )}

            {!isDisabled &&
              !displayExpanded &&
              activity &&
              (activity.running > 0 || activity.waiting > 0) && (
                <span
                  data-worker-drawer-summary=""
                  className="flex shrink-0 items-center gap-1.5 pr-1 text-[11px] font-medium tabular-nums"
                  title={activity.label}
                >
                  {activity.running > 0 && (
                    <span className="inline-flex items-center gap-1">
                      <SessionContinuationDot label={activity.label} active />
                      <span>{activity.running}</span>
                    </span>
                  )}
                  {activity.waiting > 0 && (
                    <span className="inline-flex items-center gap-1">
                      <SessionContinuationDot label={activity.label} waiting />
                      <span>{activity.waiting}</span>
                    </span>
                  )}
                </span>
              )}

            {!isDisabled && locateLead && (
              <Button
                type="button"
                variant="bare"
                size="content"
                tabIndex={isExitingDrawer ? -1 : undefined}
                aria-label={locateLead}
                title={locateLead}
                onClick={() => {
                  if (isExitingDrawer) return;
                  onSelectSession(displayModel.ownerLead.id);
                }}
                className="worker-drawer-icon-btn inline-flex size-6 shrink-0 items-center justify-center rounded-md"
              >
                <ArrowLeft className="size-3.5" aria-hidden="true" />
              </Button>
            )}

            {!isDisabled && !displayModel.readOnly && (
              <Button
                type="button"
                variant="bare"
                size="content"
                tabIndex={isExitingDrawer ? -1 : undefined}
                aria-label={copy.assignLabel}
                title={copy.assignLabel}
                disabled={assignDisabled}
                onClick={() => {
                  if (isExitingDrawer) return;
                  setAssignOpen(true);
                }}
                className="worker-drawer-icon-btn inline-flex size-6 shrink-0 items-center justify-center rounded-md disabled:opacity-100"
              >
                <Plus className="size-3.5" aria-hidden="true" />
              </Button>
            )}

            {!isDisabled && displayModel.canOpenSettings && (
              <Button
                type="button"
                variant="bare"
                size="content"
                tabIndex={isExitingDrawer ? -1 : undefined}
                aria-label={copy.settingsLabel}
                title={copy.settingsLabel}
                onClick={() => {
                  if (isExitingDrawer) return;
                  onOpenSettings(displayModel.ownerLead.id);
                }}
                className="worker-drawer-icon-btn inline-flex size-6 shrink-0 items-center justify-center rounded-md disabled:opacity-100"
              >
                <Settings className="size-3.5" aria-hidden="true" />
              </Button>
            )}
          </div>

          {displayShowOverTenBanner && (
            <div
              ref={overTenBannerRef}
              role={isExitingDrawer ? undefined : "status"}
              data-worker-over-ten-notice=""
              className={cn(
                "worker-drawer-amber-pill mx-2 flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-[11px] font-medium",
                displayExpanded ? "mt-1" : "mb-1.5",
              )}
            >
              <AlertTriangle className="size-3 shrink-0" aria-hidden="true" />
              <span className="min-w-0 truncate">{copy.overTenNotice}</span>
            </div>
          )}

          {bodySnapshot !== null && bodySnapshot.model.kind !== "disabled" && (
            <div
              ref={bodyRef}
              data-worker-drawer-body=""
              data-worker-drawer-exiting-body={isExitingBody ? "true" : undefined}
              inert={isExitingBody || undefined}
              aria-hidden={isExitingBody || undefined}
              className="worker-drawer-body flex min-h-0 flex-1 flex-col"
            >
              {renderDrawerBody(bodySnapshot, bodyInert)}
            </div>
          )}

          {!isExitingDrawer && !isDisabled && liveShowDropBanner && (
            <div
              ref={dropBannerRef}
              data-worker-drop-banner=""
              role="status"
              className="worker-drawer-drop-banner shrink-0 px-2.5 py-1 text-center text-[11px] font-semibold"
            >
              {dropRefusal ?? `+ ${dropBannerText}`}
            </div>
          )}
        </div>
      </section>

      {!isExitingDrawer && model.kind !== "hidden" && model.kind !== "disabled" && assignOpen && (
        <SessionWorkerAssignmentDialog
          session={model.ownerLead}
          sessions={workerCandidateSessions}
          onClose={() => setAssignOpen(false)}
          onChanged={() => {
            void onChanged();
            setLocalStatusRevision((version) => version + 1);
          }}
          onConnectTerminal={
            onConnectTerminal ? () => onConnectTerminal(model.ownerLead.id) : undefined
          }
          onOpenIntegrations={onOpenIntegrations}
          onOpenWorkspaces={onOpenWorkspaces}
          onOpenLeadPanel={onOpenLeadPanel}
        />
      )}

      {!isExitingDrawer && model.kind !== "hidden" && model.kind !== "disabled" && editingRole && (
        <SidebarWorkerRoleDialog
          leadSessionId={editingRole.leadId}
          workerSessionId={editingRole.worker.id}
          workerName={displaySessionTitle(editingRole.worker.title, tr)}
          currentRole={editingRole.detail?.role}
          editable={!model.providerDisabled}
          onClose={() => setEditingRole(null)}
          onSaved={() => {
            void onChanged();
            setLocalStatusRevision((version) => version + 1);
          }}
        />
      )}
    </>
  );
}
