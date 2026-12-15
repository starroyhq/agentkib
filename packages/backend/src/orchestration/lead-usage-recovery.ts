import type { LaneHost } from "./lane-host";
import { workerLimit } from "../orchestration-worker-state";
import { addLeadRecord, type Lead, type LeadRegistry } from "../orchestration-registry";
import type { LeadUsageState } from "../usage-limit";
import { queueHeldReports, type ReportPart } from "../report-delivery";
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

type UsageRelease = {
  generation: string;
  deviceId: string;
  done?: Promise<void>;
};

/** A Provider can lift its native hold before the host has caught up with Worker history. */
export class ProviderLeadUsageReleases {
  #releases = new Map<string, UsageRelease>();

  blocksReports(id: string): boolean {
    return this.#releases.has(id);
  }

  pending(id: string): Promise<void> | undefined {
    return this.#releases.get(id)?.done;
  }

  cancel(id: string): void {
    this.#releases.delete(id);
  }

  afterCatchUp(
    { sessionId: id, createdAt: generation, deviceId }: Lead,
    scan: () => Promise<void>,
    cleared: () => boolean,
    finish: (binding: UsageRelease) => void,
  ) {
    let current = this.#releases.get(id);
    if (current?.generation !== generation || current.deviceId !== deviceId) {
      current = { generation, deviceId };
      this.#releases.set(id, current);
    }
    const release = current;
    release.done ??= Promise.resolve()
      .then(scan)
      .then(() => {
        if (this.#releases.get(id) !== release || !cleared()) return;
        finish(release);
      })
      .catch(() => undefined)
      .finally(() => {
        release.done = undefined;
      });
  }
}

export function syncProviderLeadUsage(
  evidence: LeadUsageState | undefined,
  id: string,
  options: {
    registry: LeadRegistry;
    holds: Map<string, Hold>;
    releases: ProviderLeadUsageReleases;
    scan(): Promise<void>;
    cleared(): boolean;
    pause(): void;
    sort(lead: Lead): void;
    notify(): void;
    wake(): void;
  },
): boolean {
  if (evidence === undefined) return false;
  const lead = options.registry.get(id);
  if (!lead) return true;
  if (evidence === "cleared" && lead.reason === "usage-limit") {
    options.releases.afterCatchUp(lead, options.scan, options.cleared, (binding) => {
      const current = options.registry.get(id);
      if (
        current?.createdAt !== binding.generation ||
        current.deviceId !== binding.deviceId ||
        current.reason !== "usage-limit"
      ) {
        options.releases.cancel(id);
        return;
      }
      const resumed = options.registry.update(id, (lead) => {
        if (
          lead.createdAt !== binding.generation ||
          lead.deviceId !== binding.deviceId ||
          lead.reason !== "usage-limit"
        )
          return false;
        options.sort(lead);
        for (const report of lead.reportDeliveries ?? [])
          if (report.failure?.code === "usage-limit") delete report.retryAt;
        lead.paused = false;
        lead.reason = null;
        addLeadRecord(lead, "resume", null, null, "usage-limit-reset");
        return true;
      });
      options.releases.cancel(id);
      if (resumed) {
        options.holds.delete(id);
        options.notify();
        options.wake();
      }
    });
    return true;
  }
  options.releases.cancel(id);
  if (evidence === "cleared") {
    if (options.holds.delete(id)) options.notify();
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

/** Pauses that end when the person sends the lead a message. */
const RESUMED_BY_MESSAGE = new Set(["auto-turn-limit", "auto-turn-runaway", "usage-limit"]);

export function resumeLeadAfterMessage(
  lead: Lead,
  usage: LeadUsageState | undefined,
  canQueue: (entry: ReportPart) => boolean,
): { waitForUsage: boolean; resumedStop: boolean } {
  clearLeadAutoTurns(lead);
  const resumedStop = lead.reason === "user-paused" && lead.resumeOnMessage === true;
  if (!lead.paused || (!RESUMED_BY_MESSAGE.has(lead.reason ?? "") && !resumedStop))
    return { waitForUsage: false, resumedStop: false };
  // The next send may still be testing quota. Keep delegation held in the same mutation
  // that dismisses the user's Stop, before the report pump or another Worker can observe it.
  if (lead.reason === "usage-limit" || providerLeadUsageLimited(usage, lead.reason)) {
    if (resumedStop) delete lead.resumeOnMessage;
    lead.reason = "usage-limit";
    return { waitForUsage: true, resumedStop };
  }
  lead.paused = false;
  lead.reason = null;
  delete lead.resumeOnMessage;
  addLeadRecord(lead, "resume", null, null, "user-message");
  queueHeldReports(lead, canQueue);
  return { waitForUsage: false, resumedStop };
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
