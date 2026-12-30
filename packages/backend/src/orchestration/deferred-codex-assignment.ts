import type { Lane, Lead } from "../orchestration-registry";
import type { DeferredCodexSendOwner } from "./worker-runtime-types";

export function findDeferredCodexAssignment(
  owner: DeferredCodexSendOwner,
  options: {
    closed: boolean;
    enabledLead: (leadId: string) => boolean;
    lead: (leadId: string) => Lead | null | undefined;
    inAssignedWorkspace: (lane: Lane) => boolean;
    isCodexLane: (lane: Lane) => boolean;
  },
): { lead: Lead; lane: Lane } | null {
  if (options.closed || !options.enabledLead(owner.leadId)) return null;
  const lead = options.lead(owner.leadId);
  const lane = lead?.lanes.find(
    (item) =>
      item.id === owner.laneId &&
      item.sessionId === owner.sessionId &&
      item.workspaceId === owner.workspaceId &&
      options.isCodexLane(item),
  );
  if (!lead || lead.deviceId !== owner.deviceId || !lane || !options.inAssignedWorkspace(lane))
    return null;
  return { lead, lane };
}
