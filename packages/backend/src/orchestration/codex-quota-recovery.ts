import type { Lead, LeadRegistry } from "../orchestration-registry";
import type { LaneHost } from "./lane-host";

/** The only case with no in-memory hold is a cold or missing provider record. */
export async function verifyColdCodexQuota(lanes: LaneHost, registry: LeadRegistry, before: Lead) {
  const id = before.sessionId;
  if (!(await lanes.refreshWorkerUsageLimit?.(id, "cold-lead").catch(() => false))) return false;
  const after = registry.get(id);
  return (
    after?.reason === "usage-limit" &&
    after.deviceId === before.deviceId &&
    after.createdAt === before.createdAt &&
    JSON.stringify(after.scope) === JSON.stringify(before.scope)
  );
}
