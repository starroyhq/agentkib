import type {
  ProjectAgentLeadEligibility,
  ProjectAgentState as ProjectAgent,
} from "@agentkib/web-client";
import { ChevronRight, LoaderCircle } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { ProjectAgentCopy } from "../../project-agent-copy";
import { useSessionPlatform } from "../../session-platform";
import { useUserTodos } from "../../user-todo/use-user-todos";
import { userTodoCopy } from "../../user-todo/user-todo-copy";
import {
  OperationCopy,
  OperationDisclosure,
  OperationGroup,
  OperationRow,
} from "./operation-layout";
import { requestOpenPendingCenter } from "./pending-center";
import { ProjectAgentNoticeRow, type ProjectAgentNoticeClock } from "./project-agent-notice";
import type { ProjectAgentPanelCommand } from "./project-agent-panel";
import { ProjectAgentReviewLoops, projectReviewLoops } from "./project-agent-review-loops";

const DEFAULT_STALL_MINUTES = 10;
const MIN_STALL_MINUTES = 3;
const MAX_STALL_MINUTES = 120;
const MIN_AUTO_TURNS = 1;
const MAX_AUTO_TURNS = 100;

function clampInt(value: string | number, min: number, max: number, defaultValue: number): number {
  const num = Math.trunc(Number(value));
  if (!Number.isFinite(num) || num <= 0) return defaultValue;
  return Math.min(max, Math.max(min, num));
}

function NarrowedGuardrailInputs({
  text,
  scope,
  disabled,
  onCommit,
}: {
  text: ProjectAgentCopy;
  scope: ProjectAgent["scope"];
  disabled: boolean;
  onCommit: (next: { maxAutoTurns: number; stallMinutes: number }) => Promise<boolean>;
}) {
  const { Input } = useSessionPlatform().components;
  const savedTurns = scope.maxAutoTurns;
  const savedStall = scope.stallMinutes ?? DEFAULT_STALL_MINUTES;
  const [turnsDraft, setTurnsDraft] = useState(String(savedTurns));
  const [stallDraft, setStallDraft] = useState(String(savedStall));
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const commitTurns = () => {
    const nextTurns = clampInt(turnsDraft, MIN_AUTO_TURNS, MAX_AUTO_TURNS, savedTurns);
    setTurnsDraft(String(nextTurns));
    if (nextTurns !== savedTurns) {
      void onCommit({ maxAutoTurns: nextTurns, stallMinutes: savedStall }).then((accepted) => {
        if (!accepted && mountedRef.current) setTurnsDraft(String(savedTurns));
      });
    }
  };

  const commitStall = () => {
    const nextStall = clampInt(stallDraft, MIN_STALL_MINUTES, MAX_STALL_MINUTES, savedStall);
    setStallDraft(String(nextStall));
    if (nextStall !== savedStall) {
      void onCommit({ maxAutoTurns: savedTurns, stallMinutes: nextStall }).then((accepted) => {
        if (!accepted && mountedRef.current) setStallDraft(String(savedStall));
      });
    }
  };

  return (
    <OperationGroup title={text.guardrailsTitle}>
      <OperationRow className="min-h-12 justify-between gap-3 py-2.5">
        <label htmlFor="pa-narrow-max-turns" className="min-w-0 flex-1 text-sm">
          {text.maxAutoTurns}
        </label>
        <Input
          id="pa-narrow-max-turns"
          type="number"
          min={MIN_AUTO_TURNS}
          max={MAX_AUTO_TURNS}
          step={1}
          value={turnsDraft}
          disabled={disabled}
          className="project-agent-guardrail-input h-8 w-[72px] shrink-0 px-2 text-center tabular-nums disabled:opacity-100"
          onChange={(event) => setTurnsDraft(event.target.value)}
          onBlur={commitTurns}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.currentTarget.blur();
            }
          }}
        />
      </OperationRow>
      <OperationRow className="min-h-12 justify-between gap-3 py-2.5">
        <label htmlFor="pa-narrow-stall-minutes" className="min-w-0 flex-1 text-sm">
          {text.stallMinutes}
        </label>
        <Input
          id="pa-narrow-stall-minutes"
          type="number"
          min={MIN_STALL_MINUTES}
          max={MAX_STALL_MINUTES}
          step={1}
          value={stallDraft}
          disabled={disabled}
          className="project-agent-guardrail-input h-8 w-[72px] shrink-0 px-2 text-center tabular-nums disabled:opacity-100"
          onChange={(event) => setStallDraft(event.target.value)}
          onBlur={commitStall}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.currentTarget.blur();
            }
          }}
        />
      </OperationRow>
    </OperationGroup>
  );
}

/**
 * Desktop-only narrowed P28 governance panel paired with the P29 sidebar Worker drawer.
 * Omits the duplicate Worker list and exposes delegation permissions and guardrails directly.
 */
export function ProjectAgentNarrowedPanel({
  locale,
  text,
  agent,
  noticeClock,
  pauseDetails,
  resumeNotice,
  resumeScope,
  leadStatusBadges,
  choose,
  formatCatalogTime,
  busy,
  resumeBusy,
  resumeLabel = text.resume,
  resumeKey,
  showResumeSpinner,
  providerDisabled,
  mayToggle,
  mayTakeOver,
  mayApprove,
  mayRelease,
  todoSourceId,
  failureNotice,
  onRun,
  onOpenWorkerDrawer,
  onOpenTodos,
}: {
  locale: string;
  text: ProjectAgentCopy;
  agent: ProjectAgent;
  noticeClock?: ProjectAgentNoticeClock;
  pauseDetails: string;
  resumeNotice?: string;
  resumeScope?: ReactNode;
  leadStatusBadges?: ReactNode;
  leadEligibility?: ProjectAgentLeadEligibility;
  choose(sessionId: string): Promise<void> | void;
  formatCatalogTime(value: string): string;
  busy: boolean;
  resumeBusy: boolean;
  resumeLabel?: string;
  resumeKey?: string;
  showResumeSpinner: boolean;
  providerDisabled: boolean;
  mayToggle: boolean;
  mayTakeOver: boolean;
  mayApprove: boolean;
  mayRelease: boolean;
  todoSourceId?: string;
  failureNotice: ReactNode;
  onRun(params: Omit<ProjectAgentPanelCommand, "sessionId">): Promise<boolean>;
  onOpenWorkerDrawer?: () => void;
  onOpenTodos?: () => void;
}) {
  const platform = useSessionPlatform();
  const { Button, NativeCheckbox } = platform.components;
  const SwitchComponent =
    platform.kind === "desktop" ? platform.desktop?.components.Switch : undefined;
  const todoSummary = useUserTodos()?.summary;
  const activeTodoCount =
    todoSummary && todoSourceId === agent.sessionId
      ? todoSummary.entries.filter(
          (entry) =>
            entry.source.state === "active" &&
            entry.source.sessionId === agent.sessionId &&
            (entry.state === "open" || entry.state === "chosen"),
        ).length
      : 0;

  const [releasing, setReleasing] = useState(false);

  const runningCount = agent.workers.filter(
    (worker) => worker.status === "running" || worker.status === "starting",
  ).length;
  const recovering = agent.paused && agent.recovering === true;
  const showPaused = agent.paused && (!recovering || agent.reason === "usage-limit");
  const pauseReasonText =
    !agent.reason || agent.reason === "user-paused" ? text.pausedBadge : pauseDetails;

  const approveFiles = agent.scope.approvals?.includes("file-change") ?? false;
  const approveCommands = agent.scope.approvals?.includes("command") ?? false;
  const answers = agent.scope.answers ?? false;

  const updateScope = (patch: {
    approveFiles?: boolean;
    approveCommands?: boolean;
    answers?: boolean;
    maxAutoTurns?: number;
    stallMinutes?: number;
  }): Promise<boolean> => {
    if (busy || providerDisabled || !mayTakeOver) return Promise.resolve(false);
    const nextApproveFiles = patch.approveFiles ?? approveFiles;
    const nextApproveCommands = patch.approveCommands ?? approveCommands;
    const nextAnswers = patch.answers ?? answers;
    return onRun({
      operation: "update",
      scope: {
        maxAutoTurns: patch.maxAutoTurns ?? agent.scope.maxAutoTurns,
        stallMinutes: patch.stallMinutes ?? agent.scope.stallMinutes ?? DEFAULT_STALL_MINUTES,
        approvals: [
          ...(nextApproveFiles ? ["file-change"] : []),
          ...(nextApproveCommands ? ["command"] : []),
        ],
        answers: nextAnswers,
      },
    });
  };

  const workerNames = new Map(agent.workers.map((worker) => [worker.sessionId, worker.name]));
  const roleChanges = agent.roleChanges ? [...agent.roleChanges].reverse() : [];
  const { loops } = projectReviewLoops(agent);
  const scopeKey = `${agent.scope.maxAutoTurns}:${agent.scope.stallMinutes ?? DEFAULT_STALL_MINUTES}`;

  return (
    <div data-project-agent-narrowed="true" className="grid gap-4">
      <OperationGroup title={text.title}>
        <OperationRow
          data-project-agent-paused={showPaused ? "true" : undefined}
          className={showPaused ? "project-agent-paused-row min-h-14 py-3" : "min-h-14 py-3"}
        >
          <OperationCopy title={text.summaryRunning(agent.workers.length, runningCount)}>
            {leadStatusBadges}
            {agent.pendingReports > 0 && <p>{text.pendingReportsLine(agent.pendingReports)}</p>}
            {showPaused && <p className="project-agent-paused-reason">{pauseReasonText}</p>}
            {resumeNotice && <p>{resumeNotice}</p>}
            {resumeScope}
          </OperationCopy>
          {mayToggle && (
            <Button
              key={resumeKey}
              type="button"
              variant={showPaused ? "default" : "outline"}
              size="sm"
              className={
                showPaused
                  ? "project-agent-resume-btn shrink-0 disabled:opacity-100"
                  : "shrink-0 disabled:opacity-100"
              }
              disabled={busy || recovering || providerDisabled}
              aria-busy={resumeBusy}
              onClick={() => void onRun({ operation: agent.paused ? "resume" : "pause" })}
            >
              <span className="inline-grid place-items-center">
                <span className={`col-start-1 row-start-1${showResumeSpinner ? " opacity-0" : ""}`}>
                  {agent.paused ? resumeLabel : text.pause}
                </span>
                {showResumeSpinner && (
                  <span
                    className="col-start-1 row-start-1 grid place-items-center"
                    aria-hidden="true"
                  >
                    <LoaderCircle className="size-3.5 animate-spin motion-reduce:animate-none" />
                  </span>
                )}
              </span>
            </Button>
          )}
        </OperationRow>

        <OperationRow className="min-h-11 justify-between gap-2 py-2">
          <span className="text-sm font-medium">{text.membersCount(agent.workers.length)}</span>
          {onOpenWorkerDrawer && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="project-agent-drawer-link h-7 shrink-0 gap-1 px-2 text-xs font-medium"
              onClick={onOpenWorkerDrawer}
            >
              <span>{text.viewInSidebar}</span>
              <ChevronRight className="size-3.5" aria-hidden="true" />
            </Button>
          )}
        </OperationRow>

        {activeTodoCount > 0 && (
          <OperationRow className="min-h-11 justify-between gap-2 py-2">
            <Button
              type="button"
              variant="bare"
              size="content"
              className="flex w-full items-center justify-between gap-2 text-left text-sm"
              onClick={() => {
                onOpenTodos?.();
                requestOpenPendingCenter();
              }}
            >
              <span className="inline-flex items-center gap-2">
                <span className="font-medium">{userTodoCopy(locale).groupTitle}</span>
                <span
                  data-testid="project-agent-todo-count"
                  className="project-agent-todo-pill inline-flex items-center rounded-full px-1.5 py-0.5 text-[11px] font-semibold tabular-nums leading-3"
                >
                  {activeTodoCount}
                </span>
              </span>
              <ChevronRight className="size-4 text-muted-foreground" aria-hidden="true" />
            </Button>
          </OperationRow>
        )}

        {agent.notice && (
          <ProjectAgentNoticeRow notice={agent.notice} copy={text} clock={noticeClock} />
        )}
      </OperationGroup>

      <OperationGroup title={text.decides}>
        {(
          [
            ["approveFiles", text.approveFiles, approveFiles, !mayApprove],
            ["approveCommands", text.approveCommands, approveCommands, !mayApprove],
            ["answers", text.answers, answers, false],
          ] as const
        ).map(([key, label, checked, lacksApprove]) => {
          const disabled = busy || providerDisabled || !mayTakeOver || lacksApprove;
          const switchId = `pa-narrow-${key}`;
          return (
            <OperationRow key={key} className="min-h-12 justify-between gap-3 py-2.5">
              <label
                htmlFor={switchId}
                className={
                  disabled
                    ? "project-agent-narrowed-disabled min-w-0 flex-1 text-sm"
                    : "min-w-0 flex-1 cursor-pointer text-sm"
                }
              >
                {label}
              </label>
              {SwitchComponent ? (
                <SwitchComponent
                  id={switchId}
                  aria-label={label}
                  checked={checked}
                  disabled={disabled}
                  className="project-agent-narrowed-switch data-disabled:opacity-100 disabled:opacity-100"
                  onCheckedChange={(nextChecked) => {
                    void updateScope({ [key]: Boolean(nextChecked) });
                  }}
                />
              ) : (
                <NativeCheckbox
                  id={switchId}
                  role="switch"
                  aria-label={label}
                  aria-checked={checked}
                  checked={checked}
                  disabled={disabled}
                  className="project-agent-narrowed-switch data-disabled:opacity-100 disabled:opacity-100"
                  onChange={(event) => {
                    void updateScope({ [key]: event.target.checked });
                  }}
                />
              )}
            </OperationRow>
          );
        })}
      </OperationGroup>

      <NarrowedGuardrailInputs
        key={scopeKey}
        text={text}
        scope={agent.scope}
        disabled={busy || providerDisabled || !mayTakeOver}
        onCommit={({ maxAutoTurns, stallMinutes }) => updateScope({ maxAutoTurns, stallMinutes })}
      />

      {(loops.length > 0 || roleChanges.length > 0) && (
        <OperationGroup title={text.teamRecordsTitle}>
          <ProjectAgentReviewLoops loops={loops} copy={text} choose={choose} />
          {roleChanges.length > 0 && (
            <OperationDisclosure
              title={
                <span className="text-sm font-medium">
                  {text.roleChangesCount(roleChanges.length)}
                </span>
              }
              defaultOpen={false}
            >
              <ul
                data-role-changes=""
                className="space-y-1.5 text-xs leading-5 text-muted-foreground"
              >
                {roleChanges.map((change, index) => {
                  const actor =
                    change.updatedBy === "project-agent"
                      ? text.roleActorProjectAgent
                      : text.roleActorUser;
                  const workerName =
                    workerNames.get(change.workerSessionId) ?? change.workerSessionId;
                  const summary =
                    change.roleLabel !== null
                      ? text.roleChangedSet(actor, workerName, change.roleLabel)
                      : text.roleChangedCleared(actor, workerName);
                  return (
                    <li
                      key={`${change.workerSessionId}:${change.updatedAt}:${index}`}
                      className="flex items-baseline justify-between gap-2"
                    >
                      <span className="min-w-0 break-words text-foreground">{summary}</span>
                      <span className="shrink-0 tabular-nums text-[11px] text-muted-foreground">
                        {formatCatalogTime(change.updatedAt)}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </OperationDisclosure>
          )}
        </OperationGroup>
      )}

      {failureNotice && <div className="px-0.5">{failureNotice}</div>}

      {mayRelease && (
        <section aria-label={text.release}>
          <div className="overflow-hidden rounded-xl border border-border bg-card">
            {releasing ? (
              <OperationRow className="flex-wrap gap-2">
                <p className="min-w-0 flex-1 basis-full text-xs leading-5">{text.releaseConfirm}</p>
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  disabled={busy}
                  className="disabled:opacity-100"
                  onClick={() =>
                    void onRun({ operation: "release" }).then((done) => done && setReleasing(false))
                  }
                >
                  {text.release}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setReleasing(false)}
                >
                  {text.cancel}
                </Button>
              </OperationRow>
            ) : (
              <Button
                type="button"
                variant="bare"
                size="content"
                disabled={busy}
                className="project-agent-release-row-btn flex min-h-12 w-full items-center justify-center px-3.5 py-2.5 text-center text-sm font-medium text-destructive-text transition-colors hover:bg-muted disabled:opacity-100"
                onClick={() => setReleasing(true)}
              >
                {text.release}
              </Button>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
