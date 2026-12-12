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
import type { ProjectAgentState } from "@agentkib/web-client";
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
import { workerDrawerCopy } from "./worker-drawer-copy";
import type { DrawerProviderAccess } from "./worker-drawer-dnd";

export type WorkerStatusDetail = ProjectAgentState["workers"][number];

function resolveWorkerDisplayStatus(
  session: ConversationSessionSummary,
  detail?: WorkerStatusDetail,
): "running" | "waiting" | "unavailable" | "idle" {
  const status = detail?.status ?? session.continuation?.status;
  if (status === "awaiting-approval" || status === "waiting-input") return "waiting";
  if (status === "running" || status === "starting" || session.externalTurn?.status === "running") {
    return "running";
  }
  if (
    status === "unavailable" ||
    (detail?.eligibility && !detail.eligibility.availability.available)
  ) {
    return "unavailable";
  }
  return "idle";
}

export function SidebarWorkerRow({
  worker,
  detail,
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
  const statusKind = resolveWorkerDisplayStatus(worker, detail);
  const stopAction =
    detail?.eligibility?.actions && "stop" in detail.eligibility.actions
      ? detail.eligibility.actions.stop
      : undefined;
  const showStop =
    !readOnly &&
    statusKind === "running" &&
    (detail?.stopEnabled === true || (detail?.stopEnabled === undefined && stopAction !== false));
  const workerProviderDisabled = sessionProviderControlsDisabled(access, worker.agent);
  const stopDisabled =
    busy ||
    providerDisabled ||
    workerProviderDisabled ||
    (stopAction !== undefined && stopAction !== true);
  const roleEditDisabled = busy || providerDisabled;

  const unavailableReason =
    detail?.eligibility && !detail.eligibility.availability.available
      ? projectAgentReasonPhrase(locale, detail.eligibility.availability.reason)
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
    unavailableReason,
    reportLine,
  ]
    .filter(Boolean)
    .join("\n");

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

  return (
    <div
      data-worker-row={worker.id}
      data-active={selected ? "true" : undefined}
      data-has-actions={readOnly ? undefined : "true"}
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
        "worker-drawer-row relative flex h-[34px] min-h-[34px] items-center gap-1 rounded-lg px-1.5 transition-colors",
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
            !readOnly && "cursor-grab active:cursor-grabbing",
          )}
        >
          <AgentIcon agent={worker.agent} compact />
          <span className="min-w-0 flex-1 truncate font-normal">{title}</span>
          {detail?.role?.label && (
            <span
              data-worker-role-chip=""
              className="worker-drawer-role-chip max-w-[54px] shrink-0 truncate rounded px-1.5 py-0.5 text-[10.5px] font-medium leading-3.5"
            >
              {detail.role.label}
            </span>
          )}
        </Button>
      </SessionDirectoryHoverCard>

      <span
        className="worker-drawer-row-indicator flex size-6 shrink-0 items-center justify-center"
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
          className="worker-drawer-row-actions flex items-center gap-0.5"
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
                  className="worker-drawer-icon-btn inline-flex size-6 shrink-0 items-center justify-center rounded-md"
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
