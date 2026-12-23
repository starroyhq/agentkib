import { useState, type DragEvent } from "react";
import { LoaderCircle, Square } from "lucide-react";
import {
  ProjectAgentAdmissionRetry,
  ProjectAgentWorkerRecovery,
  projectAgentCopy,
  projectAgentReasonPhrase,
  projectWorkerAdmission,
  readStateCopy,
  SessionContinuationDot,
  sessionContinuationCopy,
  sessionProviderControlsDisabled,
  type ProjectAgentNoticeClock,
  type ProjectAgentWorkerRecoveryAction,
  type SessionManagementRowMenuProps,
  workerModelSummary,
  useDelayedBusy,
} from "@agentkib/session-ui";
import type { ProjectAgentState } from "@agentkib/web-client";
import { Button } from "@agentkib/ui/button";
import { DropdownMenuItem, DropdownMenuSeparator } from "@agentkib/ui/dropdown-menu";
import { cn } from "cn";
import type { ConversationSessionSummary } from "@/core/types";
import { useI18n } from "@/core/useI18n";
import { AgentIcon } from "@/features/agents/AgentIcon";
import { displaySessionTitle } from "@/features/workspace/session-title";
import { SessionRowMenu } from "./SessionRowMenu";
import { SessionDirectoryHoverCard } from "./SessionDirectoryHoverCard";
import { sessionAgentNames, worktreeLabel } from "./session-labels";
import { workerDrawerCopy } from "./worker-drawer-copy";
import type { DrawerProviderAccess } from "./worker-drawer-dnd";

export type WorkerStatusDetail = ProjectAgentState["workers"][number] & {
  retryClock?: ProjectAgentNoticeClock;
};

export function SidebarWorkerRow({
  worker,
  sidebar,
  onChanged,
  detail,
  recovery,
  selected,
  readOnly,
  providerDisabled = false,
  exiting = false,
  access,
  busy,
  removing = false,
  removeDisabled = false,
  onRetryRemove,
  onSelect,
  onStop,
  onEditRole,
  onRemove,
  onDragStart,
  onDragEnd,
}: {
  worker: ConversationSessionSummary;
  sidebar: SessionManagementRowMenuProps["sidebar"];
  onChanged: () => void;
  detail?: WorkerStatusDetail;
  recovery?: { evidence: unknown; action: ProjectAgentWorkerRecoveryAction };
  selected: boolean;
  readOnly: boolean;
  providerDisabled?: boolean;
  exiting?: boolean;
  access?: DrawerProviderAccess;
  busy: boolean;
  removing?: boolean;
  removeDisabled?: boolean;
  onRetryRemove?: () => void;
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
  const showRemoval = useDelayedBusy(removing);
  const showRemovalText = useDelayedBusy(removing, 3_000);

  const title = displaySessionTitle(worker.title, tr);
  const workerProviderDisabled = sessionProviderControlsDisabled(access, worker.agent);
  const admission = projectWorkerAdmission({
    surface: "drawer",
    worker: detail,
    catalogStatus: worker.continuation?.status,
    externalRunning: worker.externalTurn?.status === "running",
    mayStop: !readOnly && !exiting,
    controlsDisabled: busy || providerDisabled || workerProviderDisabled,
    currentRecheck: !!recovery && !readOnly && !exiting && !workerProviderDisabled,
    clock: detail?.retryClock,
  });
  const waiting = admission.activity === "approval" || admission.activity === "input";
  const statusKind = waiting ? "waiting" : admission.activity;
  const showStop = admission.stop !== "hidden";
  const stopDisabled = admission.stop === "disabled";
  const roleEditDisabled = busy || providerDisabled;

  const unavailableReason = admission.reason && projectAgentReasonPhrase(locale, admission.reason);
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
        : admission.refusal !== "none"
          ? (unavailableReason ?? copy.workerUnavailable)
          : undefined;
  const showIndicator = statusKind !== "idle" || isUnread;
  const indicatorLabel =
    statusKind === "idle"
      ? unreadLabel
      : isUnread && statusLabel
        ? `${statusLabel} · ${unreadLabel}`
        : (statusLabel ?? unreadLabel);

  const row = (
    <div
      data-worker-row={worker.id}
      data-active={selected ? "true" : undefined}
      data-has-actions={readOnly || exiting ? undefined : "true"}
      data-menu-open={!exiting && menuOpen ? "true" : undefined}
      data-session-menu-row
      data-worker-removing={removing ? "true" : undefined}
      className={cn(
        "worker-drawer-row relative flex h-[34px] min-h-[34px] items-center gap-1 rounded-lg px-1.5 transition-colors",
      )}
    >
      <SessionDirectoryHoverCard
        title={title}
        details={hoverDetails}
        disabled={menuOpen || exiting}
      >
        <Button
          type="button"
          variant="bare"
          size="content"
          tabIndex={exiting ? -1 : undefined}
          draggable={!readOnly && !busy && !removeDisabled && !exiting}
          aria-current={selected ? "page" : undefined}
          onDragStart={readOnly || exiting ? undefined : onDragStart}
          onDragEnd={readOnly || exiting ? undefined : onDragEnd}
          onClick={exiting ? undefined : onSelect}
          className={cn(
            "@container/worker-title flex h-full min-w-0 flex-1 items-center justify-start gap-1.5 rounded-md px-1 text-left text-[12.5px] leading-tight",
            !readOnly && !exiting && "cursor-grab active:cursor-grabbing",
          )}
        >
          <AgentIcon agent={worker.agent} compact />
          <span className="min-w-0 flex-1 truncate font-normal">{title}</span>
          {detail?.role?.label && (
            <span
              data-worker-role-chip=""
              className={cn(
                "worker-drawer-role-chip max-w-[54px] shrink-0 truncate rounded px-1.5 py-0.5 text-[10.5px] font-medium leading-3.5",
                showRemoval && "@max-[116px]/worker-title:hidden",
              )}
            >
              {detail.role.label}
            </span>
          )}
        </Button>
      </SessionDirectoryHoverCard>

      {showRemoval && (
        <span
          role="status"
          aria-label={copy.removingWorker}
          className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-[11px] text-muted-foreground"
        >
          <LoaderCircle
            className="size-3 shrink-0 animate-spin motion-reduce:animate-none"
            aria-hidden="true"
          />
          {showRemovalText && <span>{copy.removingWorker}</span>}
        </span>
      )}
      <span
        className={cn(
          "worker-drawer-row-indicator flex h-6 shrink-0 items-center justify-center",
          !showRemoval ? "w-6" : showStop ? "w-14" : "w-7",
        )}
        data-worker-status={
          showIndicator ? (statusKind === "idle" ? "unread" : statusKind) : undefined
        }
      >
        {!showRemoval &&
          showIndicator &&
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

      {!readOnly && !exiting && (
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

          <SessionRowMenu
            session={worker}
            onChanged={onChanged}
            sidebar={{
              ...sidebar,
              local: true,
              workerMenu: {
                label: copy.workerMenuLabel(title),
                open: menuOpen,
                onOpenChange: setMenuOpen,
                items: (
                  <>
                    <DropdownMenuItem
                      disabled={roleEditDisabled}
                      className="data-disabled:opacity-100 data-disabled:text-muted-foreground"
                      onClick={onEditRole}
                    >
                      {copy.setRoleMenu}
                    </DropdownMenuItem>
                    {showStop && (
                      <DropdownMenuItem
                        disabled={stopDisabled}
                        className="data-disabled:opacity-100 data-disabled:text-muted-foreground"
                        onClick={onStop}
                      >
                        {management.stopWorker}
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuSeparator />
                    {onRetryRemove && (
                      <DropdownMenuItem onClick={onRetryRemove}>
                        {tr("common.retry")}
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuItem
                      variant="destructive"
                      disabled={busy || removeDisabled}
                      className="data-disabled:opacity-100 data-disabled:text-muted-foreground"
                      onClick={onRemove}
                    >
                      {management.removeWorker}
                    </DropdownMenuItem>
                  </>
                ),
              },
            }}
          />
        </div>
      )}
    </div>
  );
  const showRetry = admission.retryAt !== undefined;
  const canRecheck = admission.recheck && recovery;
  if (!showRetry && !canRecheck) return row;
  return (
    <>
      {row}
      <div className="px-3">
        {showRetry && (
          <ProjectAgentAdmissionRetry
            locale={locale}
            retryAt={admission.retryAt}
            clock={detail?.retryClock}
          />
        )}
        {canRecheck && (
          <div className="pb-1.5">
            <ProjectAgentWorkerRecovery
              locale={locale}
              evidence={recovery.evidence}
              action={recovery.action}
            />
          </div>
        )}
      </div>
    </>
  );
}
