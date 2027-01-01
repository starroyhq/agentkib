import { PROJECT_AGENT_MAX_WORKERS, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { Lane, LanePolicy, Lead } from "../orchestration-registry";

/** A Lead can decide plain file and command approvals when authorized by the person. */
export const LEAD_APPROVALS = ["file-change", "command"] as const;
export type LeadApproval = (typeof LEAD_APPROVALS)[number];

export const LEAD_DEFAULTS = Object.freeze({
  maxLanes: PROJECT_AGENT_MAX_WORKERS,
  maxAutoTurns: 25,
  stallMinutes: 10,
});
export type LeadScope = {
  /** Workspaces new lanes may be created in; the lead's own one by default. */
  workspaceIds: string[];
  /** Codex permission presets a lane may be created with. */
  policies: LanePolicy[];
  maxLanes: number;
  /** Turns the lead may be started in a row without the user speaking (reports and its own). */
  maxAutoTurns: number;
  /** Minutes a running Worker may go without progress before it is reported as stalled. */
  stallMinutes?: number;
  /** Approvals the lead may decide for its lanes; none when absent, as in earlier records. */
  approvals?: LeadApproval[];
  /** Whether the lead may answer its lanes' question cards; no when absent. */
  answers?: boolean;
};

export function leadScopePolicy(scope: LeadScope) {
  return [
    [...new Set(scope.workspaceIds)].sort(),
    [...new Set(scope.policies)].sort(),
    scope.maxLanes,
    scope.maxAutoTurns,
    scope.stallMinutes ?? LEAD_DEFAULTS.stallMinutes,
    [...new Set(scope.approvals ?? [])].sort(),
    scope.answers === true,
  ];
}

// Compatibility: Persisted Workers can omit the Codex provider.
export function resumeLaneAgent(agent: Lane["agent"]) {
  return agent ?? "codex";
}

/** An exact assignment set, independent of presentation order or task status. */
export function leadResumeMembership(lanes: readonly unknown[]): string | undefined {
  const ids = new Set<string>();
  const sessions = new Set<string>();
  const identities: string[] = [];
  for (const value of lanes) {
    if (!value || typeof value !== "object") return;
    const { id, createdAt, sessionId, workspaceId, agent } = value as Partial<Lane>;
    if (
      typeof id !== "string" ||
      !id ||
      ids.has(id) ||
      typeof createdAt !== "string" ||
      !createdAt ||
      typeof sessionId !== "string" ||
      !sessionId ||
      sessions.has(sessionId) ||
      typeof workspaceId !== "string" ||
      !workspaceId ||
      (agent !== undefined && (typeof agent !== "string" || !agent))
    )
      return;
    ids.add(id);
    sessions.add(sessionId);
    identities.push(
      JSON.stringify([id, createdAt, sessionId, workspaceId, resumeLaneAgent(agent)]),
    );
  }
  return JSON.stringify(identities.sort());
}

/** Changes to durable authorization/strategy advance the pause generation even through an ABA. */
export function leadResumePolicy(
  lead: Pick<Lead, "scope" | "resumeOnMessage"> & { lanes: readonly unknown[] },
) {
  const { scope } = lead;
  if (!Array.isArray(lead.lanes)) return;
  const membership = leadResumeMembership(lead.lanes);
  if (
    membership === undefined ||
    !scope ||
    !Array.isArray(scope.workspaceIds) ||
    scope.workspaceIds.some((id) => typeof id !== "string" || !id) ||
    !Array.isArray(scope.policies) ||
    scope.policies.some((policy) => typeof policy !== "string") ||
    !Number.isSafeInteger(scope.maxLanes) ||
    !Number.isSafeInteger(scope.maxAutoTurns) ||
    (scope.stallMinutes !== undefined && !Number.isSafeInteger(scope.stallMinutes)) ||
    (scope.approvals !== undefined && !Array.isArray(scope.approvals)) ||
    (scope.answers !== undefined && typeof scope.answers !== "boolean")
  )
    return;
  return JSON.stringify([lead.resumeOnMessage === true, leadScopePolicy(scope), membership]);
}

export function defaultLeadScope(workspaceIds: string[]): LeadScope {
  return {
    workspaceIds,
    policies: [],
    maxLanes: PROJECT_AGENT_MAX_WORKERS,
    maxAutoTurns: LEAD_DEFAULTS.maxAutoTurns,
    stallMinutes: LEAD_DEFAULTS.stallMinutes,
    approvals: [],
    answers: false,
  };
}

export function effectiveLeadScope(
  lead: Lead,
  workspaceId: string | undefined,
  assigned: readonly Lane[],
): LeadScope {
  // Keep these response keys for older clients. The persisted values no longer grant authority.
  const workspaceIds = new Set(lead.lanes.concat(assigned).map((lane) => lane.workspaceId));
  if (workspaceId) workspaceIds.delete(workspaceId);
  return {
    ...defaultLeadScope([...(workspaceId ? [workspaceId] : []), ...workspaceIds]),
    maxAutoTurns: lead.scope.maxAutoTurns,
    stallMinutes: lead.scope.stallMinutes ?? LEAD_DEFAULTS.stallMinutes,
    approvals: lead.scope.approvals ?? [],
    answers: lead.scope.answers === true,
  };
}

export function requireLeadWorkspaces(
  scope: LeadScope,
  authorized: readonly string[] | undefined,
): void {
  if (authorized && scope.workspaceIds.some((id) => !authorized.includes(id)))
    throw new Error(REMOTE_ERROR_CODES.workspaceNotAuthorized);
}

/** Only delegation settings are writable. Older clients may still send the old scope keys. */
export function leadScope(base: LeadScope, given: Partial<LeadScope> | undefined): LeadScope {
  const approvals = given?.approvals === undefined ? (base.approvals ?? []) : given.approvals;
  const answers = given?.answers === undefined ? base.answers === true : given.answers;
  const maxAutoTurns = given?.maxAutoTurns ?? base.maxAutoTurns;
  const stallMinutes =
    given?.stallMinutes === undefined
      ? (base.stallMinutes ?? LEAD_DEFAULTS.stallMinutes)
      : given.stallMinutes;
  if (
    !Array.isArray(approvals) ||
    approvals.some((kind) => !(LEAD_APPROVALS as readonly string[]).includes(kind)) ||
    typeof answers !== "boolean" ||
    !Number.isSafeInteger(stallMinutes) ||
    stallMinutes < 3 ||
    stallMinutes > 120
  )
    throw new Error(REMOTE_ERROR_CODES.invalidLeadDelegation);
  if (!Number.isSafeInteger(maxAutoTurns) || maxAutoTurns < 1 || maxAutoTurns > 100)
    throw new Error(REMOTE_ERROR_CODES.invalidLeadTurnLimit);
  return {
    ...base,
    maxAutoTurns,
    stallMinutes,
    approvals: [...new Set<LeadApproval>(approvals)],
    answers,
  };
}
