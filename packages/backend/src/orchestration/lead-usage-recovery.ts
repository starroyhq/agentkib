import type { LaneHost } from "./lane-host";
import { workerLimit } from "../orchestration-worker-state";
import { addLeadRecord, type Lead, type LeadRegistry } from "../orchestration-registry";
import type { LeadUsageState } from "../usage-limit";
import { clearLeadAutoTurns } from "./lead-auto-turns";

type Hold = { resumeWhen: "native-reset" | "user" | "native-ready"; needsUser: boolean };

export function followerUsageRecovery(
  live: Record<string, unknown> | null,
  resumeWhen: Hold["resumeWhen"] | undefined,
): "waiting" | "manual" | "ready" | undefined {
  const available = live?.status !== "unsupported" && live?.status !== "outcome-unknown";
  if (live?.executionMode === "dsh-follower") {
    return available &&
      (live.sendEnabled === true || live.queueEnabled === true) &&
      (live.usageLimit === null || resumeWhen === "native-ready")
      ? resumeWhen === "native-ready"
        ? "manual"
        : "ready"
      : "waiting";
  }
  if (
    live?.executionMode === "claude-follower" &&
    available &&
    live.terminalSend === true &&
    live.leadReportsPaused === false
  )
    return "ready";
}

export function providerLeadUsageLimited(
  evidence: LeadUsageState | undefined,
  reason: string | null,
) {
  return (
    evidence !== undefined &&
    evidence !== "cleared" &&
    (evidence !== "unrestricted" || reason === "usage-limit")
  );
}

/** An explicit delegation resume accepts responsibility without clearing a provider quota hold. */
export function reopenLeadDelegation(lead: Lead, deviceId: string, limited: boolean): void {
  lead.paused = limited;
  lead.reason = limited ? "usage-limit" : null;
  delete lead.resumeOnMessage;
  clearLeadAutoTurns(lead);
  lead.deviceId = deviceId;
  addLeadRecord(lead, "resume", null, null, "resumed");
}

export function codexUsageRecovery(
  live: Record<string, unknown> | null,
  hold: Hold | undefined,
  limited: () => unknown,
): Hold | "clear" | undefined {
  if (live?.executionMode !== "codex-managed") return;
  const limit = workerLimit(live);
  if (limit) {
    const needsUser = limit.continueAt === null && limit.manual !== null;
    if (!hold || hold.needsUser !== needsUser)
      return { needsUser, resumeWhen: needsUser ? "user" : "native-reset" };
    return;
  }
  // An unavailable projection can omit the limit without clearing it.
  if (
    hold &&
    live.usageLimit === null &&
    live.ownershipReason == null &&
    (live.sendEnabled === true || live.stopEnabled === true) &&
    !limited()
  )
    return "clear";
}

export function syncProviderLeadUsage(
  evidence: LeadUsageState | undefined,
  id: string,
  options: {
    registry: LeadRegistry;
    holds: Map<string, Hold>;
    pause(): void;
    sort(lead: Lead): void;
    notify(): void;
    wake(): void;
  },
): boolean {
  if (evidence === undefined) return false;
  const lead = options.registry.get(id);
  if (!lead) return true;
  if (evidence === "cleared") {
    const previous = options.holds.delete(id);
    const paused = lead.reason === "usage-limit";
    if (paused) {
      options.registry.update(id, (lead) => {
        options.sort(lead);
        for (const report of lead.reportDeliveries ?? [])
          if (report.failure?.code === "usage-limit") delete report.retryAt;
        lead.paused = false;
        lead.reason = null;
        addLeadRecord(lead, "resume", null, null, "usage-limit-reset");
      });
    }
    if (paused || previous) {
      options.notify();
      options.wake();
    }
    return true;
  }
  if (!providerLeadUsageLimited(evidence, lead.reason)) return true;
  const previous = options.holds.get(id);
  const needsUser = evidence === "manual" || evidence === "unrestricted";
  if (!lead.paused) options.pause();
  if (!previous || previous.needsUser !== needsUser || !lead.paused) {
    options.holds.set(id, { resumeWhen: "native-reset", needsUser });
    options.notify();
  }
  return true;
}

export async function scanProviderLeadUsage(
  lanes: LaneHost,
  registry: LeadRegistry,
  sync: (id: string) => void,
) {
  await Promise.resolve();
  await lanes.loadLeadUsage?.();
  for (const lead of registry.list()) sync(lead.sessionId);
}
