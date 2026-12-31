import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ApiError,
  isProjectAgentResumeGuardVersion,
  REMOTE_CONTROL_OUTCOMES,
  parseProjectAgentResumeGuard,
  parseRemoteErrorCode,
  type ProjectAgentResumeGuard,
} from "@agentkib/web-client";
import type { ProjectAgentPanelClient } from "./project-agent-panel";

type ResumeClient = Pick<ProjectAgentPanelClient, "projectAgent" | "manageProjectAgent">;
type DelegationResumeIntent = "resume-if-paused" | "reauthorize-if-paused";
export type DelegationPauseEvidence = {
  intent: DelegationResumeIntent;
  guard?: ProjectAgentResumeGuard;
  requiresHostUpdate: boolean;
};

const inFlight = new WeakMap<ResumeClient, Set<string>>();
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
  return { intent, guard, requiresHostUpdate: !supportsResume };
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

export async function submitDelegationResume(dispatch: () => Promise<unknown>) {
  const unconfirmed = () => new ApiError(502, "control-outcome-unconfirmed", "unknown");
  let result: Record<string, unknown> | undefined;
  try {
    result = object(await dispatch());
  } catch (error) {
    if (error instanceof ApiError) {
      if (error.status < 500 || error.controlOutcome) throw error;
    } else if (error instanceof Error && parseRemoteErrorCode(error.message)) {
      throw error;
    }
    throw unconfirmed();
  }
  if (typeof result?.error === "string") throw new Error(result.error);
  if (
    result?.resumeOutcome !== "applied" ||
    result.controlOutcome === REMOTE_CONTROL_OUTCOMES.unknown
  )
    throw unconfirmed();
}

/** The guard shown with the button survives preflight unchanged. A fresh read can only veto it. */
export function useDelegationResume({
  client,
  sessionId,
  scope,
  allowed,
  hostSupportsResume,
  evidence,
  readForDisplay = false,
}: {
  client: ResumeClient;
  sessionId: string;
  scope: string | object;
  allowed: boolean;
  hostSupportsResume: boolean;
  evidence?: DelegationPauseEvidence;
  readForDisplay?: boolean;
}) {
  const visit = useMemo(
    () => ({ client, sessionId, scope, allowed, hostSupportsResume, readForDisplay }),
    [client, sessionId, scope, allowed, hostSupportsResume, readForDisplay],
  );
  const [read, setRead] = useState<{ visit: typeof visit; evidence?: DelegationPauseEvidence }>();
  const [readRevision, refreshEvidence] = useState(0);
  const observed = readForDisplay ? (read?.visit === visit ? read.evidence : undefined) : evidence;
  const intent = observed?.intent;
  const pauseId = observed?.guard?.pauseId;
  const context = observed?.guard?.context;
  const requiresHostUpdate = !hostSupportsResume || observed?.requiresHostUpdate === true;
  const grant = useMemo(() => {
    if (
      !allowed ||
      requiresHostUpdate ||
      !intent ||
      !pauseId ||
      !context ||
      (readForDisplay && intent !== "resume-if-paused")
    )
      return;
    return { intent, guard: { version: 1 as const, pauseId, context }, requiresHostUpdate: false };
  }, [visit, allowed, intent, pauseId, context, readForDisplay, requiresHostUpdate]);
  const [retired, retire] = useState<typeof grant>();
  const canSubmit = !!grant && retired !== grant;
  const active = useRef<typeof grant>(undefined);
  useLayoutEffect(() => {
    active.current = canSubmit ? grant : undefined;
    return () => {
      active.current = undefined;
    };
  }, [grant, canSubmit]);

  useEffect(() => {
    if (!readForDisplay || !allowed || !sessionId) return;
    let current = true;
    void client.projectAgent(sessionId).then(
      (status) => {
        if (current) setRead({ visit, evidence: readDelegationPause(status, sessionId) });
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
    const pending = inFlight.get(client) ?? new Set<string>();
    if (!grant || active.current !== grant || pending.has(sessionId))
      return { outcome: "superseded" } as const;
    inFlight.set(client, pending);
    pending.add(sessionId);
    const retireClick = () => {
      active.current = undefined;
      retire(grant);
    };
    try {
      const status = await client.projectAgent(sessionId);
      if (active.current !== grant) return { outcome: "superseded" } as const;
      const current = readDelegationPause(status, sessionId);
      if (!sameDelegationPause(grant, current)) {
        retireClick();
        if (readForDisplay) setRead({ visit, evidence: current });
        return { outcome: "changed", status } as const;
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
        return { outcome: "submitted" } as const;
      } finally {
        if (active.current === grant) {
          retireClick();
          if (readForDisplay) refreshEvidence((revision) => revision + 1);
        }
      }
    } finally {
      pending.delete(sessionId);
    }
  }
  const key = grant ? `${grant.guard.pauseId}:${grant.guard.context}` : undefined;
  return {
    canSubmit,
    intent,
    key,
    requiresHostUpdate: allowed && requiresHostUpdate,
    resume,
  };
}
