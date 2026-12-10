import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
} from "react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ChevronDown,
  ChevronUp,
  Plus,
  Settings,
} from "lucide-react";
import { PROJECT_AGENT_WORKER_NOTICE_THRESHOLD } from "@agentkib/runtime-protocol";
import { extractProjectAgentFailure, WindowedSessionRows } from "@agentkib/session-ui";
import type { ProjectAgentState } from "@agentkib/web-client";
import { Button } from "@agentkib/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from "@agentkib/ui/dropdown-menu";
import { cn } from "cn";
import { useOptionalAppDialogs } from "@/components/AppDialogProvider";
import {
  hasProjectAgentControl,
  requestProjectAgentControl,
} from "./conversation/features/sessions/project-agent-adapter";
import type { ConversationSessionSummary } from "@/core/types";
import { useI18n } from "@/core/useI18n";
import { AgentIcon } from "@/features/agents/AgentIcon";
import { displaySessionTitle } from "@/features/workspace/session-title";
import { SessionWorkerAssignmentDialog } from "./SessionWorkerAssignmentDialog";
import { SidebarWorkerRoleDialog } from "./SidebarWorkerRoleDialog";
import { SidebarWorkerRow } from "./SidebarWorkerRow";
import {
  countWorkerTeamActivity,
  formatWorkerTeamActivitySummary,
  workerTeamSignalKey,
  type WorkerStatusDetail,
} from "./sidebar-worker-role";
import { useSessionViewStore } from "./session-view-store";
import { workerDrawerCopy } from "./worker-drawer-copy";
import type { DrawerProviderAccess, WorkerDrawerModel } from "./worker-drawer-dnd";

const MIN_DRAWER_HEIGHT = 120;
const MIN_UPPER_LIST_HEIGHT = 180;
const DEFAULT_MIN_HEIGHT = 160;
const DEFAULT_MAX_HEIGHT = 360;
const EMPTY_DRAWER_HEIGHT = 116;

function clampDrawerHeight(requested: number, containerHeight: number): number {
  const maxByRatio = Math.floor(containerHeight * 0.6);
  const maxByUpper = Math.max(MIN_DRAWER_HEIGHT, containerHeight - MIN_UPPER_LIST_HEIGHT);
  const upperBound =
    containerHeight > 0
      ? Math.max(MIN_DRAWER_HEIGHT, Math.min(maxByRatio, maxByUpper))
      : DEFAULT_MAX_HEIGHT;
  return Math.max(MIN_DRAWER_HEIGHT, Math.min(upperBound, Math.round(requested)));
}

function defaultDrawerHeight(containerHeight: number): number {
  if (containerHeight <= 0) return 220;
  const preferred = Math.round(containerHeight * 0.36);
  return clampDrawerHeight(
    Math.max(DEFAULT_MIN_HEIGHT, Math.min(DEFAULT_MAX_HEIGHT, preferred)),
    containerHeight,
  );
}

export function SidebarWorkerDrawer({
  model,
  access,
  directoryRef,
  selectedSessionId,
  workerCandidateSessions,
  dropState,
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
  access?: DrawerProviderAccess;
  directoryRef: RefObject<HTMLDivElement | null>;
  selectedSessionId?: string;
  workerCandidateSessions: ConversationSessionSummary[];
  dropState: "idle" | "valid" | "invalid";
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
  onWorkerDetailsChange?: (
    leadId: string,
    workers: Map<string, WorkerStatusDetail>,
    signalKey: string,
  ) => void;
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
  const headerRef = useRef<HTMLDivElement>(null);
  const pointerFocusRef = useRef(false);
  const [keyboardFocusHint, setKeyboardFocusHint] = useState(false);
  const [headerMenuOpen, setHeaderMenuOpen] = useState(false);
  const listViewportRef = useRef<HTMLDivElement>(null);
  const [assignOpen, setAssignOpen] = useState(false);
  const [editingRole, setEditingRole] = useState<{
    leadId: string;
    worker: ConversationSessionSummary;
    detail?: WorkerStatusDetail;
  } | null>(null);
  const [leadStatus, setLeadStatus] = useState<{
    leadId: string;
    signalKey: string;
    workers: Map<string, WorkerStatusDetail>;
  }>();
  const [localStatusRevision, setLocalStatusRevision] = useState(0);
  const [stoppingWorkerId, setStoppingWorkerId] = useState<string>();
  const [draggingHeight, setDraggingHeight] = useState<number>();
  const [containerHeight, setContainerHeight] = useState(0);

  useLayoutEffect(() => {
    const node = directoryRef.current;
    if (!node) return;
    const measure = () => setContainerHeight(node.clientHeight);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [directoryRef]);

  const activeLeadId =
    model.kind === "lead" || model.kind === "worker-team" ? model.ownerLead.id : undefined;
  const activeLeadReadOnly =
    model.kind === "lead" || model.kind === "worker-team" ? model.readOnly : true;
  const activeWorkersSignalKey =
    model.kind === "lead" || model.kind === "worker-team"
      ? workerTeamSignalKey(model.ownerLead, model.workers)
      : "";

  // Enrich expanded lead workers with role labels, model settings, stopEnabled, and lastReportAt
  // using the existing `lead-status` IPC (zero new backend fields or protocol changes).
  useEffect(() => {
    if (!expanded || !activeLeadId || activeLeadReadOnly || !hasProjectAgentControl()) return;
    let live = true;
    const capturedSignalKey = activeWorkersSignalKey;
    void requestProjectAgentControl({ operation: "lead-status", sessionId: activeLeadId }).then(
      (value) => {
        if (!live || !value || typeof value !== "object" || !("lead" in value)) return;
        const lead = (value as { lead?: Partial<ProjectAgentState> | null }).lead;
        if (!lead || !Array.isArray(lead.workers)) return;
        const workersMap = new Map(lead.workers.map((item) => [item.sessionId, item]));
        setLeadStatus({
          leadId: activeLeadId,
          signalKey: capturedSignalKey,
          workers: workersMap,
        });
        onWorkerDetailsChange?.(activeLeadId, workersMap, capturedSignalKey);
      },
      () => undefined,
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
  ]);

  const workerDetails = useMemo(
    () => (leadStatus && leadStatus.leadId === activeLeadId ? leadStatus.workers : undefined),
    [activeLeadId, leadStatus],
  );
  // Detail statuses are authoritative only while the drawer is open and matches the current catalog snapshot.
  const workerDetailsFresh =
    expanded &&
    leadStatus !== undefined &&
    leadStatus.leadId === activeLeadId &&
    leadStatus.signalKey === activeWorkersSignalKey;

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
        setLocalStatusRevision((version) => version + 1);
      } catch (error) {
        if (dialogs) {
          void dialogs.notify({ description: extractProjectAgentFailure(error, locale).phrase });
        }
      } finally {
        setStoppingWorkerId(undefined);
      }
    },
    [dialogs, locale, onChanged, stoppingWorkerId],
  );

  const handleResizePointerDown = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const containerHeight = directoryRef.current?.clientHeight ?? 0;
      const startY = event.clientY;
      const startHeight =
        savedHeight !== undefined
          ? clampDrawerHeight(savedHeight, containerHeight)
          : defaultDrawerHeight(containerHeight);
      let latest = startHeight;
      setDraggingHeight(startHeight);

      const handleMove = (moveEvent: globalThis.PointerEvent) => {
        latest = clampDrawerHeight(startHeight + (startY - moveEvent.clientY), containerHeight);
        setDraggingHeight(latest);
      };
      const handleUp = () => {
        window.removeEventListener("pointermove", handleMove);
        window.removeEventListener("pointerup", handleUp);
        window.removeEventListener("pointercancel", handleUp);
        setDraggingHeight(undefined);
        setSavedHeight(latest);
      };
      window.addEventListener("pointermove", handleMove);
      window.addEventListener("pointerup", handleUp);
      window.addEventListener("pointercancel", handleUp);
    },
    [directoryRef, savedHeight, setSavedHeight],
  );

  const handleResizeKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
      event.preventDefault();
      const containerHeight = directoryRef.current?.clientHeight ?? 0;
      const current =
        savedHeight !== undefined
          ? clampDrawerHeight(savedHeight, containerHeight)
          : defaultDrawerHeight(containerHeight);
      const delta = event.key === "ArrowUp" ? 24 : -24;
      setSavedHeight(clampDrawerHeight(current + delta, containerHeight));
    },
    [directoryRef, savedHeight, setSavedHeight],
  );

  // Row E: hidden completely (0px, U140).
  if (model.kind === "hidden") return null;

  // Row D: host projects projectAgent.lead === true, but temporarily ineligible -> disabled bar (U16, U68).
  if (model.kind === "disabled") {
    return (
      <section
        data-worker-drawer=""
        data-worker-drawer-state="disabled"
        aria-label={copy.title(0)}
        className="worker-drawer shrink-0"
      >
        <div className="flex h-[38px] items-center gap-1 px-2">
          <Button
            type="button"
            variant="bare"
            size="content"
            disabled
            aria-expanded={false}
            className="worker-drawer-header-btn flex h-7 min-w-0 flex-1 items-center justify-start gap-1.5 rounded-md px-1.5 text-left text-xs font-semibold disabled:opacity-100"
          >
            <ChevronUp className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">{copy.title(0)}</span>
          </Button>
        </div>
      </section>
    );
  }

  const count = model.workers.length;
  const overTen = count > PROJECT_AGENT_WORKER_NOTICE_THRESHOLD;
  const isEmpty = count === 0;
  const isCandidate = model.kind === "candidate";
  const teamActivity =
    count > 0
      ? countWorkerTeamActivity(model.workers, workerDetailsFresh ? workerDetails : undefined)
      : undefined;
  const hasSummary =
    teamActivity !== undefined && (teamActivity.running > 0 || teamActivity.waiting > 0);
  const summaryTitle = formatWorkerTeamActivitySummary(teamActivity, copy);
  const hasHeaderActions = !model.readOnly || model.canOpenSettings;
  const expandedHeight = isEmpty
    ? EMPTY_DRAWER_HEIGHT
    : draggingHeight !== undefined
      ? draggingHeight
      : savedHeight !== undefined
        ? clampDrawerHeight(savedHeight, containerHeight)
        : defaultDrawerHeight(containerHeight);
  const assignDisabled = !model.canOpenAssign || operationBusy;
  const showOverTenBanner = transientOverTenNotice || (overTen && keyboardFocusHint);
  const dropBannerText = isCandidate ? copy.makeLeadAndAdd : copy.addAsWorker;

  return (
    <>
      <section
        data-worker-drawer=""
        data-worker-drawer-state={model.kind}
        data-drop-state={dropState === "idle" ? undefined : dropState}
        aria-label={copy.title(count)}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
        style={expanded ? { height: `${expandedHeight}px` } : undefined}
        className="worker-drawer relative flex shrink-0 flex-col overflow-hidden"
      >
        {expanded && !isEmpty && (
          <div
            role="separator"
            aria-orientation="horizontal"
            aria-label={copy.resizeLabel}
            tabIndex={0}
            onPointerDown={handleResizePointerDown}
            onKeyDown={handleResizeKeyDown}
            className="worker-drawer-resize-handle flex h-[5px] shrink-0 cursor-ns-resize items-center justify-center focus-visible:outline-2 focus-visible:outline-ring"
          />
        )}

        <div
          ref={headerRef}
          data-worker-drawer-header=""
          data-expanded={expanded ? "true" : "false"}
          data-has-actions={hasHeaderActions ? "true" : undefined}
          data-menu-open={headerMenuOpen ? "true" : undefined}
          onContextMenu={
            hasHeaderActions
              ? (event) => {
                  event.preventDefault();
                  setHeaderMenuOpen(true);
                }
              : undefined
          }
          className="worker-drawer-header group/drawer-header relative flex h-[38px] shrink-0 items-center gap-1 px-2 transition-colors"
        >
          <Button
            type="button"
            variant="bare"
            size="content"
            aria-expanded={expanded}
            aria-label={copy.title(count)}
            aria-describedby={overTen ? overTenHintId : undefined}
            title={overTen ? copy.overTenNotice : undefined}
            onPointerDown={() => {
              pointerFocusRef.current = true;
            }}
            onFocus={() => {
              if (!pointerFocusRef.current && overTen) setKeyboardFocusHint(true);
              pointerFocusRef.current = false;
            }}
            onBlur={() => setKeyboardFocusHint(false)}
            onKeyDown={(event) => {
              if (event.key === "Escape") setKeyboardFocusHint(false);
            }}
            onClick={() => setExpanded(!expanded)}
            className={cn(
              "worker-drawer-header-btn flex h-7 min-w-0 flex-1 items-center justify-start gap-1.5 rounded-md px-1.5 text-left text-xs font-semibold disabled:opacity-100",
              isCandidate && "worker-drawer-header-btn-candidate",
            )}
          >
            {expanded ? (
              <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" />
            ) : (
              <ChevronUp className="size-3.5 shrink-0" aria-hidden="true" />
            )}
            <span className="truncate">{overTen ? copy.titlePrefix : copy.title(count)}</span>
            {overTen && (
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
          {overTen && (
            <span id={overTenHintId} className="sr-only">
              {copy.overTenNotice}
            </span>
          )}

          {hasSummary && teamActivity && (
            <span
              data-worker-drawer-summary=""
              data-summary-tone={teamActivity.waiting > 0 ? "waiting" : "running"}
              className="worker-drawer-summary pointer-events-none flex shrink-0 items-center gap-1.5 pr-1 text-[11px] font-medium tabular-nums transition-opacity duration-150 motion-reduce:transition-none"
              title={summaryTitle}
            >
              <span
                aria-hidden="true"
                className={cn(
                  "inline-block size-1.5 shrink-0 rounded-full",
                  teamActivity.waiting > 0 ? "bg-amber-500 dark:bg-amber-400" : "bg-primary",
                )}
              />
              {teamActivity.waiting > 0 && teamActivity.running > 0 ? (
                <span className="min-w-0 truncate">
                  <span>{copy.summaryWaiting(teamActivity.waiting)}</span>
                  <span className="worker-drawer-summary-running-tail">
                    {" "}
                    · {copy.summaryRunningCompact(teamActivity.running)}
                  </span>
                </span>
              ) : teamActivity.waiting > 0 ? (
                <span>{copy.summaryWaiting(teamActivity.waiting)}</span>
              ) : (
                <span>{copy.summaryRunning(teamActivity.running)}</span>
              )}
            </span>
          )}

          {hasHeaderActions && (
            <div
              data-worker-drawer-actions=""
              className="worker-drawer-header-actions flex shrink-0 items-center gap-0.5 transition-opacity duration-150 motion-reduce:transition-none"
            >
              {!model.readOnly && (
                <Button
                  type="button"
                  variant="bare"
                  size="content"
                  aria-label={copy.assignLabel}
                  title={copy.assignLabel}
                  disabled={assignDisabled}
                  onClick={() => setAssignOpen(true)}
                  className="worker-drawer-icon-btn inline-flex size-6 shrink-0 items-center justify-center rounded-md disabled:opacity-100"
                >
                  <Plus className="size-3.5" aria-hidden="true" />
                </Button>
              )}

              {model.canOpenSettings && (
                <Button
                  type="button"
                  variant="bare"
                  size="content"
                  aria-label={copy.settingsLabel}
                  title={copy.settingsLabel}
                  onClick={() => onOpenSettings(model.ownerLead.id)}
                  className="worker-drawer-icon-btn inline-flex size-6 shrink-0 items-center justify-center rounded-md disabled:opacity-100"
                >
                  <Settings className="size-3.5" aria-hidden="true" />
                </Button>
              )}
            </div>
          )}

          {hasHeaderActions && (
            <DropdownMenu open={headerMenuOpen} onOpenChange={setHeaderMenuOpen}>
              <DropdownMenuContent
                anchor={headerRef}
                align="end"
                side="top"
                sideOffset={4}
                data-solid-action-menu=""
                data-worker-drawer-menu=""
                className="z-80 w-auto min-w-36 border border-border bg-popover text-popover-foreground shadow-lg"
              >
                {!model.readOnly && (
                  <DropdownMenuItem
                    disabled={assignDisabled}
                    className="data-disabled:opacity-100 data-disabled:text-muted-foreground"
                    onClick={() => {
                      setHeaderMenuOpen(false);
                      setAssignOpen(true);
                    }}
                  >
                    {copy.assignLabel}
                  </DropdownMenuItem>
                )}
                {model.canOpenSettings && (
                  <DropdownMenuItem
                    onClick={() => {
                      setHeaderMenuOpen(false);
                      onOpenSettings(model.ownerLead.id);
                    }}
                  >
                    {copy.settingsLabel}
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>

        {expanded && model.kind === "worker-team" && (
          <Button
            type="button"
            variant="bare"
            size="content"
            aria-label={copy.backToLeadLabel(displaySessionTitle(model.ownerLead.title, tr))}
            onClick={() => onSelectSession(model.ownerLead.id)}
            className="worker-drawer-back-bar flex h-[30px] w-full shrink-0 items-center justify-start gap-1.5 rounded-none px-2.5 text-left text-[11.5px]"
          >
            <ArrowLeft className="size-3 shrink-0" aria-hidden="true" />
            <AgentIcon agent={model.ownerLead.agent} compact />
            <span className="min-w-0 flex-1 truncate font-medium">
              {displaySessionTitle(model.ownerLead.title, tr)}
            </span>
            <span className="shrink-0 text-[10.5px] text-[var(--worker-drawer-muted-fg)]">
              · {copy.leadTag}
            </span>
          </Button>
        )}

        {showOverTenBanner && (
          <div
            role="status"
            data-worker-over-ten-notice=""
            className={cn(
              "worker-drawer-amber-pill mx-2 flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-[11px] font-medium",
              expanded ? "mt-1" : "mb-1.5",
            )}
          >
            <AlertTriangle className="size-3 shrink-0" aria-hidden="true" />
            <span className="min-w-0 truncate">{copy.overTenNotice}</span>
          </div>
        )}

        {expanded && isEmpty && (
          <div className="flex min-h-0 flex-1 items-center justify-center p-2">
            <div className="worker-drawer-empty-zone flex h-full w-full items-center justify-center gap-1.5 rounded-lg text-xs font-medium">
              <ArrowDown className="size-3.5 shrink-0" aria-hidden="true" />
              <span>{dropState === "valid" ? dropBannerText : copy.dropPlaceholder}</span>
            </div>
          </div>
        )}

        {expanded && !isEmpty && (
          <div
            ref={listViewportRef}
            data-worker-drawer-list=""
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-1.5 py-1"
          >
            <WindowedSessionRows
              items={model.workers}
              rowKey={(worker) => worker.id}
              estimate={34}
              listLabel={copy.title(count)}
              viewport={listViewportRef}
              enabled={count > 24}
              revealKey={model.selectedWorker?.id}
              render={(worker) => {
                const detail = workerDetails?.get(worker.id);
                return (
                  <SidebarWorkerRow
                    key={worker.id}
                    worker={worker}
                    detail={detail}
                    statusDetailFresh={workerDetailsFresh}
                    fromCatalog
                    teamWorkers={model.workers}
                    workerDetails={workerDetails}
                    selected={selectedSessionId === worker.id}
                    readOnly={model.readOnly}
                    providerDisabled={model.providerDisabled}
                    access={access}
                    busy={operationBusy || stoppingWorkerId === worker.id}
                    onSelect={() => onSelectSession(worker.id)}
                    onStop={() => void handleStopWorker(model.ownerLead.id, worker.id)}
                    onEditRole={() =>
                      setEditingRole({ leadId: model.ownerLead.id, worker, detail })
                    }
                    onRemove={() => onRequestRemoveWorker(model.ownerLead.id, worker, detail)}
                    onDragStart={(event) => onStartRemoveDrag(event, model.ownerLead.id, worker)}
                    onDragEnd={onFinishDrag}
                  />
                );
              }}
            />
          </div>
        )}

        {dropState === "valid" && !(expanded && isEmpty) && (
          <div
            data-worker-drop-banner=""
            className="worker-drawer-drop-banner shrink-0 px-2.5 py-1 text-center text-[11px] font-semibold"
          >
            + {dropBannerText}
          </div>
        )}
      </section>

      {assignOpen && (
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

      {editingRole && (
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
