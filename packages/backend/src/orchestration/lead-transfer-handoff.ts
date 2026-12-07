import {
  REMOTE_ERROR_CODES,
  REMOTE_PROJECT_AGENT_TRANSFER_CONTRACT,
  type ProjectAgentLeadTransferInput,
  type ProjectAgentLeadTransferResult,
} from "@agentkib/runtime-protocol";
import { PROJECT_AGENT_LOCAL_OWNER } from "../orchestration-request";
import type { Lead } from "../orchestration-registry";
import type { LeadTransferContext } from "./lead-transfer";

export type LeadTransferAuthority = {
  deviceId: string;
  allowedWorkspaces?: readonly string[];
  hasGrant(permission: "manage" | "send" | "organize"): boolean;
  assertCurrent(): void;
};

type LeadTransferTarget = {
  workspaceId: string;
  assertCurrent(): void;
  forkCutoffAt?: number;
};

export type LeadTransferHandoff = {
  authority: LeadTransferAuthority;
  sourceWorkspaceId: string;
  targetWorkspaceId: string;
  currentWorkspace(sessionId: string): string | undefined;
  probeTarget(): Promise<LeadTransferTarget>;
  readDeleteCapability?(): Promise<{ available: boolean; reason?: string } | undefined>;
};

export function assertLeadTransferAuthority(
  authority: LeadTransferAuthority,
  beforeDelete = false,
) {
  authority.assertCurrent();
  if (authority.deviceId === PROJECT_AGENT_LOCAL_OWNER) return;
  if (
    !authority.hasGrant("manage") ||
    !authority.hasGrant("send") ||
    (beforeDelete && !authority.hasGrant("organize"))
  )
    throw new Error(REMOTE_ERROR_CODES.sessionControlNotAllowed);
}

function requireWorkspaces(authority: LeadTransferAuthority, ids: readonly string[]) {
  if (authority.deviceId === PROJECT_AGENT_LOCAL_OWNER) return;
  const authorized = authority.allowedWorkspaces;
  if (!authorized || ids.some((id) => !authorized.includes(id)))
    throw new Error(REMOTE_ERROR_CODES.workspaceNotAuthorized);
}

/** Run after transport admission but before entering the host's move transaction. */
export async function prepareLeadTransferHandoff(
  request: ProjectAgentLeadTransferInput,
  options: LeadTransferHandoff & {
    currentLead(): Lead | null;
    transferredReceipt?(): {
      result: ProjectAgentLeadTransferResult;
      sourceWorkspaceId: string;
    } | null;
  },
): Promise<
  { replay: ProjectAgentLeadTransferResult } | { context: LeadTransferContext; cutoffAt?: number }
> {
  if (
    request.operation !== REMOTE_PROJECT_AGENT_TRANSFER_CONTRACT.operation ||
    request.sessionId === request.targetSessionId
  )
    throw new Error(REMOTE_ERROR_CODES.invalidLeadRequest);
  const { authority, sourceWorkspaceId, targetWorkspaceId } = options;
  const beforeDelete = options.readDeleteCapability !== undefined;
  assertLeadTransferAuthority(authority, beforeDelete);
  requireWorkspaces(authority, [targetWorkspaceId]);
  const previous = options.transferredReceipt?.();
  if (previous) {
    requireWorkspaces(authority, [previous.sourceWorkspaceId]);
    if (options.currentWorkspace(request.targetSessionId) !== targetWorkspaceId)
      throw new Error(REMOTE_ERROR_CODES.accessChanged);
    return { replay: previous.result };
  }
  const lead = options.currentLead();
  if (!lead) throw new Error(REMOTE_ERROR_CODES.leadUnavailable);
  if (
    lead.createdAt !== request.expectedLeadCreatedAt ||
    lead.revision !== request.expectedRevision
  )
    throw new Error(REMOTE_ERROR_CODES.staleState);
  const workspaces = [
    sourceWorkspaceId,
    targetWorkspaceId,
    ...lead.scope.workspaceIds,
    ...lead.lanes.map((lane) => lane.workspaceId),
  ];
  requireWorkspaces(authority, workspaces);
  if (options.readDeleteCapability) {
    const capability = await options.readDeleteCapability();
    if (!capability?.available) throw new Error(capability?.reason ?? "capability_unavailable");
  }
  const target = await options.probeTarget();
  const context: LeadTransferContext = {
    deviceId: authority.deviceId,
    sourceWorkspaceId,
    targetWorkspaceId,
    ...(authority.deviceId !== PROJECT_AGENT_LOCAL_OWNER && {
      authorizedWorkspaceIds: authority.allowedWorkspaces,
    }),
    assertCurrent() {
      assertLeadTransferAuthority(authority, beforeDelete);
      requireWorkspaces(authority, workspaces);
      if (
        options.currentWorkspace(request.sessionId) !== sourceWorkspaceId ||
        options.currentWorkspace(request.targetSessionId) !== targetWorkspaceId ||
        target.workspaceId !== targetWorkspaceId
      )
        throw new Error(REMOTE_ERROR_CODES.accessChanged);
      target.assertCurrent();
    },
  };
  context.assertCurrent();
  return { context, ...(target.forkCutoffAt !== undefined && { cutoffAt: target.forkCutoffAt }) };
}
