import type { Lead } from "../orchestration-registry";
import type { OrchestrationService } from "../orchestration-service";
import { workerLimit } from "../orchestration-worker-state";
import type { LaneHost } from "./lane-host";

const COLD_QUOTA_RECHECK_MS = 3 * 60_000;

export type LeadUsageHold = {
  resumeWhen: "native-reset" | "user" | "native-ready";
  needsUser: boolean;
  coldUntil?: number;
};

export function needsColdCodexProof(
  lanes: LaneHost,
  sessionId: string,
  hold: LeadUsageHold | undefined,
): boolean {
  return (
    hold?.coldUntil !== undefined || (!hold && lanes.coldLeadQuotaAvailable?.(sessionId) === true)
  );
}

export function retainColdQuotaPause(lead: Lead): true {
  lead.paused = true;
  lead.reason = "usage-limit";
  delete lead.resumeOnMessage;
  return true;
}

export async function recoverCodexLeadQuota(
  {
    lanes,
    registry,
    delegationChanged: changed,
  }: Pick<OrchestrationService, "lanes" | "registry" | "delegationChanged">,
  before: Lead,
  live: Record<string, unknown> | null,
  holds: Map<string, LeadUsageHold>,
) {
  const id = before.sessionId;
  const managed = live?.executionMode === "codex-managed";
  let hold = holds.get(id);
  const limit = managed ? workerLimit(live) : null;
  if (limit) {
    const needsUser = limit.continueAt === null && limit.manual !== null;
    if (!hold || hold.coldUntil !== undefined || hold.needsUser !== needsUser) {
      holds.set(id, { resumeWhen: needsUser ? "user" : "native-reset", needsUser });
      changed();
    }
    return false;
  }
  if (!hold && (managed || needsColdCodexProof(lanes, id, hold))) {
    hold = {
      resumeWhen: "native-reset",
      needsUser: false,
      coldUntil: Date.now() + COLD_QUOTA_RECHECK_MS,
    };
    holds.set(id, hold);
  }
  const deadline = hold?.coldUntil;
  const expired = () => {
    if (deadline === undefined || Date.now() < deadline) return false;
    if (hold && holds.get(id) === hold && !hold.needsUser) {
      holds.set(id, { ...hold, needsUser: true, resumeWhen: "user" });
      changed();
    }
    return true;
  };
  if (
    expired() ||
    !managed ||
    live.usageLimit !== null ||
    live.ownershipReason != null ||
    (live.sendEnabled !== true && live.stopEnabled !== true)
  )
    return false;
  if (!hold) return false;
  if (deadline === undefined) return true;
  const verified = await lanes.refreshWorkerUsageLimit?.(id, "cold-lead").catch(() => false);
  if (expired() || holds.get(id) !== hold || !verified) return false;
  const after = registry.get(id);
  return (
    after?.reason === "usage-limit" &&
    after.deviceId === before.deviceId &&
    after.createdAt === before.createdAt &&
    JSON.stringify(after.scope) === JSON.stringify(before.scope)
  );
}
