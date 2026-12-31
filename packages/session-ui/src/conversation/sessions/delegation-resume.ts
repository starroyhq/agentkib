import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  ApiError,
  isProjectAgentResumeGuardVersion,
  REMOTE_CONTROL_OUTCOMES,
  REMOTE_ERROR_CODES as codes,
  parseProjectAgentResumeGuard,
  parseRemoteErrorCode,
  type ProjectAgentResumeGuard,
} from "@agentkib/web-client";
import type { ProjectAgentPanelClient } from "./project-agent-panel";
import { delegationDisplayKey, readDelegationDisplay } from "./delegation-resume-display";
import {
  acceptsDelegationClick,
  delegationAttemptTarget,
  mayAttemptDelegation,
  publishDelegationAttempt,
  type DelegationAttempt,
} from "./delegation-resume-lifecycle";

type ResumeClient = Pick<ProjectAgentPanelClient, "projectAgent" | "manageProjectAgent">;
type DelegationResumeIntent = "resume-if-paused" | "reauthorize-if-paused";
export type DelegationPauseEvidence = {
  intent: DelegationResumeIntent;
  guard?: ProjectAgentResumeGuard;
  requiresHostUpdate: boolean;
  readId: number;
  status: unknown;
};

let readsStarted = 0;
let displays = 0;
let attempts = 0;

export function beginDelegationStatusRead(): number {
  return ++readsStarted;
}
const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

export function supportsDelegationResume(kind: "desktop" | "web", pairedVersion: unknown) {
  return kind === "desktop" || isProjectAgentResumeGuardVersion(pairedVersion);
}

export function readDelegationPause(
  status: unknown,
  sessionId: string,
  readId = 0,
): DelegationPauseEvidence | undefined {
  const overview = object(status);
  const lead = object(overview?.lead);
  if (
    !lead ||
    overview?.capable === false ||
    lead.sessionId !== sessionId ||
    lead.paused !== true ||
    lead.recovering === true ||
    lead.requiresReconcile === true
  )
    return;
  const intent =
    lead.reason === "user-paused"
      ? "resume-if-paused"
      : lead.reason === "authorization-changed"
        ? "reauthorize-if-paused"
        : undefined;
  if (!intent) return;
  // Compatibility: Older hosts omit protected delegation resume support.
  const supportsResume = isProjectAgentResumeGuardVersion(overview?.resumeGuardVersion);
  const guard = supportsResume ? parseProjectAgentResumeGuard(lead.resumeGuard) : undefined;
  return { intent, guard, requiresHostUpdate: !supportsResume, readId, status };
}

export function sameDelegationPause(
  expected: DelegationPauseEvidence | undefined,
  current: DelegationPauseEvidence | undefined,
): boolean {
  return !!(
    expected?.guard &&
    current?.guard &&
    expected.intent === current.intent &&
    expected.guard.pauseId === current.guard.pauseId &&
    expected.guard.context === current.guard.context
  );
}

const writeRefusals = new Set<string>([
  codes.staleState,
  codes.accessChanged,
  codes.accessEnded,
  codes.permissionDenied,
  codes.workspaceNotAuthorized,
  codes.capabilityUnavailable,
  codes.invalidInput,
]);

function delegationRefusal(error: unknown): string | undefined {
  if (error instanceof ApiError && error.controlOutcome === REMOTE_CONTROL_OUTCOMES.unknown) return;
  const code =
    error instanceof ApiError ? error.code : error instanceof Error ? error.message : undefined;
  if (!code || !parseRemoteErrorCode(code)) return;
  if (error instanceof ApiError && error.controlOutcome === REMOTE_CONTROL_OUTCOMES.notDispatched)
    return code;
  // These refusals are emitted by the dedicated guarded endpoint before dispatch or after
  // confirmed rollback. A generic HTTP conflict, held result, or transport failure is ambiguous.
  return writeRefusals.has(code) && (!(error instanceof ApiError) || error.status < 500)
    ? code
    : undefined;
}

export async function submitDelegationResume(dispatch: () => Promise<unknown>) {
  const unconfirmed = () => new ApiError(502, codes.controlOutcomeUnconfirmed, "unknown");
  let result: Record<string, unknown> | undefined;
  try {
    result = object(await dispatch());
  } catch (error) {
    if (delegationRefusal(error)) throw error;
    throw unconfirmed();
  }
  if (result?.controlOutcome === REMOTE_CONTROL_OUTCOMES.unknown) throw unconfirmed();
  if (typeof result?.error === "string") {
    const refusal = new Error(result.error);
    if (result.resumeOutcome !== undefined || !delegationRefusal(refusal)) throw unconfirmed();
    throw refusal;
  }
  if (
    result?.resumeOutcome !== "applied" ||
    result.controlOutcome === REMOTE_CONTROL_OUTCOMES.notDispatched ||
    (result.pauseScope !== undefined && result.pauseScope !== "lead")
  )
    throw unconfirmed();
}

/** One visible pause and an explicit click are required even after a confirmed rollback. */
export function useDelegationResume({
  client,
  sessionId,
  scope,
  allowed,
  hostSupportsResume,
  evidence,
  readForDisplay = false,
  displayReady,
  validateDisplay,
}: {
  client?: ResumeClient;
  sessionId: string;
  scope: string | object;
  allowed: boolean;
  hostSupportsResume: boolean;
  evidence?: DelegationPauseEvidence;
  readForDisplay?: boolean;
  displayReady?: boolean;
  validateDisplay?: (status: unknown) => boolean;
}) {
  const visit = useMemo(
    () => ({ client, sessionId, scope, allowed, hostSupportsResume, readForDisplay }),
    [client, sessionId, scope, allowed, hostSupportsResume, readForDisplay],
  );
  const [read, setRead] = useState<{
    visit: typeof visit;
    evidence?: DelegationPauseEvidence;
    status?: unknown;
  }>();
  const [readRevision, refreshEvidence] = useState(0);
  const observed = readForDisplay ? (read?.visit === visit ? read.evidence : undefined) : evidence;
  const displayStatus = readForDisplay && read?.visit === visit ? read.status : observed?.status;
  const intent = observed?.intent;
  const guard = observed?.guard;
  const requiresHostUpdate = !hostSupportsResume || observed?.requiresHostUpdate === true;
  const verifyDisplay = displayReady !== undefined || validateDisplay !== undefined;
  const display =
    verifyDisplay && observed
      ? delegationDisplayKey(readDelegationDisplay(observed.status, sessionId))
      : undefined;
  const grant =
    allowed &&
    !requiresHostUpdate &&
    observed &&
    guard &&
    displayReady !== false &&
    (!verifyDisplay || (display !== undefined && (validateDisplay?.(observed.status) ?? true))) &&
    (!readForDisplay || intent === "resume-if-paused")
      ? { ...observed, guard }
      : undefined;
  const key = grant ? JSON.stringify([guard, display]) : undefined;
  const target = useMemo(
    () => (client && sessionId ? delegationAttemptTarget(client, sessionId) : undefined),
    [client, sessionId],
  );
  const previous = useSyncExternalStore(
    (listener) => {
      target?.listeners.add(listener);
      return () => target?.listeners.delete(listener);
    },
    () => target?.previous,
    () => undefined,
  );
  const canSubmit =
    !!(target && grant && key) &&
    mayAttemptDelegation(previous, { key, readId: grant.readId, pauseId: grant.guard.pauseId });
  const active = useRef<
    { visit: typeof visit; key: string; intent: DelegationResumeIntent; id: number } | undefined
  >(undefined);
  const mountedVisit = useRef<typeof visit | undefined>(undefined);
  useLayoutEffect(() => {
    if (!key || !intent) active.current = undefined;
    else if (
      active.current?.visit !== visit ||
      active.current.key !== key ||
      active.current.intent !== intent
    )
      active.current = { visit, key, intent, id: ++displays };
  }, [visit, key, intent]);
  useLayoutEffect(() => {
    mountedVisit.current = visit;
    return () => {
      active.current = undefined;
      mountedVisit.current = undefined;
    };
  }, [visit]);

  useEffect(() => {
    if (!client || !readForDisplay || !allowed || !sessionId) return;
    let current = true;
    const readId = beginDelegationStatusRead();
    void client.projectAgent(sessionId).then(
      (status) => {
        if (current)
          setRead({ visit, status, evidence: readDelegationPause(status, sessionId, readId) });
      },
      () => {
        if (current) setRead({ visit });
      },
    );
    return () => {
      current = false;
    };
  }, [visit, allowed, client, readForDisplay, sessionId, readRevision]);

  async function resume() {
    const shown = active.current;
    if (!client || !target || !grant || !key || !shown) return { outcome: "superseded" } as const;
    if (
      !acceptsDelegationClick(
        shown.visit === visit,
        shown.intent === grant.intent,
        shown.key === key,
        !requiresHostUpdate,
        mayAttemptDelegation(target.previous, {
          key,
          readId: grant.readId,
          pauseId: grant.guard.pauseId,
        }),
      )
    )
      return { outcome: "superseded" } as const;

    const previous = target.previous;
    const attempt = ++attempts;
    publishDelegationAttempt(target, { phase: "in-flight", id: attempt });
    const conclude = (next?: DelegationAttempt) => {
      if (target.previous?.phase === "in-flight" && target.previous.id === attempt)
        publishDelegationAttempt(target, next);
    };
    const reject = (retrySame: boolean) =>
      conclude({ phase: "rejected", after: readsStarted, key, retrySame });
    try {
      const readId = beginDelegationStatusRead();
      let status: unknown;
      try {
        status = await client.projectAgent(sessionId);
      } catch (error) {
        const refusal = delegationRefusal(error);
        reject(!refusal || refusal === codes.staleState);
        throw error;
      }
      if (active.current?.id !== shown.id) {
        conclude(previous);
        return { outcome: "superseded" } as const;
      }
      const current = readDelegationPause(status, sessionId, readId);
      if (
        !sameDelegationPause(grant, current) ||
        (verifyDisplay &&
          (delegationDisplayKey(readDelegationDisplay(status, sessionId)) !== display ||
            validateDisplay?.(status) === false))
      ) {
        const lead = object(object(status)?.lead);
        const observedChange =
          current?.guard !== undefined ||
          (current !== undefined && current.intent !== grant.intent) ||
          (lead?.sessionId === sessionId && lead.paused === false);
        reject(!observedChange);
        return { outcome: "changed", status, readId } as const;
      }
      try {
        await submitDelegationResume(() =>
          client.manageProjectAgent({
            sessionId,
            operation: grant.intent,
            expectedPauseId: grant.guard.pauseId,
            expectedContext: grant.guard.context,
          }),
        );
        conclude({ phase: "applied", after: readsStarted, pauseId: grant.guard.pauseId });
        return { outcome: "submitted" } as const;
      } catch (error) {
        const refusal = delegationRefusal(error);
        if (refusal) reject(refusal === codes.staleState);
        else conclude({ phase: "unknown", after: readsStarted, pauseId: grant.guard.pauseId });
        throw error;
      }
    } finally {
      if (readForDisplay && mountedVisit.current === visit)
        refreshEvidence((revision) => revision + 1);
    }
  }
  return {
    canSubmit,
    intent,
    key,
    requiresHostUpdate: allowed && requiresHostUpdate,
    displayStatus,
    outcomeUnknown:
      previous?.phase === "unknown" &&
      (!guard || (observed?.readId ?? 0) <= previous.after || guard.pauseId === previous.pauseId),
    resume,
  };
}
