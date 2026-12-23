import type { ProjectAgentState } from "@agentkib/web-client";
import { Menu } from "@base-ui/react/menu";
import { Tooltip } from "@base-ui/react/tooltip";
import { Bot, ExternalLink, Info, MoreHorizontal, Trash2, UserCog } from "lucide-react";
import {
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import { ProjectAgentAdmissionRetry } from "../../project-agent-admission-retry";
import {
  formatShortRelativeTime,
  workerModelSummary,
  type ProjectAgentCopy,
} from "../../project-agent-copy";
import { projectAgentWorkerUnavailableText } from "../../project-agent-reasons";
import { useSessionPlatform } from "../../session-platform";
import type { ProjectAgentNoticeClock } from "./project-agent-notice";
import { WorkerReviewBadge } from "./project-agent-review-loops";

export type ProjectAgentWorker = ProjectAgentState["workers"][number];
type WorkerReviewBadgeModel = ComponentProps<typeof WorkerReviewBadge>["badge"];

export type SolidActionMenuItem = {
  id: string;
  label: string;
  icon?: ReactNode;
  disabled?: boolean;
  variant?: "default" | "destructive";
  separatorBefore?: boolean;
  onSelect: () => void;
};

/** 100% solid popup menu (U273 #2), shared by the Project Agent header and Worker rows. */
export function SolidActionMenu({
  label,
  items,
  open,
  onOpenChange,
  triggerClassName,
}: {
  label: string;
  items: readonly SolidActionMenuItem[];
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  triggerClassName?: string;
}) {
  const {
    components: {
      Button,
      DropdownMenu,
      DropdownMenuTrigger,
      DropdownMenuContent,
      DropdownMenuItem,
      DropdownMenuSeparator,
      mergeClassNames,
    },
  } = useSessionPlatform();

  if (!items.length) return null;

  const stopBubble = (event: { stopPropagation: () => void }) => {
    event.stopPropagation();
  };

  if (
    DropdownMenu &&
    DropdownMenuTrigger &&
    DropdownMenuContent &&
    DropdownMenuItem &&
    DropdownMenuSeparator
  ) {
    return (
      <DropdownMenu open={open} onOpenChange={onOpenChange}>
        <DropdownMenuTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={label}
              className={mergeClassNames(
                "size-7 shrink-0 text-muted-foreground hover:text-foreground",
                triggerClassName,
              )}
              onClick={stopBubble}
              onKeyDown={stopBubble}
            />
          }
        >
          <MoreHorizontal aria-hidden="true" className="size-4" />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          side="bottom"
          sideOffset={4}
          data-solid-action-menu=""
          className="min-w-40 border border-border bg-popover p-1 text-popover-foreground shadow-lg"
          onClick={stopBubble}
        >
          {items.map((item) => (
            <div key={item.id}>
              {item.separatorBefore && <DropdownMenuSeparator />}
              <DropdownMenuItem
                variant={item.variant ?? "default"}
                disabled={item.disabled}
                className="data-disabled:opacity-100 data-disabled:text-muted-foreground"
                onClick={(event) => {
                  event.stopPropagation();
                  if (!item.disabled) item.onSelect();
                }}
              >
                {item.icon}
                <span>{item.label}</span>
              </DropdownMenuItem>
            </div>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    );
  }

  return (
    <Menu.Root open={open} onOpenChange={onOpenChange}>
      <Menu.Trigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={label}
            className={mergeClassNames(
              "size-7 shrink-0 text-muted-foreground hover:text-foreground",
              triggerClassName,
            )}
            onClick={stopBubble}
            onKeyDown={stopBubble}
          />
        }
      >
        <MoreHorizontal aria-hidden="true" className="size-4" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner align="end" side="bottom" sideOffset={4} className="z-50 outline-none">
          <Menu.Popup
            data-solid-action-menu=""
            className="min-w-40 rounded-xl border border-border bg-popover p-1 text-popover-foreground shadow-lg outline-none"
            onClick={stopBubble}
          >
            {items.map((item) => (
              <div key={item.id}>
                {item.separatorBefore && <Menu.Separator className="-mx-1 my-1 h-px bg-border" />}
                <Menu.Item
                  disabled={item.disabled}
                  data-variant={item.variant ?? "default"}
                  className={
                    item.variant === "destructive"
                      ? "flex cursor-default items-center gap-1.5 rounded-md px-2 py-1.5 text-sm text-destructive-text outline-none select-none focus:bg-destructive/10 data-disabled:pointer-events-none data-disabled:opacity-100 data-disabled:text-muted-foreground"
                      : "flex cursor-default items-center gap-1.5 rounded-md px-2 py-1.5 text-sm outline-none select-none focus:bg-accent focus:text-accent-foreground data-disabled:pointer-events-none data-disabled:opacity-100 data-disabled:text-muted-foreground"
                  }
                  onClick={(event) => {
                    event.stopPropagation();
                    if (!item.disabled) item.onSelect();
                  }}
                >
                  {item.icon}
                  <span>{item.label}</span>
                </Menu.Item>
              </div>
            ))}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

const HOVER_DELAY_MS = 350;

function WorkerDetailFields({
  copy,
  modelSummary,
  locationText,
  fullReportTime,
  taskTitle,
  roleDescription,
}: {
  copy: ProjectAgentCopy;
  modelSummary?: string;
  locationText?: string;
  fullReportTime?: string;
  taskTitle?: string;
  roleDescription?: string;
}) {
  const hasAny = Boolean(
    modelSummary || locationText || fullReportTime || taskTitle || roleDescription,
  );
  if (!hasAny) return null;
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-xs leading-4">
      {modelSummary && (
        <>
          <dt className="shrink-0 text-muted-foreground">{copy.detailModel}</dt>
          <dd className="mb-0 min-w-0 text-right font-mono text-[11px] text-foreground [overflow-wrap:anywhere]">
            {modelSummary}
          </dd>
        </>
      )}
      {locationText && (
        <>
          <dt className="shrink-0 text-muted-foreground">{copy.detailLocation}</dt>
          <dd className="mb-0 min-w-0 text-right text-foreground">{locationText}</dd>
        </>
      )}
      {fullReportTime && (
        <>
          <dt className="shrink-0 text-muted-foreground">{copy.detailLastReport}</dt>
          <dd className="mb-0 min-w-0 text-right tabular-nums text-foreground">{fullReportTime}</dd>
        </>
      )}
      {taskTitle && (
        <>
          <dt className="shrink-0 text-muted-foreground">{copy.detailTask}</dt>
          <dd className="mb-0 min-w-0 text-pretty text-left break-words text-foreground">
            {taskTitle}
          </dd>
        </>
      )}
      {roleDescription && (
        <>
          <dt className="shrink-0 text-muted-foreground">{copy.detailRole}</dt>
          <dd className="mb-0 min-w-0 text-pretty text-left break-words text-foreground">
            {roleDescription}
          </dd>
        </>
      )}
    </dl>
  );
}

export function ProjectAgentWorkerRow({
  worker,
  agent,
  locale,
  copy,
  formatCatalogTime,
  retryClock,
  reviewBadge,
  recovery,
  showStop,
  stopDisabled,
  canEditRole,
  roleDisabled,
  canRemove,
  removing,
  expanded,
  busy,
  touchTarget,
  onOpen,
  onStop,
  onEditRole,
  onRequestRemove,
  onConfirmRemove,
  onCancelRemove,
  onToggleDetails,
}: {
  worker: ProjectAgentWorker;
  agent?: string;
  locale: string;
  copy: ProjectAgentCopy;
  formatCatalogTime: (value: string) => string;
  retryClock?: ProjectAgentNoticeClock;
  reviewBadge?: WorkerReviewBadgeModel;
  recovery?: ReactNode;
  showStop: boolean;
  stopDisabled: boolean;
  canEditRole: boolean;
  roleDisabled: boolean;
  canRemove: boolean;
  removing: boolean;
  expanded: boolean;
  busy: boolean;
  touchTarget?: string;
  onOpen: (sessionId: string) => void;
  onStop: () => void;
  onEditRole: () => void;
  onRequestRemove: () => void;
  onConfirmRemove: () => void;
  onCancelRemove: () => void;
  onToggleDetails: () => void;
}) {
  const {
    components: { Button, agentMark, mergeClassNames },
    historySearch,
  } = useSessionPlatform();
  const rowRef = useRef<HTMLDivElement>(null);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastPointerTypeRef = useRef<string>("mouse");
  const [menuOpen, setMenuOpen] = useState(false);
  const [hoverOpen, setHoverOpen] = useState(false);

  const clearHoverTimer = () => {
    if (hoverTimerRef.current !== null) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  };

  const cancelHover = () => {
    clearHoverTimer();
    setHoverOpen(false);
  };

  useEffect(() => {
    if (expanded || menuOpen || removing) clearHoverTimer();
  }, [expanded, menuOpen, removing]);

  useEffect(() => () => clearHoverTimer(), []);

  useEffect(() => {
    if (!hoverOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") cancelHover();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hoverOpen]);

  const workerUnavailable = projectAgentWorkerUnavailableText(locale, worker);
  const executionLabel =
    worker.eligibility?.executionSide === "terminal"
      ? copy.executionTerminal
      : worker.eligibility?.executionSide === "external"
        ? copy.executionExternal
        : undefined;
  const agentLabel = agent && historySearch?.agentName ? historySearch.agentName(agent) : undefined;
  const locationText = executionLabel
    ? agentLabel
      ? `${executionLabel} (${agentLabel})`
      : executionLabel
    : undefined;
  const modelSummary = worker.settings ? workerModelSummary(locale, worker.settings) : "";
  const fullReportTime = worker.lastReportAt ? formatCatalogTime(worker.lastReportAt) : "";
  const shortTime = worker.lastReportAt ? formatShortRelativeTime(locale, worker.lastReportAt) : "";
  const taskTitle = worker.title?.trim() ?? "";
  const showSubtitle = Boolean(taskTitle) && taskTitle !== worker.name.trim();
  const roleDescription = worker.role?.description?.trim() ?? "";
  const hasExtraDetails = Boolean(
    modelSummary || locationText || fullReportTime || taskTitle || roleDescription,
  );
  const showHoverCard = hoverOpen && hasExtraDetails && !expanded && !menuOpen && !removing;

  const confirmation = removing ? (
    <div
      data-operation-row=""
      data-worker-remove-confirm={worker.sessionId}
      className="grid gap-2.5 border-b border-destructive/30 bg-destructive/10 px-4 py-3 dark:bg-destructive/15"
    >
      <p className="text-xs leading-5 text-foreground">{copy.removeConfirm(worker.name)}</p>
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={touchTarget}
          disabled={busy}
          onClick={onCancelRemove}
        >
          {copy.cancel}
        </Button>
        <Button
          type="button"
          variant="destructive"
          size="sm"
          className={touchTarget}
          disabled={busy}
          onClick={onConfirmRemove}
        >
          {copy.removeWorker}
        </Button>
      </div>
    </div>
  ) : null;

  const menuItems: SolidActionMenuItem[] = [
    ...(hasExtraDetails
      ? [
          {
            id: "details",
            label: copy.workerDetails,
            icon: <Info aria-hidden="true" className="size-3.5" />,
            onSelect: () => {
              cancelHover();
              onToggleDetails();
            },
          },
        ]
      : []),
    {
      id: "open",
      label: copy.openSession,
      icon: <ExternalLink aria-hidden="true" className="size-3.5" />,
      onSelect: () => {
        cancelHover();
        onOpen(worker.sessionId);
      },
    },
    ...(canEditRole
      ? [
          {
            id: "role",
            label: copy.setRole,
            icon: <UserCog aria-hidden="true" className="size-3.5" />,
            disabled: roleDisabled,
            onSelect: () => {
              cancelHover();
              onEditRole();
            },
          },
        ]
      : []),
    ...(canRemove
      ? [
          {
            id: "remove",
            label: copy.removeWorker,
            icon: <Trash2 aria-hidden="true" className="size-3.5" />,
            variant: "destructive" as const,
            separatorBefore: true,
            onSelect: () => {
              cancelHover();
              onRequestRemove();
            },
          },
        ]
      : []),
  ];

  const handlePointerEnter = (event: PointerEvent<HTMLDivElement>) => {
    lastPointerTypeRef.current = event.pointerType || "mouse";
  };

  const handleMouseEnter = (_event: MouseEvent<HTMLDivElement>) => {
    if (
      lastPointerTypeRef.current === "touch" ||
      expanded ||
      menuOpen ||
      !hasExtraDetails ||
      hoverTimerRef.current !== null
    ) {
      return;
    }
    hoverTimerRef.current = setTimeout(() => {
      hoverTimerRef.current = null;
      setHoverOpen(true);
    }, HOVER_DELAY_MS);
  };

  const isRunning = worker.status === "running" || worker.status === "starting";
  const isWaitingApproval =
    worker.status === "awaiting-approval" || worker.status === "waiting-approval";
  const isWaiting = isWaitingApproval || worker.status === "waiting-input";
  const isIdle = worker.status === "idle";
  const isUnavailable = Boolean(workerUnavailable) || (!isRunning && !isWaiting && !isIdle);

  const renderStatus = () => {
    if (isUnavailable) {
      const label = workerUnavailable ?? copy.status.unavailable;
      return (
        <span
          data-worker-status-slot=""
          className="inline-flex min-w-0 max-w-36 items-center gap-1.5 text-xs font-medium text-amber-800 dark:text-amber-300"
          title={label}
        >
          <span
            aria-hidden="true"
            data-worker-status-tone="unavailable"
            className="inline-block size-1.5 shrink-0 rounded-full bg-amber-500"
          />
          <span
            data-worker-availability-reason={workerUnavailable ? "" : undefined}
            className="truncate"
          >
            {label}
          </span>
        </span>
      );
    }
    if (isRunning) {
      const label = copy.status[worker.status] ?? copy.status.running;
      return (
        <span
          data-worker-status-slot=""
          className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-xs font-medium text-primary-text"
        >
          <span
            aria-hidden="true"
            data-worker-status-tone="running"
            className="inline-block size-3 shrink-0 animate-spin rounded-full border-[1.5px] border-primary border-t-transparent motion-reduce:animate-none"
          />
          <span>{label}</span>
        </span>
      );
    }
    if (isWaiting) {
      const label = isWaitingApproval
        ? copy.status["awaiting-approval"]
        : copy.status["waiting-input"];
      return (
        <span
          data-worker-status-slot=""
          className="inline-flex min-w-0 max-w-36 items-center gap-1.5 text-xs font-medium text-amber-800 dark:text-amber-300"
          title={label}
        >
          <span
            aria-hidden="true"
            data-worker-status-tone="waiting"
            className="inline-block size-1.5 shrink-0 rounded-full bg-amber-500"
          />
          <span className="truncate">{label}</span>
        </span>
      );
    }
    return (
      <span
        data-worker-status-slot=""
        className="shrink-0 whitespace-nowrap text-xs text-muted-foreground"
      >
        {copy.status.idle}
      </span>
    );
  };

  // A pending recovery check still belongs to this assignment while confirmation is open.
  const workerRow = (
    <div
      ref={rowRef}
      hidden={removing}
      inert={removing}
      role="button"
      tabIndex={0}
      data-operation-row=""
      data-worker-row={worker.sessionId}
      aria-label={worker.name}
      onPointerEnter={handlePointerEnter}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={cancelHover}
      onMouseDown={cancelHover}
      onBlur={cancelHover}
      onClick={() => {
        cancelHover();
        onOpen(worker.sessionId);
      }}
      onKeyDown={(event) => {
        if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
          event.preventDefault();
          cancelHover();
          onOpen(worker.sessionId);
        }
      }}
      className="cursor-pointer border-b border-border/60 px-3.5 py-2.5 transition-colors hover:bg-muted/40 focus-visible:bg-muted/50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
    >
      <div className="flex min-w-0 items-center gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <span
            aria-hidden="true"
            data-worker-agent-icon={agent ?? "default"}
            className={mergeClassNames(
              "inline-flex size-[18px] shrink-0 items-center justify-center rounded-[5px]",
              !agent || !agentMark ? "bg-muted text-muted-foreground" : undefined,
            )}
          >
            {agent && agentMark ? agentMark(agent, 18) : <Bot className="size-3.5" />}
          </span>
          <span className="min-w-0 truncate text-[13px] leading-5 font-semibold text-foreground">
            {worker.name}
          </span>
          {worker.role?.label && (
            <span
              data-worker-role-badge=""
              title={worker.role.label}
              className="inline-flex max-w-[84px] shrink-0 items-center truncate rounded border border-primary/25 bg-primary/10 px-1.5 py-0.5 text-[11px] leading-4 font-medium text-primary-text"
            >
              {worker.role.label}
            </span>
          )}
          {reviewBadge && <WorkerReviewBadge badge={reviewBadge} copy={copy} />}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {renderStatus()}
          {showStop && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={mergeClassNames("h-6.5 px-2 text-[11px] font-medium", touchTarget)}
              disabled={stopDisabled}
              onClick={(event) => {
                event.stopPropagation();
                cancelHover();
                onStop();
              }}
              onKeyDown={(event) => event.stopPropagation()}
            >
              {copy.stopWorker}
            </Button>
          )}
          <SolidActionMenu
            label={copy.workerMoreActions(worker.name)}
            items={menuItems}
            open={menuOpen}
            onOpenChange={(next) => {
              if (next) cancelHover();
              setMenuOpen(next);
            }}
            triggerClassName={touchTarget}
          />
        </div>
      </div>

      {(showSubtitle || shortTime) && (
        <div className="mt-0.5 flex min-w-0 items-baseline justify-between gap-2 pl-[25px] text-xs leading-4 text-muted-foreground">
          <span className="min-w-0 truncate" title={showSubtitle ? taskTitle : undefined}>
            {showSubtitle ? taskTitle : ""}
          </span>
          {shortTime && (
            <span
              data-worker-relative-time=""
              className="shrink-0 tabular-nums text-[11px] text-muted-foreground"
            >
              {shortTime}
            </span>
          )}
        </div>
      )}

      {isUnavailable && retryClock && worker.admissionRetryAt !== undefined && (
        <div className="pl-[25px]">
          <ProjectAgentAdmissionRetry
            locale={locale}
            retryAt={worker.admissionRetryAt}
            clock={retryClock}
          />
        </div>
      )}

      {recovery && (
        <div className="mt-1.5 pl-[25px]" onClick={(event) => event.stopPropagation()}>
          {recovery}
        </div>
      )}

      {expanded && hasExtraDetails && (
        <div
          data-worker-detail-panel={worker.sessionId}
          className="mt-2 ml-[25px] cursor-default rounded-lg border border-border/75 bg-muted px-3 py-2"
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
        >
          <WorkerDetailFields
            copy={copy}
            modelSummary={modelSummary || undefined}
            locationText={locationText}
            fullReportTime={fullReportTime || undefined}
            taskTitle={taskTitle || undefined}
            roleDescription={roleDescription || undefined}
          />
        </div>
      )}

      {showHoverCard && (
        <Tooltip.Root open disableHoverablePopup>
          <Tooltip.Portal>
            <Tooltip.Positioner
              anchor={rowRef}
              side="top"
              align="start"
              sideOffset={6}
              collisionPadding={10}
              className="pointer-events-none z-[90]"
            >
              <Tooltip.Popup
                data-worker-hover-card=""
                role="tooltip"
                className="w-72 max-w-[calc(100vw-24px)] rounded-xl border border-border bg-popover p-3 text-xs text-popover-foreground shadow-lg outline-none"
              >
                <WorkerDetailFields
                  copy={copy}
                  modelSummary={modelSummary || undefined}
                  locationText={locationText}
                  fullReportTime={fullReportTime || undefined}
                  taskTitle={taskTitle || undefined}
                  roleDescription={roleDescription || undefined}
                />
              </Tooltip.Popup>
            </Tooltip.Positioner>
          </Tooltip.Portal>
        </Tooltip.Root>
      )}
    </div>
  );
  return (
    <>
      {workerRow}
      {confirmation}
    </>
  );
}
