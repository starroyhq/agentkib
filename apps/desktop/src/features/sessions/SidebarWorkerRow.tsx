import { useState, type DragEvent } from "react";
import { Ellipsis, Square } from "lucide-react";
import {
  projectAgentCopy,
  projectAgentReasonPhrase,
  readStateCopy,
  SessionContinuationDot,
  sessionContinuationCopy,
  sessionProviderControlsDisabled,
  useKeepWindowedSessionRow,
  workerModelSummary,
} from "@agentkib/session-ui";
import { Button } from "@agentkib/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@agentkib/ui/dropdown-menu";
import { cn } from "cn";
import type { ConversationSessionSummary } from "@/core/types";
import { useI18n } from "@/core/useI18n";
import { AgentIcon } from "@/features/agents/AgentIcon";
import { displaySessionTitle } from "@/features/workspace/session-title";
import { SessionDirectoryHoverCard } from "./SessionDirectoryHoverCard";
import { sessionAgentNames, worktreeLabel } from "./session-labels";
import {
  resolveSidebarWorkerInlineRole,
  resolveWorkerDisplayStatus,
  type WorkerStatusDetail,
} from "./sidebar-worker-role";
import { workerDrawerCopy } from "./worker-drawer-copy";
import type { DrawerProviderAccess } from "./worker-drawer-dnd";

export type { WorkerStatusDetail };

export function SidebarWorkerRow({
  worker,
  detail,
  statusDetailFresh = true,
  fromCatalog = true,
  teamWorkers = [],
  workerDetails,
  selected,
  readOnly,
  providerDisabled = false,
  access,
  busy,
  onSelect,
  onStop,
  onEditRole,
  onRemove,
  onDragStart,
  onDragEnd,
}: {
  worker: ConversationSessionSummary;
  detail?: WorkerStatusDetail;
  statusDetailFresh?: boolean;
  fromCatalog?: boolean;
  teamWorkers?: readonly ConversationSessionSummary[];
  workerDetails?: ReadonlyMap<string, WorkerStatusDetail>;
  selected: boolean;
  readOnly: boolean;
  providerDisabled?: boolean;
  access?: DrawerProviderAccess;
  busy: boolean;
  onSelect: () => void;
  onStop: () => void;
  onEditRole: () => void;
  onRemove: () => void;
  onDragStart: (event: DragEvent) => void;
  onDragEnd: () => void;
}) {
  const { locale, tr, formatDateTime } = useI18n();
  const copy = workerDrawerCopy[locale];
  const management = projectAgentCopy(locale);
  const continuationCopy = sessionContinuationCopy(locale);
  const [menuOpen, setMenuOpen] = useState(false);
  useKeepWindowedSessionRow(menuOpen);

  const title = displaySessionTitle(worker.title, tr);
  const freshDetail = statusDetailFresh ? detail : undefined;
  const statusKind = resolveWorkerDisplayStatus(worker, freshDetail);
  // Keep host stop capability separate from status freshness so refetching never
  // turns a host-refused stop into a clickable button before affirmative capability arrives.
  const stopAction =
    detail?.eligibility?.actions && "stop" in detail.eligibility.actions
      ? detail.eligibility.actions.stop
      : undefined;
  const stopPermitted =
    detail !== undefined &&
    detail.stopEnabled !== false &&
    stopAction !== false &&
    (detail.stopEnabled === true || stopAction === true);
  const showStop = !readOnly && statusKind === "running" && stopPermitted;
  const workerProviderDisabled = sessionProviderControlsDisabled(access, worker.agent);
  const stopDisabled =
    busy ||
    providerDisabled ||
    workerProviderDisabled ||
    (stopAction !== undefined && stopAction !== true);
  const roleEditDisabled = busy || providerDisabled;

  const unavailableReason =
    freshDetail?.eligibility && !freshDetail.eligibility.availability.available
      ? projectAgentReasonPhrase(locale, freshDetail.eligibility.availability.reason)
      : undefined;
  const modelLine = detail?.settings ? workerModelSummary(locale, detail.settings) : undefined;
  const executionLine =
    detail?.eligibility?.executionSide === "terminal"
      ? management.executionTerminal
      : detail?.eligibility?.executionSide === "external"
        ? management.executionExternal
        : undefined;
  const reportLine = detail?.lastReportAt
    ? copy.lastReported(formatDateTime(detail.lastReportAt))
    : undefined;
  const isUnread = worker.readState?.status === "unread";
  const unreadCopy = readStateCopy(locale);
  const unreadLabel = worker.readState?.latestResult ? unreadCopy.unread : unreadCopy.manualUnread;
  const statusLabel =
    statusKind === "waiting"
      ? management.status["awaiting-approval"]
      : statusKind === "running"
        ? continuationCopy.running
        : statusKind === "unavailable"
          ? (unavailableReason ?? copy.workerUnavailable)
          : undefined;
  const showIndicator = statusKind !== "idle" || isUnread;
  const indicatorLabel =
    statusKind === "idle"
      ? unreadLabel
      : isUnread && statusLabel
        ? `${statusLabel} · ${unreadLabel}`
        : (statusLabel ?? unreadLabel);

  const inlineRole = resolveSidebarWorkerInlineRole({
    worker,
    title,
    fromCatalog,
    roleLabel: detail?.role?.label,
    teamWorkers,
    workerDetails,
    tr,
  });

  const hoverDetails = [
    [sessionAgentNames[worker.agent], executionLine].filter(Boolean).join(" · "),
    detail?.role?.label
      ? detail.role.description
        ? `${detail.role.label} — ${detail.role.description}`
        : detail.role.label
      : "",
    detail?.title && detail.title !== title ? detail.title : "",
    modelLine,
    worker.worktree ? worktreeLabel(worker.worktree, tr) : "",
    statusLabel ?? (isUnread ? unreadLabel : ""),
    reportLine,
  ]
    .filter(Boolean)
    .join("\n");

  return (
    <div
      data-worker-row={worker.id}
      data-active={selected ? "true" : undefined}
      data-has-actions={!readOnly ? "true" : undefined}
      data-menu-open={menuOpen ? "true" : undefined}
      onContextMenu={
        readOnly
          ? undefined
          : (event) => {
              event.preventDefault();
              setMenuOpen(true);
            }
      }
      className={cn(
        "worker-drawer-row group/worker-row relative flex h-[34px] min-h-[34px] items-center gap-1 rounded-lg px-1.5 transition-colors",
      )}
    >
      <SessionDirectoryHoverCard title={title} details={hoverDetails} disabled={menuOpen}>
        <Button
          type="button"
          variant="bare"
          size="content"
          draggable={!readOnly && !busy}
          aria-current={selected ? "page" : undefined}
          onDragStart={readOnly ? undefined : onDragStart}
          onDragEnd={readOnly ? undefined : onDragEnd}
          onClick={onSelect}
          className={cn(
            "flex h-full min-w-0 flex-1 items-center justify-start gap-1.5 rounded-md px-1 text-left text-[12.5px] leading-tight",
            selected && "font-semibold",
            !readOnly && "cursor-grab active:cursor-grabbing",
          )}
        >
          <AgentIcon agent={worker.agent} compact />
          <span className="flex min-w-0 flex-1 items-baseline gap-1">
            <span className="min-w-0 truncate">{title}</span>
            {inlineRole?.placement === "inline" && (
              <span
                data-worker-role=""
                className="worker-drawer-role max-w-[76px] shrink-0 truncate text-[11px] font-normal"
              >
                · {inlineRole.label}
              </span>
            )}
          </span>
          {inlineRole?.placement === "trailing" && (
            <span
              data-worker-role=""
              className="worker-drawer-role max-w-[44px] shrink-0 truncate text-[11px] font-normal"
            >
              {inlineRole.label}
            </span>
          )}
        </Button>
      </SessionDirectoryHoverCard>

      <span
        className="worker-drawer-row-indicator pointer-events-none grid size-6 shrink-0 place-items-center transition-opacity duration-150 motion-reduce:transition-none"
        data-worker-status={
          showIndicator ? (statusKind === "idle" ? "unread" : statusKind) : undefined
        }
      >
        {showIndicator &&
          (statusKind === "unavailable" ? (
            <span
              role="img"
              aria-label={indicatorLabel}
              title={indicatorLabel}
              className="inline-block size-2 rounded-full bg-amber-600 dark:bg-amber-400"
            />
          ) : (
            <SessionContinuationDot
              label={indicatorLabel}
              active={statusKind === "running"}
              waiting={statusKind === "waiting"}
              unread={isUnread}
            />
          ))}
      </span>

      {!readOnly && (
        <div
          data-worker-row-actions=""
          className="worker-drawer-row-actions flex shrink-0 items-center gap-0.5 transition-opacity duration-150 motion-reduce:transition-none"
        >
          {showStop && (
            <Button
              type="button"
              variant="bare"
              size="content"
              aria-label={management.stopWorker}
              title={management.stopWorker}
              disabled={stopDisabled}
              onClick={(event) => {
                event.stopPropagation();
                onStop();
              }}
              className="worker-drawer-icon-btn worker-drawer-stop-btn inline-flex size-6 shrink-0 items-center justify-center rounded-md disabled:opacity-100"
            >
              <Square className="size-2.5 fill-current" aria-hidden="true" />
            </Button>
          )}

          <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  variant="bare"
                  size="content"
                  aria-label={copy.workerMenuLabel(title)}
                  title={copy.workerMenuLabel(title)}
                  onClick={(event) => event.stopPropagation()}
                  className="worker-drawer-icon-btn worker-drawer-more-btn inline-flex size-6 shrink-0 items-center justify-center rounded-md disabled:opacity-100"
                />
              }
            >
              <Ellipsis className="size-3.5" aria-hidden="true" />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              side="top"
              sideOffset={4}
              data-solid-action-menu=""
              data-worker-drawer-menu=""
              className="z-80 min-w-36 border border-border bg-popover text-popover-foreground shadow-lg"
            >
              <DropdownMenuItem
                disabled={roleEditDisabled}
                className="data-disabled:opacity-100 data-disabled:text-muted-foreground"
                onClick={() => {
                  setMenuOpen(false);
                  onEditRole();
                }}
              >
                {copy.setRoleMenu}
              </DropdownMenuItem>
              {showStop && (
                <DropdownMenuItem
                  disabled={stopDisabled}
                  className="data-disabled:opacity-100 data-disabled:text-muted-foreground"
                  onClick={() => {
                    setMenuOpen(false);
                    onStop();
                  }}
                >
                  {management.stopWorker}
                </DropdownMenuItem>
              )}
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                disabled={busy}
                className="data-disabled:opacity-100 data-disabled:text-muted-foreground"
                onClick={() => {
                  setMenuOpen(false);
                  onRemove();
                }}
              >
                {management.removeWorker}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      )}
    </div>
  );
}
