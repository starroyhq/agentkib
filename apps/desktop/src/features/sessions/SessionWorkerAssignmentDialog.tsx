import { useDisabledLocalSessionProviders } from "@/features/agents/agent-provider-policy";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Check } from "lucide-react";
import type { LocalAgentAccountProvider } from "@agentkib/backend/local-runtime-ipc";
import {
  beginDelegationStatusRead,
  completeDelegationDisplay,
  DelayedSpinner,
  DelegationResumeScopeDetails,
  LoadingSkeleton,
  devinTerminalCopy,
  extractProjectAgentFailure,
  isWorkspaceResumeRefusal,
  projectAgentCopy,
  projectAgentReasonPhrase,
  projectAgentWorkerEligibilityReason,
  projectAgentReasonRetry,
  projectAgentRecoveryKind,
  readDelegationPause,
  readDelegationDisplay,
  subscribeSessionForegroundRefresh,
  useDelegationResume,
  type DelegationDisplay,
  type DelegationPauseEvidence,
  type ProjectAgentFailure,
  type ProjectAgentRecoveryKind,
} from "@agentkib/session-ui";
import {
  REMOTE_ERROR_CODES,
  sessionProviderDeclaration,
  type ProjectAgentLeadEligibility,
  type ProjectAgentWorkerEligibility,
} from "@agentkib/web-client";
import { useAppDialogs } from "@/components/AppDialogProvider";
import { Button } from "@agentkib/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@agentkib/ui/dialog";
import { createDesktopConversationClient } from "@/core/conversation-bridge";
import { desktopApi } from "@/core/desktop";
import type { ConversationSessionSummary } from "@/core/types";
import { useI18n } from "@/core/useI18n";
import { AgentIcon } from "@/features/agents/AgentIcon";
import {
  isAgentAccountProvider,
  isPendingLoginReturnReason,
  loginRefusalAgent,
} from "@/features/settings/agent-account-login-reasons";
import {
  InlineAccountLoginButton,
  useAgentAccountLogin,
} from "@/features/settings/useAgentAccountLogin";
import { displaySessionTitle } from "@/features/workspace/session-title";
import { createWorkspaceResumeConfirmation } from "./confirm-workspace-resume";
import { desktopProjectAgentClient } from "./conversation/features/sessions/project-agent-adapter";
import { refreshConversationCatalog } from "./conversation-catalog";
import { useOptionalSessionHub } from "./SessionHubContext";
import { worktreeLabel } from "./session-labels";
import { workerAssignmentCopy } from "./worker-assignment-copy";
import {
  assignedRemovalLead,
  useWorkerRemoval,
  workerRemovalAliases,
  workerRemovalBlocked,
  workerRemovalIds,
} from "./worker-removal";

type Candidate = {
  sessionId: string;
  reason: string | null;
  assigned?: boolean;
  eligibility?: ProjectAgentWorkerEligibility;
};

type AssignmentOptions = {
  removalRevision: number;
  sessionId: string;
  capable: boolean;
  remaining: number;
  reason?: string | null;
  eligibility?: ProjectAgentLeadEligibility;
  candidates: Candidate[];
  resumeEvidence?: DelegationPauseEvidence;
  resumeDisplay?: DelegationDisplay;
};

const READ_BACKOFF_DELAYS_MS = [400, 800] as const;
const MAX_CACHED_LEADS = 8;
const REFRESH_RETRY_DELAY_MS = 5_000;
const MAX_REFRESH_RETRIES = 2;
const assignmentCache = new WeakMap<
  ReturnType<typeof desktopApi>,
  Map<string, AssignmentOptions>
>();

async function assignmentOptions(
  bridge: ReturnType<typeof desktopApi>,
  sessionId: string,
  candidateIds: string[],
  removalRevision: number,
): Promise<AssignmentOptions> {
  const value = (await bridge.claude.request({
    operation: "lead-assignment-options",
    sessionId,
    candidateIds,
  })) as Partial<AssignmentOptions> | null;
  if (
    !value ||
    typeof value.capable !== "boolean" ||
    typeof value.remaining !== "number" ||
    !Number.isSafeInteger(value.remaining) ||
    value.remaining < 0 ||
    !Array.isArray(value.candidates)
  )
    throw new Error("invalid-lead-assignment-options");
  const { capable, remaining, reason, eligibility, candidates } = value as AssignmentOptions;
  return {
    sessionId,
    removalRevision,
    capable,
    remaining,
    reason,
    eligibility,
    candidates: candidates.map(({ sessionId, reason, assigned, eligibility }) => ({
      sessionId,
      reason,
      assigned,
      eligibility,
    })),
  };
}

async function manualDelegationPause(bridge: ReturnType<typeof desktopApi>, sessionId: string) {
  try {
    const readId = beginDelegationStatusRead();
    const response = await bridge.claude.request({ operation: "lead-status", sessionId });
    const evidence = readDelegationPause(response, sessionId, readId);
    if (evidence?.intent === "resume-if-paused")
      return {
        resumeEvidence: evidence,
        resumeDisplay: readDelegationDisplay(response, sessionId),
      };
  } catch {
    return undefined;
  }
}

function candidateReasonOf(
  candidate: Candidate | undefined,
  requireLiveEligibility = false,
): string | null {
  if (!candidate || candidate.assigned) return null;
  const eligibilityReason = projectAgentWorkerEligibilityReason(candidate.eligibility);
  if (candidate.eligibility) return eligibilityReason ?? null;
  if (requireLiveEligibility && candidate.reason == null) return "session-unavailable";
  return candidate.reason ?? null;
}

function hasAssignmentRole(candidate: Candidate | undefined) {
  const reason = candidate?.assigned
    ? "session-is-a-worker"
    : candidate?.eligibility && !candidate.eligibility.availability.available
      ? candidate.eligibility.availability.reason
      : candidate?.reason;
  return reason === "session-is-a-worker" || reason === "session-is-a-project-agent";
}

function matchesSessionId(row: ConversationSessionSummary, id: string): boolean {
  return row.id === id || row.indexedSessionIds?.includes(id) === true;
}

function canonicalSessionId(
  catalog: readonly ConversationSessionSummary[],
  sessionId: string,
): string {
  return catalog.find((row) => matchesSessionId(row, sessionId))?.id ?? sessionId;
}

function findOwnerLeadId(
  catalog: readonly ConversationSessionSummary[],
  callerSession: ConversationSessionSummary,
  reason: string | undefined,
  attemptedWorkers: readonly string[],
): string | undefined {
  const callerIds = new Set([callerSession.id, ...(callerSession.indexedSessionIds ?? [])]);
  const lookup = (id: string) => catalog.find((row) => matchesSessionId(row, id));

  if (reason === "session-is-a-worker") {
    for (const workerId of attemptedWorkers) {
      const workerRow = lookup(workerId);
      if (workerRow?.orchestration?.role === "worker" && workerRow.orchestration.leadId) {
        return canonicalSessionId(catalog, workerRow.orchestration.leadId);
      }
    }
    const callerRow = lookup(callerSession.id) ?? callerSession;
    if (callerRow.orchestration?.role === "worker" && callerRow.orchestration.leadId) {
      return canonicalSessionId(catalog, callerRow.orchestration.leadId);
    }
    return undefined;
  }

  if (reason === "session-is-a-project-agent") {
    for (const workerId of attemptedWorkers) {
      const workerRow = lookup(workerId);
      if (workerRow?.orchestration?.role === "lead") {
        return workerRow.id;
      }
    }
    if (attemptedWorkers.length === 1 && !callerIds.has(attemptedWorkers[0]!)) {
      return canonicalSessionId(catalog, attemptedWorkers[0]!);
    }
    return undefined;
  }

  return undefined;
}

async function readFreshCatalogSessions(): Promise<ConversationSessionSummary[]> {
  try {
    const refreshed = await refreshConversationCatalog();
    if (refreshed.length > 0) return refreshed;
  } catch {
    // Continue to direct client read if the shared catalog refresh is unavailable.
  }
  try {
    const catalog = await createDesktopConversationClient().catalog();
    return (catalog?.sessions ?? []) as ConversationSessionSummary[];
  } catch {
    return [];
  }
}

type WorkerAssignmentDialogProps = {
  session: ConversationSessionSummary;
  sessions: ConversationSessionSummary[];
  removalAliases?: ReturnType<typeof workerRemovalAliases>;
  onClose: () => void;
  onChanged?: () => void;
  onConnectTerminal?: () => void;
  onOpenIntegrations?: () => void;
  onOpenWorkspaces?: () => void;
  onOpenLeadPanel?: (targetSessionId: string) => void;
};

export function SessionWorkerAssignmentDialog(props: WorkerAssignmentDialogProps) {
  const { id, agent, workspace_id } = props.session;
  const scope = JSON.stringify([id, agent, workspace_id]);
  return <WorkerAssignmentDialog key={scope} scope={scope} {...props} />;
}

function WorkerAssignmentDialog({
  session,
  sessions,
  removalAliases,
  scope,
  onClose,
  onChanged,
  onConnectTerminal,
  onOpenIntegrations,
  onOpenWorkspaces,
  onOpenLeadPanel,
}: WorkerAssignmentDialogProps & { scope: string }) {
  const { locale, tr } = useI18n();
  const copy = workerAssignmentCopy[locale];
  const management = projectAgentCopy(locale);
  const trustCopy = devinTerminalCopy(locale);
  const workspaces = useOptionalSessionHub()?.workspaces;
  const [trustOpeningOp, setTrustOpeningOp] = useState<{
    opId: number;
    evidenceKey: string;
  } | null>(null);
  const [trustFeedback, setTrustFeedback] = useState<
    | { evidenceKey: string; kind: "opened"; terminalName: string }
    | { evidenceKey: string; kind: "failed" }
    | null
  >(null);
  const nextResponseIdRef = useRef(0);
  const nextReadIssueIdRef = useRef(0);
  const activeReadIssueIdRef = useRef(0);
  const [activeReadIssueId, setActiveReadIssueId] = useState(0);
  const settledReadRef = useRef<{ readId: number; key: string } | undefined>(undefined);
  const nextActionFailureIdRef = useRef(0);
  const nextTrustOpIdRef = useRef(0);
  const trustGenerationRef = useRef(0);
  const lastTrustEvidenceKeyRef = useRef<string | null>(null);
  const activeTrustGrantRef = useRef<{
    targetId: string;
    evidenceKey: string;
    generation: number;
    issueId: number;
  } | null>(null);
  const inFlightTrustOpRef = useRef<{ opId: number; generation: number } | null>(null);
  const dialogOpenRef = useRef(true);
  const revokeTrustAuthorization = useCallback(() => {
    trustGenerationRef.current += 1;
    lastTrustEvidenceKeyRef.current = null;
    activeTrustGrantRef.current = null;
    inFlightTrustOpRef.current = null;
  }, []);
  useLayoutEffect(() => {
    dialogOpenRef.current = true;
    return () => {
      dialogOpenRef.current = false;
      revokeTrustAuthorization();
    };
  }, [revokeTrustAuthorization]);
  const pendingLoginTargetsRef = useRef(
    new Map<LocalAgentAccountProvider, { attemptId: number; launchedAtResponseId: number }>(),
  );
  const nextLoginAttemptIdRef = useRef(0);
  const [trackedLogin, setTrackedLogin] = useState<{
    agent: LocalAgentAccountProvider;
    attemptId: number;
    launchedAtResponseId: number;
  } | null>(null);
  const closeDialog = () => {
    dialogOpenRef.current = false;
    pendingLoginTargetsRef.current.clear();
    setTrackedLogin(null);
    revokeTrustAuthorization();
    onClose();
  };
  const dialogs = useAppDialogs();
  const disabled = useDisabledLocalSessionProviders();
  const [bridge] = useState(desktopApi);
  const { store: removal, lead: removalForLead } = useWorkerRemoval();
  const aliasesById = useMemo(
    () => removalAliases ?? workerRemovalAliases(sessions),
    [removalAliases, sessions],
  );
  const actualLeadId = assignedRemovalLead(session, sessions, aliasesById);
  const optionsLeadId = actualLeadId ?? session.id;
  const removalSnapshot = removalForLead(optionsLeadId);
  const latestAssigned = useRef<ReadonlyMap<string, string>>(new Map());
  const removalRevision = removalSnapshot.revision;
  const [previous, setPrevious] = useState(() => assignmentCache.get(bridge)?.get(scope));
  const [response, setResponse] = useState<{
    id: number;
    readId: number;
    issueId: number;
    key: string;
    value: AssignmentOptions | null;
    failure?: ProjectAgentFailure;
  }>();
  const [revision, setRevision] = useState(0);
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [actionFailure, setActionFailure] = useState<{
    id: number;
    failure: ProjectAgentFailure;
    attemptedWorkers: string[];
    ownerLeadId?: string;
  } | null>(null);
  const [resolvedLeadOwnerId, setResolvedLeadOwnerId] = useState<string>();
  const cancel = useRef<HTMLButtonElement>(null);
  const retries = useRef(0);
  const pending = useRef<
    | {
        readId: number;
        issueId: number;
        key: string;
        promise: Promise<{ value: AssignmentOptions | null; failure?: ProjectAgentFailure }>;
      }
    | undefined
  >(undefined);
  const candidateRows = useMemo(() => {
    const leadIds = new Set(workerRemovalIds(session, aliasesById));
    const rows: { row: ConversationSessionSummary; aliases: string[] }[] = [];
    for (const row of sessions) {
      if (row.remote || row.sidechain || leadIds.has(row.id) || disabled.has(row.agent)) continue;
      const assigned =
        row.orchestration?.role === "worker" && leadIds.has(row.orchestration.leadId);
      const rowProjectAgent =
        row.projectAgent ?? sessionProviderDeclaration(row.agent)?.projectAgent;
      if (
        !assigned &&
        (row.archived || row.availability !== "readable" || rowProjectAgent?.worker !== true)
      )
        continue;
      const aliases = workerRemovalIds(row, aliasesById).slice(1);
      rows.push({ row, aliases });
    }
    return rows;
  }, [aliasesById, disabled, session, sessions]);
  // The same set of IDs can be republished with updated titles or in a different order.
  const candidateKey = JSON.stringify(
    candidateRows.flatMap(({ row, aliases }) => [row.id, ...aliases]).sort(),
  );
  // A confirmation stays bound to the session, candidates and revision it was shown for.
  const scopeKey = JSON.stringify([session.id, candidateKey, revision]);
  const requestScope = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    requestScope.current = scopeKey;
    return () => {
      requestScope.current = undefined;
    };
  }, [scopeKey]);
  // A candidate's eligibility follows its live state (a terminal exits, another client takes the
  // session, or a candidate moves to another workspace). Re-read when that changes, keeping the
  // rows, scroll position and choices in place.
  const candidateStateKey = JSON.stringify(
    candidateRows.map(({ row }) => [
      row.id,
      row.workspace_id ?? null,
      row.availability,
      row.archived ?? false,
      row.continuation?.status ?? null,
      row.continuation?.executionLocation ?? null,
      row.orchestration?.role ?? null,
    ]),
  );
  const requestKey = JSON.stringify([scopeKey, candidateStateKey, optionsLeadId, removalRevision]);
  const [readInstance, setReadInstance] = useState(() => ({
    key: requestKey,
    id: 1,
  }));
  const currentRead =
    readInstance.key === requestKey ? readInstance : { key: requestKey, id: readInstance.id + 1 };
  if (readInstance.key !== requestKey) {
    setReadInstance(currentRead);
  }
  const currentResponse =
    response &&
    response.readId === currentRead.id &&
    response.issueId === activeReadIssueId &&
    response.key === requestKey
      ? response
      : undefined;
  const result = currentResponse?.value;
  const options = result ?? (previous?.sessionId === optionsLeadId ? previous : undefined);
  const resumeEvidence = result?.resumeEvidence;
  const requiresLiveEligibility = Boolean(result?.eligibility);
  const reasonForCandidate = (candidate: Candidate | undefined) =>
    candidateReasonOf(candidate, requiresLiveEligibility);
  const readFailure = result === null ? currentResponse?.failure : undefined;
  const readFailed = result === null;
  const initialLoading = result === undefined && !options;

  useEffect(() => {
    if (busy) return;
    const reusePending =
      pending.current?.readId === currentRead.id && pending.current.key === requestKey;
    if (
      !reusePending &&
      settledReadRef.current?.readId === currentRead.id &&
      settledReadRef.current.key === requestKey
    ) {
      return;
    }
    let active = true;
    const candidateIds = JSON.parse(candidateKey) as string[];
    const loadWithBackoff = async (
      isCurrent: () => boolean,
    ): Promise<{
      value: AssignmentOptions | null;
      failure?: ProjectAgentFailure;
    }> => {
      let attempt = 0;
      while (true) {
        try {
          const value = await assignmentOptions(
            bridge,
            optionsLeadId,
            candidateIds,
            removalRevision,
          );
          if (
            value.reason === "delegation-paused" &&
            value.capable &&
            optionsLeadId === session.id &&
            isCurrent()
          ) {
            const pause = await manualDelegationPause(bridge, session.id);
            if (pause) return { value: { ...value, ...pause } };
          }
          return { value };
        } catch (error) {
          // Failure code, retry policy, and recovery kind do not depend on UI locale;
          // display phrases are localized in render so locale sync never re-reads eligibility.
          const parsed = extractProjectAgentFailure(error, "en-US");
          if (
            parsed.retry !== "after-backoff" ||
            attempt >= READ_BACKOFF_DELAYS_MS.length ||
            !isCurrent()
          ) {
            return { value: null, failure: parsed };
          }
          await new Promise<void>((resolve) =>
            window.setTimeout(resolve, READ_BACKOFF_DELAYS_MS[attempt]),
          );
          if (!isCurrent()) return { value: null, failure: parsed };
          attempt += 1;
        }
      }
    };
    const request: {
      readId: number;
      issueId: number;
      key: string;
      promise: Promise<{ value: AssignmentOptions | null; failure?: ProjectAgentFailure }>;
    } = reusePending
      ? pending.current!
      : (() => {
          const issueId = ++nextReadIssueIdRef.current;
          activeReadIssueIdRef.current = issueId;
          if (activeTrustGrantRef.current || inFlightTrustOpRef.current) {
            revokeTrustAuthorization();
            setTrustOpeningOp((current) => (current ? null : current));
            setTrustFeedback((current) => (current ? null : current));
          }
          setActiveReadIssueId(issueId);
          const entry = {
            readId: currentRead.id,
            issueId,
            key: requestKey,
            promise: undefined as unknown as Promise<{
              value: AssignmentOptions | null;
              failure?: ProjectAgentFailure;
            }>,
          };
          entry.promise = loadWithBackoff(() => pending.current === entry);
          return entry;
        })();
    pending.current = request;
    void request.promise.then((outcome) => {
      if (!active || pending.current !== request) return;
      pending.current = undefined;
      settledReadRef.current = { readId: currentRead.id, key: requestKey };
      setResponse({
        id: ++nextResponseIdRef.current,
        readId: currentRead.id,
        issueId: request.issueId,
        key: requestKey,
        ...outcome,
      });
      if (!outcome.value) return;
      const cached = assignmentCache.get(bridge) ?? new Map<string, AssignmentOptions>();
      cached.delete(scope);
      cached.set(scope, outcome.value);
      if (cached.size > MAX_CACHED_LEADS) cached.delete(cached.keys().next().value!);
      assignmentCache.set(bridge, cached);
      setPrevious(outcome.value);
      retries.current = 0;
    });
    return () => {
      active = false;
    };
  }, [
    bridge,
    busy,
    candidateKey,
    currentRead.id,
    optionsLeadId,
    requestKey,
    removalRevision,
    revokeTrustAuthorization,
    scope,
    session.id,
  ]);

  useEffect(() => {
    if (!readFailed || !previous || busy || retries.current >= MAX_REFRESH_RETRIES) return;
    const retry = setTimeout(() => {
      retries.current++;
      setRevision((version) => version + 1);
    }, REFRESH_RETRY_DELAY_MS);
    return () => clearTimeout(retry);
  }, [busy, previous, readFailed]);

  function reload(options?: { preserveSelection?: boolean }) {
    retries.current = 0;
    if (!options?.preserveSelection) {
      setSelected([]);
    }
    setRevision((version) => version + 1);
  }

  async function change(
    params: Record<string, unknown>,
    resumeSessions: readonly { id: string; title: string }[] = [],
    onSettled?: () => void,
  ) {
    const resuming = params.operation === "lead-resume-if-paused";
    if (resuming && !delegationResume.canSubmit) return;
    const attemptedWorkers = Array.isArray(params.workers)
      ? params.workers.filter((id): id is string => typeof id === "string")
      : [];
    setActionFailure(null);
    setTrackedLogin(null);
    setTrustFeedback(null);
    revokeTrustAuthorization();
    setBusy(true);
    const stillCurrent = () => requestScope.current === scopeKey;
    let sent = false;
    try {
      if (resuming) {
        const resumed = await delegationResume.resume();
        if (!stillCurrent() || !dialogOpenRef.current || resumed.outcome === "superseded") return;
        if (resumed.outcome === "changed") throw new Error(REMOTE_ERROR_CODES.staleState);
        onChanged?.();
        reload();
        return;
      }
      const command = {
        sessionId: session.id,
        ...params,
      };
      const workspaceResumeTickets = resumeSessions.length
        ? await createWorkspaceResumeConfirmation(dialogs.confirm)(
            { ...command, operation: "lead-assign-workers" },
            resumeSessions,
            locale,
            stillCurrent,
          )
        : undefined;
      if (!stillCurrent() || (resumeSessions.length && !workspaceResumeTickets)) return;
      const currentRemoval = removal.getLead(optionsLeadId);
      const blocked = attemptedWorkers.some((id) => {
        const row = sessions.find((candidate) => candidate.id === id);
        return (
          !row ||
          workerRemovalIds(row, aliasesById).some((target) =>
            workerRemovalBlocked(currentRemoval, target, options?.removalRevision ?? 0),
          )
        );
      });
      if (blocked) return;
      // Qualification shown while revalidating is advisory. Mutations still go through runtime checks.
      pending.current = undefined;
      settledReadRef.current = undefined;
      assignmentCache.get(bridge)?.delete(scope);
      setPrevious(undefined);
      sent = true;
      await bridge.claude.request({
        ...command,
        ...(workspaceResumeTickets && { workspaceResumeTickets }),
      });
      onChanged?.();
      if (params.operation === "lead-assign-workers") closeDialog();
      else reload();
    } catch (error) {
      const parsed = extractProjectAgentFailure(error, locale);
      let ownerLeadId: string | undefined;
      if (parsed.recovery === "lead-panel") {
        onChanged?.();
        const freshSessions = await readFreshCatalogSessions();
        ownerLeadId =
          findOwnerLeadId(freshSessions, session, parsed.code, attemptedWorkers) ??
          findOwnerLeadId(sessions, session, parsed.code, attemptedWorkers);
      }
      setActionFailure({
        id: ++nextActionFailureIdRef.current,
        failure: parsed,
        attemptedWorkers,
        ownerLeadId,
      });
      if (sent || resuming) reload({ preserveSelection: resuming });
    } finally {
      onSettled?.();
      setBusy(false);
    }
  }

  async function remove(workerId: string, candidate: Candidate, title: string) {
    if (!actualLeadId || !options) return;
    await removal.run({
      leadId: actualLeadId,
      workerId: candidate.sessionId,
      confirm: () =>
        dialogs.confirm({
          title: management.removeWorker,
          description: management.removeConfirm(title),
          confirmLabel: management.removeWorker,
          cancelLabel: management.cancel,
        }),
      canSubmit: () => {
        if (!dialogOpenRef.current) return false;
        const valid =
          requestScope.current === scopeKey &&
          latestAssigned.current.get(workerId) ===
            JSON.stringify([actualLeadId, candidate.sessionId]);
        if (!valid) reload();
        return valid;
      },
      submit: (invalidateCandidates) =>
        change(
          { operation: "lead-worker-remove", sessionId: actualLeadId, worker: candidate.sessionId },
          [],
          invalidateCandidates,
        ),
      candidateRevision: options.removalRevision,
    });
  }

  const busyRef = useRef(busy);
  useLayoutEffect(() => {
    busyRef.current = busy;
  }, [busy]);
  const currentResponseIdRef = useRef(currentResponse?.id ?? 0);
  useLayoutEffect(() => {
    currentResponseIdRef.current = currentResponse?.id ?? 0;
  }, [currentResponse?.id]);
  const trackLoginTarget = (agent: LocalAgentAccountProvider, preserveAttempt = false) => {
    const existing = pendingLoginTargetsRef.current.get(agent);
    const attemptId =
      preserveAttempt && existing ? existing.attemptId : ++nextLoginAttemptIdRef.current;
    const launchedAtResponseId = currentResponseIdRef.current;
    pendingLoginTargetsRef.current.set(agent, { attemptId, launchedAtResponseId });
    setTrackedLogin({ agent, attemptId, launchedAtResponseId });
  };
  const accountLogin = useAgentAccountLogin({
    sessions,
    onLaunchRequested: (agent) => {
      trackLoginTarget(agent, false);
    },
    onLaunched: (agent) => {
      trackLoginTarget(agent, true);
    },
    onOutcome: (agent, outcome) => {
      if (outcome.status === "failed" || outcome.status === "blocked-running") {
        const current = pendingLoginTargetsRef.current.get(agent);
        pendingLoginTargetsRef.current.delete(agent);
        if (current) {
          setTrackedLogin((tracked) =>
            tracked && tracked.agent === agent && tracked.attemptId === current.attemptId
              ? null
              : tracked,
          );
        }
      }
    },
  });

  useEffect(() => {
    const targets = pendingLoginTargetsRef.current;
    const stop = subscribeSessionForegroundRefresh(() => {
      if (targets.size === 0 || busyRef.current) return;
      reload({ preserveSelection: true });
    });
    return () => {
      stop();
      targets.clear();
    };
  }, []);

  async function openDevinLogin() {
    try {
      await createDesktopConversationClient().devinTerminal({
        action: "login",
        sessionId: session.id,
      });
    } catch {
      // Leave recovery action available without replacing the primary failure phrase.
    }
  }

  async function openTrustTerminal(targetSessionId: string) {
    const grant = activeTrustGrantRef.current;
    if (
      busy ||
      !dialogOpenRef.current ||
      pending.current ||
      !grant ||
      activeReadIssueIdRef.current !== grant.issueId ||
      grant.targetId !== targetSessionId ||
      inFlightTrustOpRef.current?.generation === grant.generation
    ) {
      return;
    }
    const opId = ++nextTrustOpIdRef.current;
    inFlightTrustOpRef.current = { opId, generation: grant.generation };
    setTrustOpeningOp({ opId, evidenceKey: grant.evidenceKey });
    setTrustFeedback(null);
    const stillValidGrant = () =>
      dialogOpenRef.current &&
      !pending.current &&
      activeReadIssueIdRef.current === grant.issueId &&
      activeTrustGrantRef.current?.generation === grant.generation &&
      activeTrustGrantRef.current.evidenceKey === grant.evidenceKey &&
      activeTrustGrantRef.current.targetId === grant.targetId;
    try {
      const client = createDesktopConversationClient();
      const access = await client.access?.();
      if (!stillValidGrant()) return;
      if (
        access &&
        typeof access === "object" &&
        "status" in access &&
        access.status !== "approved"
      ) {
        setTrustFeedback({ evidenceKey: grant.evidenceKey, kind: "failed" });
        return;
      }
      const opened = await client.devinTerminal({
        action: "trust",
        sessionId: grant.targetId,
      });
      if (!stillValidGrant()) return;
      const terminalName = typeof opened?.terminal === "string" ? opened.terminal.trim() : "";
      setTrustFeedback(
        terminalName
          ? { evidenceKey: grant.evidenceKey, kind: "opened", terminalName }
          : { evidenceKey: grant.evidenceKey, kind: "failed" },
      );
    } catch {
      if (stillValidGrant()) {
        setTrustFeedback({ evidenceKey: grant.evidenceKey, kind: "failed" });
      }
    } finally {
      if (inFlightTrustOpRef.current?.opId === opId) {
        inFlightTrustOpRef.current = null;
      }
      if (dialogOpenRef.current) {
        setTrustOpeningOp((current) => (current?.opId === opId ? null : current));
      }
    }
  }

  const leadEligibility = options?.eligibility;
  const leadAvailable = leadEligibility ? leadEligibility.availability.available : options?.capable;
  const leadUnavailableReason =
    leadEligibility && !leadEligibility.availability.available
      ? leadEligibility.availability.reason
      : options && !options.capable
        ? (options.reason ?? "lead-not-controllable")
        : undefined;
  const paused = options?.reason === "delegation-paused";
  const active = leadAvailable === true && !paused && (options?.remaining ?? 0) > 0;
  const leadBlockingReason = leadUnavailableReason ?? (paused ? "delegation-paused" : undefined);
  const leadRecovery: ProjectAgentRecoveryKind = leadBlockingReason
    ? projectAgentRecoveryKind(leadBlockingReason, projectAgentReasonRetry(leadBlockingReason))
    : "none";
  const directLeadOwnerId =
    leadRecovery === "lead-panel"
      ? findOwnerLeadId(sessions, session, leadBlockingReason, [])
      : undefined;
  const leadOwnerLeadId = directLeadOwnerId ?? resolvedLeadOwnerId;
  const actionOwnerLeadId = actionFailure
    ? (actionFailure.ownerLeadId ??
      findOwnerLeadId(
        sessions,
        session,
        actionFailure.failure.code,
        actionFailure.attemptedWorkers,
      ))
    : undefined;

  useEffect(() => {
    if (leadRecovery !== "lead-panel" || directLeadOwnerId) return;
    let active = true;
    void readFreshCatalogSessions().then((freshSessions) => {
      if (!active) return;
      const owner = findOwnerLeadId(freshSessions, session, leadBlockingReason, []);
      if (owner) setResolvedLeadOwnerId(owner);
    });
    return () => {
      active = false;
    };
  }, [leadRecovery, directLeadOwnerId, leadBlockingReason, session]);

  const statuses = new Map(
    options?.candidates.map((candidate) => [candidate.sessionId, candidate]),
  );
  const candidates = candidateRows.map(({ row, aliases }) => {
    const ids = [row.id, ...new Set(aliases)];
    const canonical = statuses.get(row.id);
    const linked = ids.flatMap((id) => statuses.get(id) ?? []).filter(hasAssignmentRole);
    const assigned = linked.filter((candidate) => candidate?.assigned === true);
    // Multiple advertised assignments do not prove which one this row represents.
    const candidate =
      assigned.length > 1
        ? undefined
        : (assigned[0] ?? (hasAssignmentRole(canonical) ? canonical : (linked[0] ?? canonical)));
    const removalBlocked = ids.some((id) =>
      workerRemovalBlocked(removalSnapshot, id, options?.removalRevision ?? 0),
    );
    return { row, candidate, removalBlocked };
  });
  useLayoutEffect(() => {
    latestAssigned.current = new Map(
      actualLeadId && !readFailed
        ? candidates.flatMap(({ row, candidate }) =>
            candidate?.assigned
              ? [[row.id, JSON.stringify([actualLeadId, candidate.sessionId])] as const]
              : [],
          )
        : [],
    );
  }, [actualLeadId, candidates, readFailed]);
  const resumeCandidates = candidates.filter(({ candidate }) =>
    isWorkspaceResumeRefusal(reasonForCandidate(candidate)),
  );
  const eligible = new Set(
    candidates
      .filter(
        ({ candidate, removalBlocked }) =>
          candidate &&
          !removalBlocked &&
          !candidate.assigned &&
          (!reasonForCandidate(candidate) ||
            isWorkspaceResumeRefusal(reasonForCandidate(candidate))),
      )
      .map(({ row }) => row.id),
  );
  // A chosen candidate that stopped being eligible is unchosen once a fresh read says so.
  const eligibleKey = result ? [...eligible].sort().join("\n") : undefined;
  useEffect(() => {
    if (eligibleKey === undefined) return;
    const still = new Set(eligibleKey ? eligibleKey.split("\n") : []);
    setSelected((ids) =>
      ids.every((id) => still.has(id)) ? ids : ids.filter((id) => still.has(id)),
    );
  }, [eligibleKey]);
  const workers =
    active && !paused
      ? selected.filter((id) => eligible.has(id)).slice(0, options?.remaining ?? 0)
      : [];
  const remaining = options ? Math.max(0, options.remaining - workers.length) : 0;
  const displayedCandidates = result ? candidates.filter(({ candidate }) => candidate) : candidates;
  const displayedAssigned = displayedCandidates.flatMap(({ candidate }) =>
    candidate?.assigned ? [candidate.sessionId] : [],
  );
  const ambiguousAssignment = displayedAssigned.some(
    (id) => sessions.filter((row) => !row.remote && matchesSessionId(row, id)).length !== 1,
  );
  const displayReady =
    !ambiguousAssignment && completeDelegationDisplay(result?.resumeDisplay, displayedAssigned);
  const delegationResume = useDelegationResume({
    client: desktopProjectAgentClient,
    sessionId: session.id,
    scope: JSON.stringify([requestKey, currentResponse?.issueId]),
    allowed: optionsLeadId === session.id && resumeEvidence?.intent === "resume-if-paused",
    hostSupportsResume: true,
    evidence: resumeEvidence,
    displayReady,
    validateDisplay: () =>
      dialogOpenRef.current && currentResponse?.issueId === activeReadIssueIdRef.current,
  });
  const isUntrustedWorkspace = (reason: string | null | undefined) =>
    reason === REMOTE_ERROR_CODES.devinWorkspaceUntrusted;
  // Authorize trust actions only from the current fresh options response, never cached `previous`.
  const leadUntrusted = Boolean(result) && isUntrustedWorkspace(leadUnavailableReason);
  const leadTrustTargetId =
    leadRecovery === "devin-trust" && leadUntrusted ? session.id : undefined;
  const untrustedAttemptedWorkers =
    actionFailure?.failure.recovery === "devin-trust" && result
      ? candidates.filter(
          ({ row, candidate }) =>
            actionFailure.attemptedWorkers.includes(row.id) &&
            isUntrustedWorkspace(reasonForCandidate(candidate)),
        )
      : [];
  // Only attribute a submit-time workspace trust failure to a specific Worker when fresh host
  // eligibility uniquely identifies it; never substitute the lead's sessionId.
  const actionTrustTargetId =
    actionFailure?.failure.recovery === "devin-trust" &&
    Boolean(result) &&
    !leadUntrusted &&
    untrustedAttemptedWorkers.length === 1
      ? untrustedAttemptedWorkers[0].row.id
      : undefined;
  const activeTrustTargetId = leadTrustTargetId ?? actionTrustTargetId;
  const activeTrustEvidenceKey =
    !busy && currentResponse && leadTrustTargetId
      ? `lead:${currentResponse.id}:${leadTrustTargetId}`
      : !busy && currentResponse && actionFailure && actionTrustTargetId
        ? `worker:${currentResponse.id}:${actionFailure.id}:${actionTrustTargetId}`
        : null;
  const activeTrustIssueId = currentResponse?.issueId ?? null;
  useLayoutEffect(() => {
    if (lastTrustEvidenceKeyRef.current === activeTrustEvidenceKey) return;
    lastTrustEvidenceKeyRef.current = activeTrustEvidenceKey;
    trustGenerationRef.current += 1;
    const generation = trustGenerationRef.current;
    activeTrustGrantRef.current =
      dialogOpenRef.current &&
      activeTrustEvidenceKey &&
      activeTrustTargetId &&
      activeTrustIssueId !== null
        ? {
            targetId: activeTrustTargetId,
            evidenceKey: activeTrustEvidenceKey,
            generation,
            issueId: activeTrustIssueId,
          }
        : null;
    inFlightTrustOpRef.current = null;
    setTrustOpeningOp((current) => (current ? null : current));
    setTrustFeedback((current) => (current ? null : current));
  }, [activeTrustEvidenceKey, activeTrustIssueId, activeTrustTargetId]);
  const trustOpening = Boolean(
    activeTrustEvidenceKey && trustOpeningOp?.evidenceKey === activeTrustEvidenceKey,
  );
  const activeTrustFeedback =
    activeTrustEvidenceKey && trustFeedback?.evidenceKey === activeTrustEvidenceKey
      ? trustFeedback.kind === "opened"
        ? trustCopy.opened.replace("{terminal}", trustFeedback.terminalName)
        : trustCopy.failed
      : null;

  const renderInlineLoginButton = (agent: LocalAgentAccountProvider) => (
    <InlineAccountLoginButton agent={agent} login={accountLogin} busy={busy} />
  );

  const renderRecovery = (
    recovery: ProjectAgentRecoveryKind,
    recoveryOptions: {
      allowManualRetry?: boolean;
      targetLeadId?: string;
      trustTargetSessionId?: string;
      loginReason?: string | null;
      loginAgentHint?: string | null;
    } = {},
  ) => {
    const {
      allowManualRetry = false,
      targetLeadId,
      trustTargetSessionId,
      loginReason,
      loginAgentHint,
    } = recoveryOptions;
    const loginAgent = accountLogin.available
      ? loginRefusalAgent(loginAgentHint ?? session.agent, loginReason)
      : undefined;
    if (loginAgent) return renderInlineLoginButton(loginAgent);
    if (recovery === "connect-terminal" && onConnectTerminal) {
      return (
        <Button
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => {
            closeDialog();
            onConnectTerminal();
          }}
        >
          {management.connectTerminal}
        </Button>
      );
    }
    if (recovery === "integrations" && onOpenIntegrations) {
      return (
        <Button
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => {
            closeDialog();
            onOpenIntegrations();
          }}
        >
          {management.openIntegrations}
        </Button>
      );
    }
    if (recovery === "workspaces" && onOpenWorkspaces) {
      return (
        <Button
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => {
            closeDialog();
            onOpenWorkspaces();
          }}
        >
          {management.openWorkspaces}
        </Button>
      );
    }
    if (recovery === "lead-panel" && onOpenLeadPanel && targetLeadId) {
      return (
        <Button
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => {
            closeDialog();
            onOpenLeadPanel(targetLeadId);
          }}
        >
          {management.openLeadPanel}
        </Button>
      );
    }
    if (recovery === "resume-delegation") {
      if (!delegationResume.canSubmit) {
        return (
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => {
              if (onOpenLeadPanel) {
                closeDialog();
                onOpenLeadPanel(session.id);
              } else reload({ preserveSelection: true });
            }}
          >
            {onOpenLeadPanel ? management.openLeadPanel : management.refresh}
          </Button>
        );
      }
      return (
        <Button
          key={delegationResume.key}
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => void change({ operation: "lead-resume-if-paused" })}
        >
          {management.resume}
        </Button>
      );
    }
    if (recovery === "devin-login") {
      return (
        <Button variant="outline" size="sm" disabled={busy} onClick={() => void openDevinLogin()}>
          {management.devinLogin}
        </Button>
      );
    }
    if (recovery === "devin-trust" && trustTargetSessionId) {
      return (
        <Button
          variant="outline"
          size="sm"
          disabled={busy || trustOpening}
          onClick={() => void openTrustTerminal(trustTargetSessionId)}
        >
          {trustCopy.trust}
        </Button>
      );
    }
    if (recovery === "refresh") {
      return (
        <Button
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => {
            setActionFailure(null);
            setTrustFeedback(null);
            reload();
          }}
        >
          {management.refresh}
        </Button>
      );
    }
    if (recovery === "retry" && allowManualRetry) {
      return (
        <Button
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => {
            setActionFailure(null);
            setTrustFeedback(null);
            reload();
          }}
        >
          {management.retry}
        </Button>
      );
    }
    return null;
  };

  // Ready or unconfirmed tools need nothing from the person (U68, U137): only a gap shows.
  const toolsNotReady = leadEligibility?.toolsReady === false;
  const actionLoginAgentHint =
    actionFailure && actionFailure.attemptedWorkers.length === 1
      ? (sessions.find((row) => matchesSessionId(row, actionFailure.attemptedWorkers[0]!))?.agent ??
        session.agent)
      : session.agent;
  const leadLoginRecovery = accountLogin.available
    ? loginRefusalAgent(session.agent, leadBlockingReason)
    : undefined;
  const unresolvedLoginAgents = new Set<LocalAgentAccountProvider>();
  if (
    isAgentAccountProvider(session.agent) &&
    isPendingLoginReturnReason(session.agent, leadBlockingReason)
  ) {
    unresolvedLoginAgents.add(session.agent);
  }
  const leadLoginAgent = loginRefusalAgent(session.agent, leadBlockingReason);
  if (leadLoginAgent) unresolvedLoginAgents.add(leadLoginAgent);
  for (const { row, candidate } of displayedCandidates) {
    if (candidate?.assigned) continue;
    const reason = reasonForCandidate(candidate);
    if (isAgentAccountProvider(row.agent) && isPendingLoginReturnReason(row.agent, reason)) {
      unresolvedLoginAgents.add(row.agent);
    }
    const candidateAgent = loginRefusalAgent(row.agent, reason);
    if (candidateAgent) unresolvedLoginAgents.add(candidateAgent);
  }
  if (
    isAgentAccountProvider(session.agent) &&
    isPendingLoginReturnReason(session.agent, readFailure?.code)
  ) {
    unresolvedLoginAgents.add(session.agent);
  }
  const readLoginAgent = loginRefusalAgent(session.agent, readFailure?.code);
  if (readLoginAgent) unresolvedLoginAgents.add(readLoginAgent);
  const unresolvedLoginAgentsKey = [...unresolvedLoginAgents].sort().join(",");
  const actionLoginFailureAgent = actionFailure
    ? loginRefusalAgent(actionLoginAgentHint, actionFailure.failure.code)
    : undefined;
  const visibleActionFailure =
    actionFailure &&
    trackedLogin &&
    currentResponse &&
    currentResponse.id > trackedLogin.launchedAtResponseId &&
    actionLoginFailureAgent === trackedLogin.agent &&
    !unresolvedLoginAgents.has(trackedLogin.agent)
      ? null
      : actionFailure;

  // Keep re-reading across premature foreground returns until a fresh options response confirms
  // that the tracked login refusal cleared or its target is no longer present.
  useEffect(() => {
    if (!currentResponse) return;
    const unresolved = new Set(unresolvedLoginAgentsKey ? unresolvedLoginAgentsKey.split(",") : []);
    for (const [agent, entry] of pendingLoginTargetsRef.current) {
      if (currentResponse.id <= entry.launchedAtResponseId) continue;
      if (!unresolved.has(agent)) {
        pendingLoginTargetsRef.current.delete(agent);
      }
    }
  }, [currentResponse, unresolvedLoginAgentsKey]);

  return (
    <>
      <Dialog open onOpenChange={(open) => !open && !busy && closeDialog()}>
        <DialogContent className="sm:max-w-lg" initialFocus={cancel}>
          <DialogHeader className="pr-6">
            <DialogTitle className="flex items-center gap-2">
              {copy.title(displaySessionTitle(session.title, tr))}
              <DelayedSpinner
                active={initialLoading}
                className="size-3.5 shrink-0 text-muted-foreground"
              />
            </DialogTitle>
            {(initialLoading || active) && session.orchestration?.role !== "lead" && (
              <DialogDescription>{copy.firstAssignment}</DialogDescription>
            )}
            {(leadBlockingReason || toolsNotReady) && (
              <div className="flex flex-wrap items-center gap-1.5 pt-1">
                {leadBlockingReason && (
                  <span
                    data-lead-status-reason={leadBlockingReason}
                    className="inline-flex items-center rounded-full border border-amber-500/35 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium leading-4 text-amber-800 dark:text-amber-300"
                  >
                    {projectAgentReasonPhrase(locale, leadBlockingReason)}
                  </span>
                )}
                {toolsNotReady && (
                  <span
                    data-lead-tools-ready="not-ready"
                    className="inline-flex items-center rounded-full border border-amber-500/35 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium leading-4 text-amber-800 dark:text-amber-300"
                  >
                    {management.toolsNotReady}
                  </span>
                )}
              </div>
            )}
          </DialogHeader>
          {resumeEvidence?.requiresHostUpdate && (
            <p className="text-sm text-muted-foreground">{management.resumeUpgradeHost}</p>
          )}
          {delegationResume.outcomeUnknown && !actionFailure && (
            <p role="status" className="text-sm text-muted-foreground">
              {projectAgentReasonPhrase(locale, "control-outcome-unconfirmed")}
            </p>
          )}
          {displayReady && result?.resumeDisplay && resumeEvidence?.guard && (
            <DelegationResumeScopeDetails
              locale={locale}
              display={result.resumeDisplay}
              workspaces={workspaces}
              showMembers={false}
            />
          )}
          {visibleActionFailure && (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/25 bg-destructive/10 px-3 py-2 text-sm text-destructive-text"
            >
              <span>
                {visibleActionFailure.failure.code === REMOTE_ERROR_CODES.staleState
                  ? management.resumeStateChanged
                  : projectAgentReasonPhrase(locale, visibleActionFailure.failure.code)}
              </span>
              {renderRecovery(visibleActionFailure.failure.recovery, {
                targetLeadId: actionOwnerLeadId,
                trustTargetSessionId: actionTrustTargetId,
                loginReason: visibleActionFailure.failure.code,
                loginAgentHint: actionLoginAgentHint,
              })}
            </div>
          )}
          {readFailed && (
            <div
              className={`flex flex-wrap items-start justify-between gap-2${options ? "" : " min-h-40"}`}
            >
              <p role="alert">
                {readFailure
                  ? projectAgentReasonPhrase(locale, readFailure.code)
                  : management.failed}
              </p>
              {renderRecovery(readFailure?.recovery ?? "retry", {
                allowManualRetry: true,
                loginReason: readFailure?.code,
                loginAgentHint: session.agent,
              }) ?? (
                <Button variant="outline" size="sm" onClick={() => reload()}>
                  {management.retry}
                </Button>
              )}
            </div>
          )}
          {(!readFailed || options) && (
            <div className="min-h-40" aria-busy={initialLoading}>
              {initialLoading && displayedCandidates.length === 0 && (
                <LoadingSkeleton label={tr("common.loading")} />
              )}
              {options && !leadAvailable && displayedCandidates.length === 0 && (
                <p className="text-muted-foreground">
                  {projectAgentReasonPhrase(locale, leadBlockingReason)}
                </p>
              )}
              {leadAvailable && displayedCandidates.length === 0 && (
                <p className="text-muted-foreground">{copy.empty}</p>
              )}
              {displayedCandidates.length > 0 && (
                <div className="max-h-[50vh] space-y-1 overflow-y-auto">
                  {displayedCandidates.map(({ row, candidate, removalBlocked }) => {
                    const title = displaySessionTitle(row.title, tr);
                    const checked = candidate?.assigned === true || workers.includes(row.id);
                    const candidateReason = reasonForCandidate(candidate);
                    const rowBlocked =
                      !candidate?.assigned &&
                      ((!!candidateReason && !isWorkspaceResumeRefusal(candidateReason)) ||
                        !leadAvailable ||
                        paused ||
                        (!checked && remaining === 0));
                    const statusReason =
                      candidateReason === REMOTE_ERROR_CODES.devinWorkspaceUntrusted ||
                      candidateReason === REMOTE_ERROR_CODES.devinWorkspaceTrustUnverified
                        ? REMOTE_ERROR_CODES.workerNotControllable
                        : candidateReason;
                    const statusWord = statusReason
                      ? projectAgentReasonPhrase(locale, statusReason)
                      : null;
                    const detail = row.worktree ? worktreeLabel(row.worktree, tr) : null;
                    const candidateLoginAgent =
                      !candidate?.assigned && accountLogin.available
                        ? loginRefusalAgent(row.agent, candidateReason)
                        : undefined;
                    return (
                      <div key={row.id} className="flex items-center gap-2">
                        <Button
                          variant="ghost"
                          size="content"
                          className="min-w-0 flex-1 justify-start gap-2.5 rounded-md px-2 py-2 text-left font-normal aria-pressed:border-primary"
                          aria-label={title}
                          aria-pressed={checked}
                          disabled={
                            !candidate ||
                            busy ||
                            rowBlocked ||
                            removalBlocked ||
                            (candidate.assigned === true && (!actualLeadId || readFailed))
                          }
                          onClick={() => {
                            if (!candidate) return;
                            if (candidate.assigned) {
                              void remove(row.id, candidate, title);
                              return;
                            }
                            setSelected(
                              checked
                                ? workers.filter((id) => id !== row.id)
                                : [...workers, row.id],
                            );
                          }}
                        >
                          <AgentIcon agent={row.agent} compact />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate">{title}</span>
                            {detail && (
                              <span className="block truncate text-xs text-muted-foreground">
                                {detail}
                              </span>
                            )}
                          </span>
                          {statusWord && (
                            <span
                              data-candidate-status={candidateReason ?? undefined}
                              className="shrink-0 rounded-full border border-border/70 bg-muted/60 px-2 py-0.5 text-[11px] font-medium leading-4 text-muted-foreground"
                            >
                              {statusWord}
                            </span>
                          )}
                          {checked && <Check className="size-4 text-primary-text" aria-hidden />}
                        </Button>
                        {candidateLoginAgent && renderInlineLoginButton(candidateLoginAgent)}
                      </div>
                    );
                  })}
                </div>
              )}
              {(initialLoading || (leadAvailable && !paused)) && (
                <div className="mt-1 min-h-4 text-xs text-muted-foreground">
                  {options &&
                    leadAvailable &&
                    !paused &&
                    (options.remaining === 0
                      ? projectAgentReasonPhrase(locale, "worker-limit-reached")
                      : copy.remaining(remaining))}
                </div>
              )}
            </div>
          )}
          {activeTrustFeedback && (
            <p role="status" className="text-xs leading-5 text-muted-foreground">
              {activeTrustFeedback}
            </p>
          )}
          <DialogFooter>
            {(leadRecovery !== "none" || leadLoginRecovery) &&
              renderRecovery(leadRecovery, {
                targetLeadId: leadOwnerLeadId,
                trustTargetSessionId: leadTrustTargetId,
                loginReason: leadBlockingReason,
                loginAgentHint: session.agent,
              })}
            <Button ref={cancel} variant="outline" onClick={closeDialog} disabled={busy}>
              {tr("common.cancel")}
            </Button>
            <Button
              disabled={!workers.length || busy}
              onClick={() =>
                void change(
                  { operation: "lead-assign-workers", workers },
                  resumeCandidates
                    .filter(({ row }) => workers.includes(row.id))
                    .map(({ row }) => ({
                      id: row.id,
                      title: displaySessionTitle(row.title, tr),
                    })),
                )
              }
            >
              {copy.assign}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {accountLogin.dialog}
    </>
  );
}
