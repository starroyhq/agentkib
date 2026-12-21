import {
  assignmentProjectKeys,
  PROJECT_AGENT_MAX_WORKERS,
  sessionProviderDeclaration,
} from "@agentkib/runtime-protocol";
import { sortSessions } from "@agentkib/session-catalog";
import { isWorkspaceResumeRefusal, sessionProviderControlsDisabled } from "@agentkib/session-ui";
import type { Access } from "@agentkib/web-client";
import type { ConversationSessionSummary, WorkspaceSummary } from "@/core/types";

export type DrawerProviderAccess =
  | (Pick<Access, "disabledSessionProviders"> &
      Partial<Pick<Access, "bootId" | "status" | "device">>)
  | null
  | undefined;

/** Distinct MIME types isolate Worker Drawer drag-and-drop from sidebar reordering. */
export const WORKER_ASSIGN_MIME = "application/x-agentkib-worker-assign";
export const WORKER_REMOVE_MIME = "application/x-agentkib-worker-remove";

export type WorkerDrawerDragPayload =
  | { kind: "assign"; session: ConversationSessionSummary; groupId: string }
  | { kind: "remove"; leadId: string; worker: ConversationSessionSummary };

export type HostSessionProjectAgent = {
  sessionId: string;
  lead?: boolean;
  worker?: boolean;
  providerDisabled?: boolean;
  leadCapable?: boolean;
  leadUnavailableReason?: string | null;
};

export function extractHostLeadEligibility(value: unknown): {
  leadCapable?: boolean;
  leadUnavailableReason?: string | null;
} {
  if (!value || typeof value !== "object") return {};
  const record = value as {
    capable?: unknown;
    reason?: unknown;
    eligibility?: { availability?: { available?: unknown; reason?: unknown } };
  };
  const availability = record.eligibility?.availability;
  if (availability && typeof availability.available === "boolean") {
    return {
      leadCapable: availability.available,
      leadUnavailableReason: availability.available
        ? null
        : typeof availability.reason === "string"
          ? availability.reason
          : "lead-not-controllable",
    };
  }
  if (typeof record.capable === "boolean") {
    return {
      leadCapable: record.capable,
      leadUnavailableReason: record.capable
        ? null
        : typeof record.reason === "string"
          ? record.reason
          : "lead-not-controllable",
    };
  }
  return {};
}

export type WorkerDrawerModel =
  | { kind: "hidden" }
  | { kind: "disabled"; session: ConversationSessionSummary }
  | {
      kind: "lead" | "worker-team" | "candidate";
      ownerLead: ConversationSessionSummary;
      selectedWorker?: ConversationSessionSummary;
      workers: ConversationSessionSummary[];
      readOnly: boolean;
      providerDisabled: boolean;
      canAssign: boolean;
      canOpenAssign: boolean;
      canOpenSettings: boolean;
      isAtCap: boolean;
      isPaused: boolean;
    };

export function matchesSessionOrAlias(
  session: ConversationSessionSummary,
  targetId: string,
): boolean {
  return session.id === targetId || session.indexedSessionIds?.includes(targetId) === true;
}

export function resolveLeadWorkers(
  lead: ConversationSessionSummary,
  sessions: readonly ConversationSessionSummary[],
): ConversationSessionSummary[] {
  const leadIds = new Set([lead.id, ...(lead.indexedSessionIds ?? [])]);
  return sessions.filter(
    (candidate) =>
      candidate.orchestration?.role === "worker" && leadIds.has(candidate.orchestration.leadId),
  );
}

/**
 * Resolve host-projected `projectAgent.lead` without judging host platform in the renderer.
 * Priority: catalog row projection -> active host capability projection -> static registration.
 */
export function resolveHostProjectAgentLead(
  session: ConversationSessionSummary,
  activeCapabilities?: HostSessionProjectAgent,
): boolean {
  if (session.projectAgent !== undefined) return session.projectAgent.lead === true;
  if (activeCapabilities?.sessionId === session.id && activeCapabilities.lead !== undefined) {
    return activeCapabilities.lead === true;
  }
  return sessionProviderDeclaration(session.agent)?.projectAgent?.lead === true;
}

export function resolveHostProjectAgentWorker(session: ConversationSessionSummary): boolean {
  if (session.projectAgent !== undefined) return session.projectAgent.worker === true;
  return sessionProviderDeclaration(session.agent)?.projectAgent?.worker === true;
}

export function leadSupportsWorkerDrawer(
  session: ConversationSessionSummary,
  activeCapabilities?: HostSessionProjectAgent,
): boolean {
  return (
    session.orchestration?.role === "lead" &&
    resolveHostProjectAgentLead(session, activeCapabilities)
  );
}

/** Explicit user "Mark as unread" writes a threadStart cursor in both agentkib and Codex native read state. */
export function isManualUnreadSession(session: ConversationSessionSummary): boolean {
  return (
    session.readState?.status === "unread" && session.readState.firstUnread?.type === "threadStart"
  );
}

/**
 * Collect Worker session IDs belonging to same-group Leads that currently support the bottom drawer.
 * Built from full workspace groups (before `unreadOnly` filtering) so reading a Lead never leaks
 * its automatic unread Workers back into the upper unread list (P29 ③), while Row E Leads without
 * a drawer keep their Workers visible in the upper project list (P29 ②).
 */
export function collectDrawerManagedWorkerIds(
  groups: readonly { sessions: readonly ConversationSessionSummary[] }[],
  activeCapabilities?: HostSessionProjectAgent,
): Set<string> {
  const hiddenWorkers = new Set<string>();
  for (const group of groups) {
    const leadIds = new Set<string>();
    for (const session of group.sessions) {
      if (!leadSupportsWorkerDrawer(session, activeCapabilities)) continue;
      leadIds.add(session.id);
      for (const alias of session.indexedSessionIds ?? []) {
        leadIds.add(alias);
      }
    }
    if (leadIds.size === 0) continue;
    for (const session of group.sessions) {
      if (session.orchestration?.role === "worker" && leadIds.has(session.orchestration.leadId)) {
        hiddenWorkers.add(session.id);
      }
    }
  }
  return hiddenWorkers;
}

export function isWorkerHiddenInUpperDirectory(
  session: ConversationSessionSummary,
  drawerManagedWorkerIds: ReadonlySet<string>,
  unreadOnly: boolean,
): boolean {
  if (!drawerManagedWorkerIds.has(session.id)) return false;
  if (unreadOnly && isManualUnreadSession(session)) return false;
  return true;
}

export function isDrawerProviderDisabled(
  access: DrawerProviderAccess,
  session: Pick<ConversationSessionSummary, "id" | "agent">,
  activeCapabilities?: HostSessionProjectAgent,
): boolean {
  return (
    sessionProviderControlsDisabled(access, session.agent) ||
    (activeCapabilities?.sessionId === session.id && activeCapabilities.providerDisabled === true)
  );
}

export function resolveWorkerDrawerModel({
  selected,
  sessions,
  access,
  activeCapabilities,
}: {
  selected: ConversationSessionSummary | undefined;
  sessions: readonly ConversationSessionSummary[];
  access?: DrawerProviderAccess;
  activeCapabilities?: HostSessionProjectAgent;
}): WorkerDrawerModel {
  if (!selected) return { kind: "hidden" };

  // Row B: selected session is a Worker -> follow its owner Lead team.
  if (selected.orchestration?.role === "worker") {
    const ownerLead = sessions.find((candidate) =>
      matchesSessionOrAlias(
        candidate,
        selected.orchestration!.role === "worker" ? selected.orchestration!.leadId : "",
      ),
    );
    if (!ownerLead) {
      return resolveHostProjectAgentLead(selected, activeCapabilities)
        ? { kind: "disabled", session: selected }
        : { kind: "hidden" };
    }
    const leadHostSupported = resolveHostProjectAgentLead(ownerLead, activeCapabilities);
    if (!leadHostSupported) return { kind: "hidden" };
    const workers = sortSessions(resolveLeadWorkers(ownerLead, sessions));
    const readOnly = Boolean(ownerLead.remote);
    const isPaused = ownerLead.orchestration?.role === "lead" && ownerLead.orchestration.paused;
    const isAtCap = workers.length >= PROJECT_AGENT_MAX_WORKERS;
    const providerDisabled = isDrawerProviderDisabled(access, ownerLead, activeCapabilities);
    const canOpenAssign =
      !readOnly &&
      !providerDisabled &&
      !ownerLead.archived &&
      ownerLead.availability === "readable";
    const canAssign = canOpenAssign && !isAtCap && !isPaused;
    return {
      kind: "worker-team",
      ownerLead,
      selectedWorker: selected,
      workers,
      readOnly,
      providerDisabled,
      canAssign,
      canOpenAssign,
      canOpenSettings: !readOnly,
      isAtCap,
      isPaused,
    };
  }

  const hostLeadSupported = resolveHostProjectAgentLead(selected, activeCapabilities);
  // Row E: host projects projectAgent.lead === false -> hide drawer (U140).
  if (!hostLeadSupported) return { kind: "hidden" };

  // Row A: selected session is already a Project Agent (Lead).
  if (selected.orchestration?.role === "lead") {
    const workers = sortSessions(resolveLeadWorkers(selected, sessions));
    const readOnly = Boolean(selected.remote);
    const isPaused = selected.orchestration.paused;
    const isAtCap = workers.length >= PROJECT_AGENT_MAX_WORKERS;
    const providerDisabled = isDrawerProviderDisabled(access, selected, activeCapabilities);
    const canOpenAssign =
      !readOnly && !providerDisabled && !selected.archived && selected.availability === "readable";
    const canAssign = canOpenAssign && !isAtCap && !isPaused;
    return {
      kind: "lead",
      ownerLead: selected,
      workers,
      readOnly,
      providerDisabled,
      canAssign,
      canOpenAssign,
      canOpenSettings: !readOnly,
      isAtCap,
      isPaused,
    };
  }

  // Row D: host projects lead === true, but session is temporarily ineligible -> disabled Worker (0) (U16).
  const providerDisabled = isDrawerProviderDisabled(access, selected, activeCapabilities);
  const hostLeadRejected =
    activeCapabilities?.sessionId === selected.id &&
    activeCapabilities.leadCapable === false &&
    !isWorkspaceResumeRefusal(activeCapabilities.leadUnavailableReason);
  const temporarilyIneligible =
    Boolean(selected.remote) ||
    selected.archived ||
    selected.sidechain ||
    selected.availability !== "readable" ||
    selected.origin === "execution" ||
    selected.origin === "auxiliary" ||
    providerDisabled ||
    hostLeadRejected ||
    selected.continuation?.status === "unsupported";
  if (temporarilyIneligible) {
    return { kind: "disabled", session: selected };
  }

  // Row C: standalone eligible candidate session -> Worker (0), gear hidden (U140).
  return {
    kind: "candidate",
    ownerLead: selected,
    workers: [],
    readOnly: false,
    providerDisabled: false,
    canAssign: true,
    canOpenAssign: true,
    canOpenSettings: false,
    isAtCap: false,
    isPaused: false,
  };
}

/**
 * Local synchronous pre-validation before issuing `lead-assignment-options`.
 * Enforces cross-project isolation (D-3), role boundaries (D-7), 32-worker cap (T6), and U16 blocks.
 */
export function canLocallyAssignToDrawer({
  dragged,
  draggedGroupId,
  model,
  sessions,
  workspaces,
  access,
  targetGroupId,
}: {
  dragged: ConversationSessionSummary;
  draggedGroupId: string;
  model: WorkerDrawerModel;
  sessions: readonly ConversationSessionSummary[];
  workspaces: readonly WorkspaceSummary[];
  access?: DrawerProviderAccess;
  targetGroupId?: string;
}): boolean {
  if (model.kind === "hidden" || model.kind === "disabled") return false;
  if (!model.canAssign || model.readOnly || model.isPaused || model.isAtCap) return false;
  const targetLead = model.ownerLead;
  if (matchesSessionOrAlias(targetLead, dragged.id)) return false;
  if (dragged.remote || dragged.archived || dragged.sidechain) return false;
  if (dragged.availability !== "readable") return false;
  if (dragged.origin === "execution" || dragged.origin === "auxiliary") return false;
  if (sessionProviderControlsDisabled(access, dragged.agent)) return false;
  if (!resolveHostProjectAgentWorker(dragged)) return false;
  if (dragged.orchestration?.role === "lead" || dragged.orchestration?.role === "worker") {
    return false;
  }

  // Cross-project guard using the canonical shared runtime-protocol key.
  const projectKeys = assignmentProjectKeys(sessions, workspaces);
  const leadKey = projectKeys.get(targetLead.id);
  const draggedKey = projectKeys.get(dragged.id);
  if (leadKey && draggedKey) {
    if (leadKey !== draggedKey) return false;
  } else if (targetGroupId && draggedGroupId !== targetGroupId) {
    return false;
  } else if (targetLead.workspace_id !== dragged.workspace_id) {
    return false;
  }

  return true;
}
