import {
  REMOTE_WORKER_ROLE_CONTRACT,
  type Access,
  type ConversationSessionSummary,
  type ProjectAgentLeadEligibility,
  type ProjectAgentState as ProjectAgent,
  type WebClient,
  type WorkerRoleInput,
} from "@agentkib/web-client";
import {
  ChevronRight,
  ListTodo,
  LoaderCircle,
  Network,
  Pause,
  Play,
  SlidersHorizontal,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  isWorkspaceResumeRefusal,
  type WorkspaceResumeTickets,
} from "../../agents/codex/workspace-resume";
import { catalogCopy } from "../../catalog-copy";
import { useDelayedBusy } from "../../delayed-busy";
import {
  projectAgentCopy,
  projectAgentPauseDetail,
  projectAgentLocale,
  type ProjectAgentCopy,
} from "../../project-agent-copy";
import {
  extractProjectAgentFailure,
  projectAgentReasonPhrase,
  projectAgentReasonRetry,
  projectAgentRecoveryKind,
  type ProjectAgentFailure,
  type ProjectAgentRecoveryKind,
} from "../../project-agent-reasons";
import { projectWorkerAdmission } from "../../project-agent-worker-admission";
import {
  ProjectAgentWorkerRecovery,
  useProjectAgentRecoveryOrder,
} from "../../project-agent-worker-recovery";
import { useSessionPlatform } from "../../session-platform";
import { sessionProviderControlsDisabled } from "../../session-provider";
import {
  beginDelegationStatusRead,
  readDelegationPause,
  supportsDelegationResume,
  useDelegationResume,
  type DelegationPauseEvidence,
} from "./delegation-resume";
import {
  completeDelegationDisplay,
  DelegationResumeScopeDetails,
  readDelegationDisplay,
  type DelegationDisplay,
} from "./delegation-resume-display";
import { useUserTodos } from "../../user-todo/use-user-todos";
import { userTodoCopy } from "../../user-todo/user-todo-copy";
import { UserTodoList } from "../../user-todo/user-todo-section";
import { resolveWorkerRoleChangeName, useWorkerDisplayNames } from "../../worker-display-name";
import { ProjectAgentNarrowedPanel } from "./project-agent-narrowed-panel";
import {
  OperationCopy,
  OperationDisclosure,
  OperationGroup,
  OperationRow,
  TOUCH_TARGET,
} from "./operation-layout";
import {
  ProjectAgentNoticeRow,
  projectAgentOverviewClock,
  type ProjectAgentNoticeClock,
} from "./project-agent-notice";
import { ProjectAgentReviewLoops, projectReviewLoops } from "./project-agent-review-loops";
import {
  ProjectAgentWorkerRow,
  SolidActionMenu,
  type SolidActionMenuItem,
} from "./project-agent-worker-row";
import { WorkerRoleEditor } from "./worker-role-editor";

type ProjectAgentCommand = Parameters<WebClient["manageProjectAgent"]>[0];
export type ProjectAgentPanelCommand = Exclude<ProjectAgentCommand, { expectedPauseId: string }>;

export type ProjectAgentPanelClient = {
  projectAgent(sessionId: string): Promise<unknown>;
  manageProjectAgent(command: ProjectAgentCommand): Promise<unknown>;
  recheckWorker?(sessionId: string, worker: string): Promise<unknown>;
  designateWithWorkspaceResume?(
    command: ProjectAgentPanelCommand,
    tickets: WorkspaceResumeTickets,
  ): Promise<unknown>;
};

function projectAgentOf(value: unknown): ProjectAgent | null | undefined {
  if (!value || typeof value !== "object" || !("lead" in value)) return undefined;
  const lead = value.lead as Partial<ProjectAgent> | null;
  if (lead === null) return null;
  if (!lead || typeof lead.paused !== "boolean" || !Array.isArray(lead.workers) || !lead.scope)
    return undefined;
  return lead as ProjectAgent;
}

function leadEligibilityOf(value: unknown): ProjectAgentLeadEligibility | undefined {
  if (!value || typeof value !== "object" || !("eligibility" in value)) return undefined;
  const candidate = (value as { eligibility?: unknown }).eligibility;
  if (!candidate || typeof candidate !== "object") return undefined;
  const record = candidate as Partial<ProjectAgentLeadEligibility>;
  if (!record.availability || typeof record.availability.available !== "boolean") return undefined;
  return record as ProjectAgentLeadEligibility;
}

const DEFAULT_STALL_MINUTES = 10;
const MIN_STALL_MINUTES = 3;
const MAX_STALL_MINUTES = 120;

function clampStallMinutes(value: string | number): number {
  const minutes = Math.trunc(Number(value)) || MIN_STALL_MINUTES;
  return Math.min(MAX_STALL_MINUTES, Math.max(MIN_STALL_MINUTES, minutes));
}

function StallThreshold({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string | number;
  onChange?: (value: string) => void;
}) {
  const { Input } = useSessionPlatform().components;
  return (
    <OperationRow>
      <label className="grid gap-1.5">
        <span className="text-xs text-muted-foreground">{label}</span>
        <Input
          type="number"
          min={MIN_STALL_MINUTES}
          max={MAX_STALL_MINUTES}
          step={1}
          value={value}
          disabled={!onChange}
          // A first digit below the minimum may start a valid value such as 10.
          onChange={(event) => onChange?.(event.target.value)}
          onBlur={() => onChange?.(String(clampStallMinutes(value)))}
        />
      </label>
    </OperationRow>
  );
}

function LeadStatusBadges({
  locale,
  copy,
  eligibility,
}: {
  locale: string;
  copy: ProjectAgentCopy;
  eligibility?: ProjectAgentLeadEligibility;
}) {
  // Ready or unconfirmed tools need nothing from the person (U68, U137): only a gap shows.
  const toolsNotReady = eligibility?.toolsReady === false;
  if (!eligibility || (eligibility.availability.available && !toolsNotReady)) return null;
  return (
    <div className="mt-1 flex flex-wrap items-center gap-1.5">
      {!eligibility.availability.available && (
        <span
          data-lead-availability-reason={eligibility.availability.reason}
          className="inline-flex items-center rounded-full border border-amber-500/35 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium leading-4 text-amber-800 dark:text-amber-300"
        >
          {projectAgentReasonPhrase(locale, eligibility.availability.reason)}
        </span>
      )}
      {toolsNotReady && (
        <span
          data-lead-tools-ready="not-ready"
          className="inline-flex items-center rounded-full border border-amber-500/35 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium leading-4 text-amber-800 dark:text-amber-300"
        >
          {copy.toolsNotReady}
        </span>
      )}
    </div>
  );
}

function RecoveryActionButton({
  recovery,
  copy,
  busy,
  touchTarget,
  onRefresh,
  onResume,
  onConnectTerminal,
  onOpenIntegrations,
  onOpenWorkspaces,
}: {
  recovery: ProjectAgentRecoveryKind;
  copy: ProjectAgentCopy;
  busy: boolean;
  touchTarget?: string;
  onRefresh: () => void;
  onResume?: () => void;
  onConnectTerminal?: () => void;
  onOpenIntegrations?: () => void;
  onOpenWorkspaces?: () => void;
}) {
  const { Button } = useSessionPlatform().components;
  if (recovery === "refresh") {
    return (
      <Button
        type="button"
        variant="outline"
        size="sm"
        className={touchTarget}
        disabled={busy}
        onClick={onRefresh}
      >
        {copy.refresh}
      </Button>
    );
  }
  if (recovery === "connect-terminal" && onConnectTerminal) {
    return (
      <Button
        type="button"
        variant="outline"
        size="sm"
        className={touchTarget}
        disabled={busy}
        onClick={onConnectTerminal}
      >
        {copy.connectTerminal}
      </Button>
    );
  }
  if (recovery === "integrations" && onOpenIntegrations) {
    return (
      <Button
        type="button"
        variant="outline"
        size="sm"
        className={touchTarget}
        disabled={busy}
        onClick={onOpenIntegrations}
      >
        {copy.openIntegrations}
      </Button>
    );
  }
  if (recovery === "workspaces" && onOpenWorkspaces) {
    return (
      <Button
        type="button"
        variant="outline"
        size="sm"
        className={touchTarget}
        disabled={busy}
        onClick={onOpenWorkspaces}
      >
        {copy.openWorkspaces}
      </Button>
    );
  }
  if (recovery === "resume-delegation" && onResume) {
    return (
      <Button
        type="button"
        variant="outline"
        size="sm"
        className={touchTarget}
        disabled={busy}
        onClick={onResume}
      >
        {copy.resume}
      </Button>
    );
  }
  return null;
}

/** Shows a Project Agent and its workers, with the controls offered on this platform. */
export function ProjectAgentPanel({
  locale,
  selected,
  choose,
  formatCatalogTime,
  client,
  device,
  resumeGuardVersion,
  providerDisabled = false,
  allowWorkerRecheck = false,
  workerRecheckAccess,
  releaseOnly = false,
  sessions,
  workspaces,
  workerAgent,
  todoSource,
  compactDrawerMode = false,
  onOpenWorkerDrawer,
  onOpenTodos,
  onBeforeOpenTodos,
  onConnectTerminal,
  onOpenIntegrations,
  onOpenWorkspaces,
}: {
  locale: string;
  selected: string;
  choose(sessionId: string): Promise<void> | void;
  formatCatalogTime(value: string): string;
  client: ProjectAgentPanelClient;
  device?: Access["device"];
  resumeGuardVersion?: Access["projectAgentResumeGuardVersion"];
  providerDisabled?: boolean;
  allowWorkerRecheck?: boolean;
  workerRecheckAccess?: Pick<Access, "bootId" | "status" | "disabledSessionProviders">;
  /** Keep only the release control for an existing Lead whose provider is unsupported on this host. */
  releaseOnly?: boolean;
  /** Local catalog sessions used to resolve each Worker's Agent icon without extra protocol data. */
  sessions?: readonly {
    id: string;
    agent?: string;
    orchestration?: ConversationSessionSummary["orchestration"];
  }[];
  workspaces?: readonly { id: string; name: string }[];
  workerAgent?: (sessionId: string) => string | undefined;
  /** The selected session if it belongs to the to-do provider's host. */
  todoSource?: { id: string; title?: string };
  /** Desktop P29 drawer mode: omits the duplicate worker list and surfaces governance controls directly. */
  compactDrawerMode?: boolean;
  onOpenWorkerDrawer?: () => void;
  onOpenTodos?: () => void;
  onBeforeOpenTodos?: () => void;
  onConnectTerminal?: () => void;
  onOpenIntegrations?: () => void;
  onOpenWorkspaces?: () => void;
}) {
  const {
    kind,
    desktop: desktopOperations,
    components: { Button, Input, NativeCheckbox, mergeClassNames },
  } = useSessionPlatform();
  const desktop = kind === "desktop";
  const hostSupportsResume = supportsDelegationResume(kind, resumeGuardVersion);
  const touchTarget = desktop ? undefined : TOUCH_TARGET;
  const text = projectAgentCopy(locale);
  const genericWorkerLabel = catalogCopy[projectAgentLocale(locale)].worker;
  const workerDisplayNames = useWorkerDisplayNames();
  const todosSummary = useUserTodos()?.summary;
  const [overview, setOverview] = useState<{
    agent: ProjectAgent | null;
    clock?: ProjectAgentNoticeClock;
    resumeEvidence?: DelegationPauseEvidence;
    resumeDisplay?: DelegationDisplay;
    scope: object;
  }>();
  const agent = overview?.agent;
  const noticeClock = overview?.clock;
  const [recoveryReadRevision, setRecoveryReadRevision] = useState(0);
  const [recoveryStatus, setRecoveryStatus] = useState<{
    scope: object;
    revision: number;
    agent: ProjectAgent;
  }>();
  const statusRequests = useRef({ delivered: 0, recoveryAfter: 0, refreshOnClose: false });
  const { issue, withdraw, withdrawn } = useProjectAgentRecoveryOrder();
  const currentStatusScope = useRef<object | undefined>(undefined);

  const [leadEligibility, setLeadEligibility] = useState<ProjectAgentLeadEligibility>();
  // Whether the host lets this session lead; older hosts do not say, and it is offered.
  const [capable, setCapable] = useState(true);
  // Setting one up, or changing what it may do: the same form.
  const [form, setForm] = useState<null | {
    mode: "designate" | "update";
    approveFiles: boolean;
    approveCommands: boolean;
    answers: boolean;
    maxAutoTurns: number;
    stallMinutes: string;
  }>(null);
  const [editingRoleWorkerId, setEditingRoleWorkerId] = useState<string | null>(null);
  const [expandedWorkers, setExpandedWorkers] = useState<ReadonlySet<string>>(() => new Set());
  const [inlineTodosOpen, setInlineTodosOpen] = useState(false);
  const [busyOperation, setBusyOperation] = useState<ProjectAgentCommand["operation"]>();
  const busy = busyOperation !== undefined;
  const [releasing, setReleasing] = useState(false);
  // The worker, by session, whose letting go waits for a confirmation.
  const [removing, setRemoving] = useState<string | null>(null);
  const [failure, setFailure] = useState<ProjectAgentFailure | null>(null);
  const resumeBusy = !!agent?.paused && (agent.recovering === true || busyOperation === "resume");
  const showResumeSpinner = useDelayedBusy(resumeBusy);

  const agentBySessionId = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of sessions ?? []) {
      if (item.id && item.agent) map.set(item.id, item.agent);
    }
    return map;
  }, [sessions]);

  const withdrawResumeDisplay = useCallback((scope: object) => {
    setOverview((previous) =>
      previous?.scope === scope && previous.resumeEvidence
        ? { ...previous, resumeEvidence: undefined, resumeDisplay: undefined }
        : previous,
    );
  }, []);

  const applyStatus = useCallback(
    (value: unknown, scope: object, resumeReadId?: number) => {
      const nextLead = projectAgentOf(value);
      if (nextLead === undefined || (nextLead && nextLead.sessionId !== selected)) {
        withdrawResumeDisplay(scope);
        return;
      }
      const resumeEvidence =
        nextLead && resumeReadId !== undefined
          ? readDelegationPause(value, selected, resumeReadId)
          : undefined;
      setOverview({
        agent: nextLead,
        clock: projectAgentOverviewClock(value),
        scope,
        resumeEvidence,
        resumeDisplay: resumeEvidence ? readDelegationDisplay(value, selected) : undefined,
      });
      const eligibility = leadEligibilityOf(value);
      setLeadEligibility(eligibility);
      if (eligibility) {
        setCapable(eligibility.availability.available);
      } else {
        setCapable(
          !value || typeof value !== "object" || (value as { capable?: unknown }).capable !== false,
        );
      }
    },
    [selected, withdrawResumeDisplay],
  );

  const confirmWorkspaceResume = desktopOperations?.confirmWorkspaceResume;
  const full = device?.accessMode === "full";
  const mayLead = full && !!device?.send && !!device.manage && !!device.advancedControl;
  const mayRelease = desktop || (full && !!device?.manage);
  const leadUnavailableReason =
    leadEligibility && !leadEligibility.availability.available
      ? leadEligibility.availability.reason
      : undefined;
  const designateWithResume =
    !!confirmWorkspaceResume &&
    !!client.designateWithWorkspaceResume &&
    isWorkspaceResumeRefusal(leadUnavailableReason);
  const canConfirmDesignation = useRef(false);
  useLayoutEffect(() => {
    canConfirmDesignation.current =
      !!selected && !providerDisabled && mayLead && designateWithResume;
    return () => {
      canConfirmDesignation.current = false;
    };
  }, [selected, providerDisabled, mayLead, designateWithResume]);

  const recoveryAuthority = JSON.stringify([
    selected,
    allowWorkerRecheck,
    device?.id,
    device?.accessMode,
    device?.send,
    device?.manage,
    device?.advancedControl,
    device?.approve,
    workerRecheckAccess?.bootId,
    workerRecheckAccess?.status,
    !desktop ? workspaces?.map(({ id }) => id).sort() : undefined,
  ]);
  const recoveryScopeKey = JSON.stringify([
    recoveryAuthority,
    providerDisabled,
    workerRecheckAccess?.disabledSessionProviders,
    hostSupportsResume,
  ]);
  const recoveryScope = useMemo(
    () => ({ key: recoveryScopeKey, authority: recoveryAuthority }),
    [recoveryAuthority, recoveryScopeKey],
  );
  useLayoutEffect(() => {
    currentStatusScope.current = recoveryScope;
    return () => {
      currentStatusScope.current = undefined;
    };
  }, [recoveryScope]);

  const refreshStatus = useCallback(
    (isCurrent: () => boolean = () => true) => {
      if (!selected) return;
      const requests = statusRequests.current;
      const revision = issue();
      const resumeReadId = beginDelegationStatusRead();
      const deliver = () => {
        if (
          !isCurrent() ||
          currentStatusScope.current !== recoveryScope ||
          revision <= requests.delivered
        )
          return false;
        requests.delivered = revision;
        return true;
      };
      void client.projectAgent(selected).then(
        (value) => {
          if (!deliver()) return;
          const next = projectAgentOf(value);
          setRecoveryStatus(
            revision > requests.recoveryAfter && next?.sessionId === selected
              ? { scope: recoveryScope, revision, agent: next }
              : undefined,
          );
          applyStatus(value, recoveryScope, resumeReadId);
        },
        () => {
          if (!deliver()) return;
          setRecoveryStatus(undefined);
          withdrawResumeDisplay(recoveryScope);
        },
      );
    },
    [selected, client, applyStatus, recoveryScope, issue, withdrawResumeDisplay],
  );

  function enterRecoveryEditor() {
    if (!allowWorkerRecheck || !agent?.workers.some((worker) => worker.recoveryRecheck === true))
      return;
    const requests = statusRequests.current;
    requests.refreshOnClose = true;
    requests.recoveryAfter = Infinity;
    setRecoveryStatus(undefined);
  }

  const leaveRecoveryEditor = useCallback(() => {
    const requests = statusRequests.current;
    if (!requests.refreshOnClose) return;
    requests.refreshOnClose = false;
    requests.recoveryAfter = issue();
    refreshStatus();
  }, [issue, refreshStatus]);

  /** Resolves to whether the host did it; a refusal stays on screen with its reason. */
  async function run(params: Omit<ProjectAgentPanelCommand, "sessionId">): Promise<boolean> {
    if (!selected || (params.operation === "resume" && !canResume)) return false;
    const revision = issue();
    setBusyOperation(params.operation);
    setFailure(null);
    const command = { ...params, sessionId: selected };
    const removalTarget =
      allowWorkerRecheck && params.operation === "remove-worker"
        ? agent?.workers.find((worker) => worker.sessionId === params.worker)
        : undefined;
    const acceptCommandStatus = (value: unknown) => {
      if (currentStatusScope.current !== recoveryScope) return;
      const requests = statusRequests.current;
      const superseded = revision <= requests.delivered;
      if (
        allowWorkerRecheck &&
        (params.operation === "remove-worker" || params.operation === "release")
      ) {
        // A read started during the command could still describe the old membership.
        requests.delivered = issue();
        if (removalTarget) withdraw(recoveryScope, removalTarget, true);
        setRecoveryStatus(undefined);
        if (superseded) setRecoveryReadRevision((current) => current + 1);
      } else if (!superseded) {
        requests.delivered = revision;
        setRecoveryStatus(undefined);
      }
      if (!superseded) {
        applyStatus(value, recoveryScope);
        const next = projectAgentOf(value);
        if (next?.paused) refreshStatus();
      }
    };
    try {
      if (params.operation === "resume") {
        const result = await delegationResume.resume();
        if (result.outcome === "superseded") return false;
        if (currentStatusScope.current !== recoveryScope) return false;
        if (result.outcome === "changed") {
          const returned = projectAgentOf(result.status);
          if (returned === null || returned?.sessionId === selected)
            acceptCommandStatus(result.status);
          else refreshStatus();
          setFailure({
            code: "stale_state",
            phrase: text.resumeStateChanged,
            retry: "after-refresh",
            recovery: "refresh",
            outcomeUnknown: false,
          });
          return false;
        }
        refreshStatus();
      } else if (
        params.operation === "designate" &&
        designateWithResume &&
        confirmWorkspaceResume &&
        client.designateWithWorkspaceResume
      ) {
        const tickets = await confirmWorkspaceResume(
          { ...command, operation: "lead-designate" },
          [{ id: selected }],
          locale,
          () => canConfirmDesignation.current,
        );
        if (!tickets || !canConfirmDesignation.current) return false;
        acceptCommandStatus(await client.designateWithWorkspaceResume(command, tickets));
      } else {
        acceptCommandStatus(await client.manageProjectAgent(command));
      }
      return true;
    } catch (error) {
      const parsed = extractProjectAgentFailure(error, locale);
      setFailure(
        params.operation === "resume" && parsed.code === "stale_state"
          ? { ...parsed, phrase: text.resumeStateChanged }
          : parsed,
      );
      if (
        removalTarget &&
        parsed.code === "worker-not-assigned" &&
        currentStatusScope.current === recoveryScope
      ) {
        withdraw(recoveryScope, removalTarget, false);
        refreshStatus();
      } else if (
        parsed.outcomeUnknown ||
        (params.operation === "resume" && parsed.code === "stale_state")
      )
        refreshStatus();
      return false;
    } finally {
      setBusyOperation(undefined);
    }
  }

  useEffect(() => {
    if (!selected || (releaseOnly && !mayRelease)) return;
    let live = true;
    const read = () => refreshStatus(() => live);
    read();
    // Workers change on their own; the panel is open only for a while.
    const timer = setInterval(read, 5_000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [selected, releaseOnly, mayRelease, refreshStatus, recoveryReadRevision]);

  // Desktop only mounts this panel for a user with local manage access.
  const leadAvailable = leadEligibility ? leadEligibility.availability.available : capable;
  const designateBlocked = !mayLead || (!leadAvailable && !designateWithResume);
  const mayApprove = desktop || !!device?.approve;
  // Changing settings or resuming delegation takes the same permissions as setting it up.
  const mayTakeOver = desktop || (mayLead && (!agent?.scope.approvals?.length || mayApprove));
  const resumeEvidence = overview?.scope === recoveryScope ? overview.resumeEvidence : undefined;
  const resumeDisplay = overview?.scope === recoveryScope ? overview.resumeDisplay : undefined;
  const displayReady = completeDelegationDisplay(
    resumeDisplay,
    agent?.workers.map(({ sessionId }) => sessionId) ?? [],
    !desktop && workspaces ? new Set(workspaces.map(({ id }) => id)) : undefined,
  );
  const delegationResume = useDelegationResume({
    client,
    sessionId: selected,
    scope: recoveryScope,
    evidence: resumeEvidence,
    allowed:
      agent?.sessionId === selected &&
      !!resumeEvidence &&
      mayTakeOver &&
      !releaseOnly &&
      !providerDisabled,
    hostSupportsResume,
    displayReady,
  });
  const canResume = delegationResume.canSubmit;
  const resumeLabel =
    delegationResume.intent === "reauthorize-if-paused" ? text.reauthorizeDelegation : text.resume;
  const supportsRoleEditing =
    !!agent &&
    (agent.roleChanges !== undefined || agent.workers.some((worker) => worker.role !== undefined));
  const editingRoleWorker = editingRoleWorkerId
    ? agent?.workers.find((worker) => worker.sessionId === editingRoleWorkerId)
    : undefined;

  useLayoutEffect(() => {
    if (
      statusRequests.current.refreshOnClose &&
      !form &&
      !(editingRoleWorker && supportsRoleEditing)
    )
      leaveRecoveryEditor();
  }, [form, editingRoleWorker, supportsRoleEditing, leaveRecoveryEditor]);

  if (agent === undefined || !selected) return null;
  const renderFailure = (currentFailure: ProjectAgentFailure | null) => {
    if (!currentFailure) return null;
    const resumeHandler =
      canResume && delegationResume.intent === "resume-if-paused"
        ? () => void run({ operation: "resume" })
        : undefined;
    return (
      <div role="alert" className="flex flex-wrap items-center gap-2 text-xs text-destructive-text">
        <span>{currentFailure.phrase}</span>
        <RecoveryActionButton
          recovery={currentFailure.recovery}
          copy={text}
          busy={busy}
          touchTarget={touchTarget}
          onRefresh={() => {
            setFailure(null);
            refreshStatus();
          }}
          onResume={resumeHandler}
          onConnectTerminal={desktop ? onConnectTerminal : undefined}
          onOpenIntegrations={desktop ? onOpenIntegrations : undefined}
          onOpenWorkspaces={desktop ? onOpenWorkspaces : undefined}
        />
      </div>
    );
  };

  if (desktop && agent === null && !designateWithResume)
    return failure?.code === "stale_state" ? renderFailure(failure) : null;

  const formOf = (mode: "designate" | "update", scope?: ProjectAgent["scope"]) => ({
    mode,
    approveFiles: scope?.approvals?.includes("file-change") ?? false,
    approveCommands: scope?.approvals?.includes("command") ?? false,
    answers: scope?.answers ?? false,
    maxAutoTurns: desktop && scope ? scope.maxAutoTurns : (scope?.maxAutoTurns ?? 25),
    stallMinutes: String(scope?.stallMinutes ?? DEFAULT_STALL_MINUTES),
  });

  if (releaseOnly) {
    if (!mayRelease || agent === null) return null;
    return (
      <OperationGroup title={text.title}>
        <OperationRow className="flex-wrap gap-2">
          {releasing ? (
            <>
              <p className="min-w-0 flex-1 basis-full text-xs leading-5">{text.releaseConfirm}</p>
              <Button
                variant="destructive"
                className={touchTarget}
                disabled={busy}
                onClick={() =>
                  void run({ operation: "release" }).then((done) => done && setReleasing(false))
                }
              >
                {text.release}
              </Button>
              <Button variant="outline" className={touchTarget} onClick={() => setReleasing(false)}>
                {text.cancel}
              </Button>
            </>
          ) : (
            <Button
              variant="ghost"
              className={mergeClassNames("text-muted-foreground", touchTarget)}
              onClick={() => setReleasing(true)}
            >
              {text.release}
            </Button>
          )}
          {failure && <div className="basis-full">{renderFailure(failure)}</div>}
        </OperationRow>
      </OperationGroup>
    );
  }

  if (editingRoleWorker && supportsRoleEditing) {
    const canEditRole = !providerDisabled && mayTakeOver;
    return (
      <WorkerRoleEditor
        key={editingRoleWorker.sessionId}
        locale={locale}
        copy={text}
        workerName={editingRoleWorker.name}
        currentRole={editingRoleWorker.role}
        editable={canEditRole}
        busy={busy}
        touchTarget={touchTarget}
        errorNotice={renderFailure(failure)}
        onSave={(role: WorkerRoleInput) =>
          run({
            operation: REMOTE_WORKER_ROLE_CONTRACT.operation,
            worker: editingRoleWorker.sessionId,
            role,
          })
        }
        onClear={() =>
          run({
            operation: REMOTE_WORKER_ROLE_CONTRACT.operation,
            worker: editingRoleWorker.sessionId,
            role: null,
          })
        }
        onCancel={() => {
          setFailure(null);
          setEditingRoleWorkerId(null);
        }}
      />
    );
  }

  if (form) {
    const mayEdit =
      !providerDisabled && (form.mode === "designate" ? !designateBlocked : mayTakeOver);
    return (
      <OperationGroup title={text.title}>
        <OperationRow className="block">
          <fieldset className="grid gap-1.5">
            <legend className="mb-1.5 text-xs text-muted-foreground">{text.decides}</legend>
            {(
              [
                ["approveFiles", text.approveFiles],
                ["approveCommands", text.approveCommands],
                ["answers", text.answers],
              ] as const
            ).map(([key, label]) => (
              <label key={key} className="flex items-center gap-2">
                <NativeCheckbox
                  checked={form[key]}
                  // Deciding approvals for workers takes a device that may approve them.
                  disabled={key !== "answers" && !mayApprove}
                  onChange={(event) => setForm({ ...form, [key]: event.target.checked })}
                />
                <span>{label}</span>
              </label>
            ))}
            <p className="text-xs leading-5 text-muted-foreground">{text.decidesNote}</p>
          </fieldset>
        </OperationRow>
        <OperationRow>
          <label className="grid gap-1.5">
            <span className="text-xs text-muted-foreground">{text.maxAutoTurns}</span>
            <Input
              type="number"
              min={1}
              max={100}
              value={form.maxAutoTurns}
              onChange={(event) =>
                setForm({
                  ...form,
                  maxAutoTurns: Math.min(
                    100,
                    Math.max(1, Math.trunc(Number(event.target.value)) || 1),
                  ),
                })
              }
            />
          </label>
        </OperationRow>
        <StallThreshold
          label={text.stallMinutes}
          value={form.stallMinutes}
          onChange={mayEdit ? (stallMinutes) => setForm({ ...form, stallMinutes }) : undefined}
        />
        <OperationRow className="flex-wrap justify-end gap-2">
          {failure && <div className="mr-auto min-w-0">{renderFailure(failure)}</div>}
          <Button
            variant="outline"
            className={touchTarget}
            onClick={() => {
              setFailure(null);
              setForm(null);
            }}
          >
            {text.cancel}
          </Button>
          <Button
            className={touchTarget}
            disabled={busy || !mayEdit}
            onClick={() => {
              if (busy || !mayEdit) return;
              void run({
                operation: form.mode,
                scope: {
                  maxAutoTurns: form.maxAutoTurns,
                  stallMinutes: clampStallMinutes(form.stallMinutes),
                  approvals: [
                    ...(form.approveFiles ? ["file-change"] : []),
                    ...(form.approveCommands ? ["command"] : []),
                  ],
                  answers: form.answers,
                },
              }).then((done) => done && setForm(null));
            }}
          >
            {form.mode === "designate" ? text.confirm : text.save}
          </Button>
        </OperationRow>
      </OperationGroup>
    );
  }

  if (agent === null) {
    const leadRecovery = leadUnavailableReason
      ? projectAgentRecoveryKind(
          leadUnavailableReason,
          projectAgentReasonRetry(leadUnavailableReason),
        )
      : "none";
    // Only a device that may do what a Project Agent does in its name sets one up.
    return (
      <OperationGroup title={text.title}>
        <OperationRow className="min-h-12 flex-wrap justify-between gap-2 py-2.5">
          {leadEligibility &&
            (!leadEligibility.availability.available || leadEligibility.toolsReady === false) && (
              <div className="min-w-0 flex-1 basis-52">
                <LeadStatusBadges locale={locale} copy={text} eligibility={leadEligibility} />
              </div>
            )}
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {leadRecovery !== "none" && (
              <RecoveryActionButton
                recovery={leadRecovery}
                copy={text}
                busy={busy}
                touchTarget={touchTarget}
                onRefresh={refreshStatus}
                onConnectTerminal={desktop ? onConnectTerminal : undefined}
                onOpenIntegrations={desktop ? onOpenIntegrations : undefined}
                onOpenWorkspaces={desktop ? onOpenWorkspaces : undefined}
              />
            )}
            <Button
              variant="outline"
              size="sm"
              className={touchTarget}
              disabled={providerDisabled || designateBlocked}
              onClick={() => !providerDisabled && !designateBlocked && setForm(formOf("designate"))}
            >
              {text.designate}
            </Button>
          </div>
        </OperationRow>
      </OperationGroup>
    );
  }

  const decided = [
    ...(agent.scope.approvals?.includes("file-change") ? [text.approveFiles] : []),
    ...(agent.scope.approvals?.includes("command") ? [text.approveCommands] : []),
    ...(agent.scope.answers ? [text.answers] : []),
  ];
  const recovering = agent.paused && agent.recovering === true;
  const mayToggle = agent.paused
    ? canResume || (resumeBusy && !!delegationResume.key)
    : desktop || (full && !!device?.send);
  const catalogRole = sessions?.find(({ id }) => id === agent.sessionId)?.orchestration;
  const pauseDetails = projectAgentPauseDetail(
    text,
    agent.reason,
    catalogRole?.role === "lead" && catalogRole.paused && catalogRole.reason === agent.reason
      ? catalogRole.requiresUser
      : undefined,
  );
  const resumeNotice = delegationResume.requiresHostUpdate
    ? text.resumeUpgradeHost
    : delegationResume.outcomeUnknown && !failure
      ? projectAgentReasonPhrase(locale, "control-outcome-unconfirmed")
      : undefined;
  const mayStop = desktop || (full && !!device?.send);
  if (compactDrawerMode) {
    return (
      <ProjectAgentNarrowedPanel
        locale={locale}
        text={text}
        agent={agent}
        noticeClock={noticeClock}
        pauseDetails={pauseDetails}
        resumeNotice={resumeNotice}
        resumeScope={
          displayReady &&
          resumeDisplay &&
          resumeEvidence?.guard && (
            <DelegationResumeScopeDetails
              locale={locale}
              display={resumeDisplay}
              workspaces={workspaces}
            />
          )
        }
        leadEligibility={leadEligibility}
        leadStatusBadges={
          <LeadStatusBadges locale={locale} copy={text} eligibility={leadEligibility} />
        }
        choose={choose}
        formatCatalogTime={formatCatalogTime}
        busy={busy}
        resumeBusy={resumeBusy}
        resumeLabel={resumeLabel}
        resumeKey={delegationResume.key}
        showResumeSpinner={showResumeSpinner}
        providerDisabled={providerDisabled}
        mayToggle={mayToggle}
        mayTakeOver={mayTakeOver}
        mayApprove={mayApprove}
        mayRelease={mayRelease}
        todoSourceId={todoSource?.id}
        failureNotice={renderFailure(failure)}
        onRun={run}
        onOpenWorkerDrawer={onOpenWorkerDrawer}
        onOpenTodos={onOpenTodos ?? onBeforeOpenTodos}
      />
    );
  }
  const roleChanges = agent.roleChanges ? [...agent.roleChanges].reverse() : [];
  const { loops, workerBadges } = projectReviewLoops(agent);
  const runningCount = agent.workers.filter(
    (worker) => worker.status === "running" || worker.status === "starting",
  ).length;
  const summarySubtitleParts = [
    agent.pendingReports > 0 ? text.pendingReportsLine(agent.pendingReports) : null,
    decided.length > 0 ? text.decided(decided) : null,
  ].filter(Boolean);

  const leadTodos =
    todosSummary && todoSource?.id === agent.sessionId
      ? todosSummary.entries.filter(
          ({ source }) => source.state === "active" && source.sessionId === agent.sessionId,
        )
      : [];
  const todoLabel = userTodoCopy(locale).groupTitle;

  const openLeadTodos = () => {
    if (onOpenTodos) {
      onOpenTodos();
      return;
    }
    const trigger = document.querySelector<HTMLButtonElement>(
      "[data-conversation-pending-trigger]",
    );
    if (trigger) {
      onBeforeOpenTodos?.();
      trigger.click();
      return;
    }
    setInlineTodosOpen((current) => !current);
  };

  const leadMenuItems: SolidActionMenuItem[] = [
    ...(mayTakeOver
      ? [
          {
            id: "edit",
            label: text.edit,
            icon: <SlidersHorizontal aria-hidden="true" className="size-3.5" />,
            disabled: providerDisabled,
            onSelect: () => {
              setFailure(null);
              setRemoving(null);
              enterRecoveryEditor();
              setForm(formOf("update", agent.scope));
            },
          },
        ]
      : []),
    ...(mayRelease
      ? [
          {
            id: "release",
            label: text.release,
            icon: <Trash2 aria-hidden="true" className="size-3.5" />,
            variant: "destructive" as const,
            separatorBefore: mayTakeOver,
            onSelect: () => setReleasing(true),
          },
        ]
      : []),
  ];

  const toggleWorkerDetails = (sessionId: string) => {
    setExpandedWorkers((previous) => {
      const next = new Set(previous);
      if (next.has(sessionId)) next.delete(sessionId);
      else next.add(sessionId);
      return next;
    });
  };

  return (
    <section aria-label={text.title} data-project-agent-panel="" className="grid gap-3">
      <div className="flex min-h-8 items-center justify-between gap-2 px-0.5">
        <div className="flex min-w-0 items-center gap-2">
          <Network aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
          <h3 className="truncate text-[13px] leading-5 font-semibold text-foreground">
            {text.title}
          </h3>
          <span
            data-project-agent-count=""
            className="inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-muted px-1.5 text-[11px] font-medium tabular-nums text-muted-foreground"
          >
            {agent.workers.length}
          </span>
        </div>
        {leadMenuItems.length > 0 && (
          <SolidActionMenu
            label={text.leadMoreActions}
            items={leadMenuItems}
            triggerClassName={touchTarget}
          />
        )}
      </div>

      <div
        data-operation-card=""
        data-project-agent-summary=""
        data-paused={agent.paused ? "true" : undefined}
        className={mergeClassNames(
          "overflow-hidden rounded-xl border bg-card [&>*:last-child]:border-b-0",
          agent.paused
            ? "border-amber-500/45 border-l-[3px] border-l-amber-500"
            : "border-border/75",
        )}
      >
        <OperationRow
          className={mergeClassNames(
            "min-h-14 justify-between gap-3 py-3 hover:bg-transparent",
            agent.paused ? "bg-amber-500/[0.08] dark:bg-amber-500/[0.12]" : undefined,
          )}
        >
          <OperationCopy
            title={
              <span className="text-[13px] font-semibold text-foreground">
                {agent.paused
                  ? text.pausedSummary(agent.workers.length)
                  : text.summaryWithRunning(agent.workers.length, runningCount)}
              </span>
            }
          >
            <LeadStatusBadges locale={locale} copy={text} eligibility={leadEligibility} />
            {agent.paused && (!recovering || agent.reason === "usage-limit") ? (
              <p className="text-amber-800 dark:text-amber-300">{pauseDetails}</p>
            ) : summarySubtitleParts.length > 0 ? (
              <p className="truncate" title={summarySubtitleParts.join(" · ")}>
                {summarySubtitleParts.join(" · ")}
              </p>
            ) : null}
            {resumeNotice && <p>{resumeNotice}</p>}
            {displayReady && resumeDisplay && resumeEvidence?.guard && (
              <DelegationResumeScopeDetails
                locale={locale}
                display={resumeDisplay}
                workspaces={workspaces}
                showMembers={false}
              />
            )}
            {!agent.paused &&
              (!recovering || agent.reason === "usage-limit") &&
              !agent.workers.length && <p>{text.none}</p>}
          </OperationCopy>
          {mayToggle && (
            <Button
              key={delegationResume.key}
              type="button"
              variant={agent.paused ? "default" : "outline"}
              size="sm"
              className={mergeClassNames(
                agent.paused
                  ? "shrink-0 border-transparent bg-amber-500 text-slate-950 hover:bg-amber-400"
                  : "shrink-0",
                touchTarget,
              )}
              disabled={busy || recovering || providerDisabled}
              aria-busy={resumeBusy}
              onClick={() => void run({ operation: agent.paused ? "resume" : "pause" })}
            >
              <span className="inline-grid place-items-center">
                <span
                  className={`col-start-1 row-start-1 inline-flex items-center gap-1.5${showResumeSpinner ? " opacity-0" : ""}`}
                >
                  {agent.paused ? (
                    <Play aria-hidden="true" className="size-3 fill-current" />
                  ) : (
                    <Pause aria-hidden="true" className="size-3" />
                  )}
                  <span>{agent.paused ? resumeLabel : text.pause}</span>
                </span>
                {showResumeSpinner && (
                  <span
                    data-resume-spinner=""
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

        {releasing && (
          <div
            data-operation-row=""
            data-lead-release-confirm=""
            className="grid gap-2.5 border-b border-destructive/30 bg-destructive/10 px-4 py-3 dark:bg-destructive/15"
          >
            <p className="text-xs leading-5 text-foreground">{text.releaseConfirm}</p>
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={touchTarget}
                disabled={busy}
                onClick={() => setReleasing(false)}
              >
                {text.cancel}
              </Button>
              <Button
                type="button"
                variant="destructive"
                size="sm"
                className={touchTarget}
                disabled={busy}
                onClick={() =>
                  void run({ operation: "release" }).then((done) => done && setReleasing(false))
                }
              >
                {text.release}
              </Button>
            </div>
          </div>
        )}

        {failure && (
          <OperationRow className="min-h-0 py-2.5 hover:bg-transparent">
            {renderFailure(failure)}
          </OperationRow>
        )}

        {agent.notice && (
          <ProjectAgentNoticeRow notice={agent.notice} copy={text} clock={noticeClock} />
        )}

        {leadTodos.length > 0 && (
          <div data-operation-row="" className="border-b border-border/60">
            <button
              type="button"
              data-project-agent-todos-jump=""
              aria-expanded={inlineTodosOpen || undefined}
              className={mergeClassNames(
                "flex min-h-10 w-full cursor-pointer items-center justify-between gap-2 px-4 py-2 text-left text-xs font-medium text-foreground transition-colors hover:bg-muted/35 focus-visible:bg-muted/50 focus-visible:outline-none",
                touchTarget,
              )}
              onClick={openLeadTodos}
            >
              <span className="flex min-w-0 items-center gap-2">
                <ListTodo aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                <span>{todoLabel}</span>
                <span className="inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-amber-500/15 px-1.5 text-[11px] font-semibold tabular-nums text-amber-800 dark:text-amber-300">
                  {leadTodos.length}
                </span>
              </span>
              <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
            </button>
            {inlineTodosOpen && todoSource && (
              <div className="border-t border-border/60 px-4 py-3">
                <section aria-label={todoLabel}>
                  <UserTodoList
                    locale={locale}
                    sourceSessionId={agent.sessionId}
                    sessions={[todoSource]}
                    onNavigate={(id) => void choose(id)}
                    compact
                  />
                </section>
              </div>
            )}
          </div>
        )}

        <ProjectAgentReviewLoops loops={loops} copy={text} choose={choose} />
      </div>

      {agent.workers.length > 0 && (
        <OperationGroup title={text.workersSectionTitle}>
          {agent.workers.map((worker) => {
            const reviewBadge = workerBadges.get(worker.sessionId);
            const resolvedAgent =
              workerAgent?.(worker.sessionId) ?? agentBySessionId.get(worker.sessionId);
            const admission = projectWorkerAdmission({
              surface: desktop ? "desktop-panel" : "paired-panel",
              worker,
              mayStop,
              controlsDisabled: busy || providerDisabled,
              currentRecheck:
                !!client.recheckWorker &&
                allowWorkerRecheck &&
                !providerDisabled &&
                device?.manage !== false &&
                (workerRecheckAccess?.status === undefined ||
                  workerRecheckAccess.status === "approved") &&
                !sessionProviderControlsDisabled(workerRecheckAccess, resolvedAgent) &&
                recoveryStatus?.scope === recoveryScope &&
                recoveryStatus.agent === agent &&
                !withdrawn(recoveryScope, worker, recoveryStatus.revision) &&
                agent.sessionId === selected,
              clock: noticeClock,
            });
            const recheck = admission.recheck ? client.recheckWorker : undefined;
            return (
              <ProjectAgentWorkerRow
                key={worker.sessionId}
                worker={worker}
                agent={resolvedAgent}
                locale={locale}
                copy={text}
                formatCatalogTime={formatCatalogTime}
                admission={admission}
                retryClock={noticeClock}
                reviewBadge={reviewBadge}
                recovery={
                  recheck &&
                  recoveryStatus && (
                    <ProjectAgentWorkerRecovery
                      locale={locale}
                      evidence={worker.recoveryEvidence}
                      action={{
                        scope: JSON.stringify([
                          recoveryScope,
                          worker.sessionId,
                          worker.recoveryScope,
                        ]),
                        snapshot: recoveryStatus.revision,
                        issue,
                        request: () => recheck(selected, worker.sessionId),
                        withdraw: () => withdraw(recoveryScope, worker, false),
                        refresh: () => setRecoveryReadRevision((revision) => revision + 1),
                      }}
                    />
                  )
                }
                canEditRole={supportsRoleEditing && mayTakeOver}
                roleDisabled={busy || providerDisabled}
                canRemove={mayRelease}
                removing={removing === worker.sessionId}
                expanded={expandedWorkers.has(worker.sessionId)}
                busy={busy}
                touchTarget={touchTarget}
                onOpen={(sessionId) => void choose(sessionId)}
                onStop={() => void run({ operation: "stop-worker", worker: worker.sessionId })}
                onEditRole={() => {
                  setFailure(null);
                  setRemoving(null);
                  enterRecoveryEditor();
                  setEditingRoleWorkerId(worker.sessionId);
                }}
                onRequestRemove={() => setRemoving(worker.sessionId)}
                onConfirmRemove={() =>
                  void run({ operation: "remove-worker", worker: worker.sessionId }).then(
                    (done) => done && setRemoving(null),
                  )
                }
                onCancelRemove={() => setRemoving(null)}
                onToggleDetails={() => toggleWorkerDetails(worker.sessionId)}
              />
            );
          })}
        </OperationGroup>
      )}

      {roleChanges.length > 0 && (
        <div
          data-role-changes=""
          data-operation-card=""
          className="overflow-hidden rounded-xl border border-border/75 bg-card"
        >
          <OperationDisclosure title={text.roleChangesHeading(roleChanges.length)}>
            <ul className="space-y-1.5 text-xs leading-5 text-muted-foreground">
              {roleChanges.map((change, index) => {
                const actor =
                  change.updatedBy === "project-agent"
                    ? text.roleActorProjectAgent
                    : text.roleActorUser;
                const workerName = resolveWorkerRoleChangeName(
                  workerDisplayNames,
                  agent.workers,
                  change.workerSessionId,
                  genericWorkerLabel,
                );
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
        </div>
      )}
    </section>
  );
}
