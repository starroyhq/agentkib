import type { Lane, Lead } from "./orchestration-registry";
import { isObject, type WorkerLimit } from "./orchestration-worker-state";
import {
  leadReportWait,
  type LeadReportWait,
  type ManagedLeadNeedsUser,
  type QueuedReportTiming,
} from "./orchestration/lead-report-wait";
import { waitingItems } from "./worker-report-parts";
import { readWorkerReportWaitTimings } from "./worker-report-ledger";

/** A session's part in delegation, as session lists show it. */
export type SessionRole =
  | {
      role: "lead";
      workers: number;
      paused: boolean;
      reason: string | null;
      /** Reports on their way into the lead's next turn. */
      reports: number;
      reportsUnavailable?: true;
      reportWait?: LeadReportWait;
      requiresUser?: true;
      recovering?: true;
      autoTurnWarning?: Lead["autoTurnWarning"];
    }
  | { role: "worker"; leadId: string; name: string; requiresUser?: true };

/** Marks catalog rows that are Project Agents or their Workers; the rest pass unchanged. */
export function projectCatalogRoles(
  rows: unknown[],
  orchestration?: { roles(hiddenAssignments: Set<string>): Map<string, SessionRole> },
): { sessions: unknown[]; orchestrationUnavailable?: true } {
  let roles: Map<string, SessionRole>;
  const hiddenAssignments = new Set<string>();
  try {
    if (!orchestration) return { sessions: rows, orchestrationUnavailable: true };
    roles = orchestration.roles(hiddenAssignments);
  } catch {
    // An unavailable delegation ledger does not prove that these sessions are unassigned.
    return { sessions: rows, orchestrationUnavailable: true };
  }
  if (!roles.size && !hiddenAssignments.size) return { sessions: rows };
  const sessions = rows.map((session) => {
    if (!session || typeof session !== "object" || Array.isArray(session)) return session;
    const row = session as Record<string, unknown>;
    const ids = [
      row.id,
      row.indexedSessionId,
      ...(Array.isArray(row.indexedSessionIds) ? row.indexedSessionIds : []),
    ].filter((id): id is string => typeof id === "string");
    const role = ids.map((id) => roles.get(id)).find(Boolean);
    if (role) return { ...row, orchestration: role };
    if (ids.some((id) => hiddenAssignments.has(id)))
      return { ...row, orchestrationDeleteProtected: true };
    return row;
  });
  return { sessions };
}

export type WorkerNotificationKind = "completed" | "failed" | "approval" | "question";

type Assignment = { lead: Lead; lane: Lane };
type Live = Record<string, unknown>;
type Watch = {
  offline?: { reported: boolean; userOnly: boolean };
  limit?: { value: Pick<WorkerLimit, "continueAt" | "manual"> };
};

type NotificationSource = {
  dataDir: string;
  leads(): Lead[];
  lead(id: string): Lead | null;
  workspace(id: string): string | null | undefined;
  leadEnabled(sessionId: string): boolean;
  workerEnabled(agent: Lane["agent"]): boolean;
  inAssignedWorkspace(lane: Lane, live?: Live): boolean;
  leadReachable(sessionId: string): boolean;
  leadLimitNeedsUser(sessionId: string): boolean;
  managedLeadNeedsUser(sessionId: string): ManagedLeadNeedsUser | undefined;
  workerWatch(laneId: string): Watch | undefined;
  queuedReports(sessionId: string): number;
  queuedReportTiming: QueuedReportTiming;
  readWorker(sessionId: string): Promise<Live | null>;
  changed(): void;
  closed(): boolean;
};

/** Stable assignments and the transient work that determines whether to notify. */
export class OrchestrationNotifications {
  #preparing = new Map<string, Map<string, number>>();
  #unavailableSince = new Map<string, number>();
  #managedBlockedSince = new Map<string, number>();

  constructor(private readonly source: NotificationSource) {}

  /** Keep a lead busy while a Worker completion still needs a native history read. */
  async prepareReport<T>(
    leadId: string,
    laneId: string,
    needsHistory: boolean,
    prepare: () => Promise<T>,
    ready: (report: T) => void,
  ): Promise<void> {
    if (!needsHistory) {
      ready(await prepare());
      return;
    }

    const pending = this.#preparing.get(leadId) ?? new Map<string, number>();
    const started = pending.size === 0;
    pending.set(laneId, (pending.get(laneId) ?? 0) + 1);
    this.#preparing.set(leadId, pending);
    if (started) this.source.changed();

    let last = false;
    try {
      let report: T;
      try {
        report = await prepare();
      } finally {
        last = this.#finishPreparation(leadId, laneId, pending);
      }
      ready(report);
    } finally {
      if (last) this.source.changed();
    }
  }

  #finishPreparation(leadId: string, laneId: string, pending: Map<string, number>): boolean {
    if (this.#preparing.get(leadId) !== pending) return false;
    const count = pending.get(laneId);
    if (count === undefined) return false;
    if (count > 1) pending.set(laneId, count - 1);
    else pending.delete(laneId);
    if (pending.size) return false;
    this.#preparing.delete(leadId);
    return true;
  }

  remove(leadId: string, laneId?: string): void {
    if (laneId === undefined) {
      this.#preparing.delete(leadId);
      this.#unavailableSince.delete(leadId);
      this.#managedBlockedSince.delete(leadId);
    } else {
      const preparing = this.#preparing.get(leadId);
      if (preparing?.delete(laneId) && !preparing.size) this.#preparing.delete(leadId);
    }
  }

  clear(): void {
    this.#preparing.clear();
    this.#unavailableSince.clear();
    this.#managedBlockedSince.clear();
  }

  roles(hiddenAssignments?: Set<string>): Map<string, SessionRole> {
    const source = this.source;
    const roles = new Map<string, SessionRole>();
    for (const lead of source.leads()) {
      const role: Extract<SessionRole, { role: "lead" }> = {
        role: "lead",
        workers: lead.lanes.length,
        paused: lead.paused,
        reason: lead.paused ? lead.reason : null,
        ...(lead.autoTurnWarning && { autoTurnWarning: lead.autoTurnWarning }),
        reports: lead.pendingReports.length + (lead.reportDeliveries?.length ?? 0),
      };
      try {
        if (!source.leadEnabled(lead.sessionId)) {
          this.#unavailableSince.delete(lead.sessionId);
          this.#managedBlockedSince.delete(lead.sessionId);
          // Persisted assignments still require management permission for deletion.
          hiddenAssignments?.add(lead.sessionId);
          for (const lane of lead.lanes) hiddenAssignments?.add(lane.sessionId);
          continue;
        }
        if (lead.paused && lead.reason === "usage-limit") {
          if (source.leadLimitNeedsUser(lead.sessionId)) role.requiresUser = true;
          else role.recovering = true;
        }
        const managedBlocked = source.managedLeadNeedsUser(lead.sessionId);
        if (managedBlocked) role.requiresUser = true;
        const wait = this.reportWait(lead, undefined, managedBlocked ?? null);
        if (wait) role.reportWait = wait;
      } catch {
        // Failed supervision reads do not erase persisted assignments.
      }
      try {
        role.reports += source.queuedReports(lead.sessionId);
      } catch {
        role.reportsUnavailable = true;
      }
      // A history read may be for a report already picked up by catch-up. Hold the notification
      // without adding that possible duplicate to the confirmed queue count.
      if (this.#preparing.has(lead.sessionId)) role.reports = Math.max(role.reports, 1);
      roles.set(lead.sessionId, role);

      for (const lane of lead.lanes) {
        if (!source.workerEnabled(lane.agent)) {
          hiddenAssignments?.add(lane.sessionId);
          continue;
        }
        const worker: Extract<SessionRole, { role: "worker" }> = {
          role: "worker",
          leadId: lead.sessionId,
          name: lane.name,
        };
        try {
          const watch = source.workerWatch(lane.id);
          if (
            ((watch?.offline?.reported && watch.offline.userOnly) ||
              (watch?.limit?.value.continueAt === null && watch.limit.value.manual !== null)) &&
            source.inAssignedWorkspace(lane)
          )
            worker.requiresUser = true;
        } catch {
          // A failed workspace lookup can hide a supervision hint but not a Worker assignment.
        }
        roles.set(lane.sessionId, worker);
      }
    }
    return roles;
  }

  authorizedReportWait(sessionId: string, workspaceIds?: readonly string[]) {
    const lead = this.source.lead(sessionId);
    if (!lead || !this.source.leadEnabled(sessionId)) return;
    if (!workspaceIds) return this.reportWait(lead);
    const workspace = this.source.workspace(sessionId);
    if (!workspace || !workspaceIds.includes(workspace)) return;
    const visible = new Set(
      lead.lanes
        .filter(
          (lane) =>
            workspaceIds.includes(lane.workspaceId) && this.source.inAssignedWorkspace(lane),
        )
        .map(({ id }) => id),
    );
    return this.reportWait(lead, visible);
  }

  hasStoppedManagedReports(sessionId: string): boolean {
    try {
      return !!this.source.managedLeadNeedsUser(sessionId)?.stoppedReports?.length;
    } catch {
      return false;
    }
  }

  reportWait(
    lead: Lead,
    visibleLaneIds?: ReadonlySet<string>,
    knownManaged?: ManagedLeadNeedsUser | null,
  ): LeadReportWait | undefined {
    try {
      const id = lead.sessionId;
      const unavailableSince = this.source.leadReachable(id)
        ? undefined
        : (this.#unavailableSince.get(id) ?? Date.now());
      if (unavailableSince === undefined) this.#unavailableSince.delete(id);
      else this.#unavailableSince.set(id, unavailableSince);
      const managed =
        knownManaged === undefined ? this.source.managedLeadNeedsUser(id) : knownManaged;
      let managedWait;
      if (managed?.stoppedReports) {
        const since = this.#managedBlockedSince.get(id) ?? Date.now();
        this.#managedBlockedSince.set(id, since);
        managedWait = {
          since,
          reports: managed.stoppedReports,
          timings: (ids: ReadonlySet<string>) =>
            readWorkerReportWaitTimings(this.source.dataDir, id, ids),
        };
      } else this.#managedBlockedSince.delete(id);
      return leadReportWait(
        lead,
        {
          unavailableSince,
          managedWait,
          manualQuota: () => this.source.leadLimitNeedsUser(lead.sessionId),
          terminalWait: () =>
            this.source.queuedReportTiming(
              lead.sessionId,
              new Set(lead.reportDeliveries?.map(({ reportId }) => reportId)),
            ),
        },
        visibleLaneIds,
      );
    } catch {
      // An unreadable report queue cannot establish that the Lead needs attention.
      return undefined;
    }
  }

  /** Resolve scheduled notifications using the current assignments, independent of catalog hints. */
  async workerStatus(
    sessionIds: readonly string[],
    kind: WorkerNotificationKind,
  ): Promise<{ worker: boolean; delegated: boolean }> {
    const ids = new Set(sessionIds);
    const assignments = () =>
      this.source
        .leads()
        .flatMap((lead) =>
          lead.lanes.filter(({ sessionId }) => ids.has(sessionId)).map((lane) => ({ lead, lane })),
        );
    const found = assignments();
    const direct = { worker: found.length > 0, delegated: false };
    const [owner] = found;
    if (kind === "completed" || kind === "failed" || found.length !== 1 || !owner) return direct;
    if (!this.#canDelegate(owner)) return direct;
    const live = await this.source.readWorker(owner.lane.sessionId).catch(() => null);
    if (!live) return direct;

    const now = assignments();
    const [current] = now;
    const currentDirect = { worker: now.length > 0, delegated: false };
    if (
      now.length !== 1 ||
      !current ||
      current.lead.sessionId !== owner.lead.sessionId ||
      current.lead.createdAt !== owner.lead.createdAt ||
      current.lead.deviceId !== owner.lead.deviceId ||
      current.lane.id !== owner.lane.id ||
      !this.#canDelegate(current, live)
    )
      return currentDirect;
    const waits = kind === "approval" ? live.approvals : live.questions;
    const waiting =
      kind === "approval"
        ? live.status === "awaiting-approval" || live.status === "waiting-approval"
        : live.status === "waiting-input";
    if (!waiting || !Array.isArray(waits) || !waits.length) return currentDirect;
    if (
      !waits.every(
        (item) =>
          isObject(item) &&
          ((typeof item.requestId === "string" && item.requestId.length > 0) ||
            Number.isSafeInteger(item.requestId)),
      )
    )
      return currentDirect;
    const items = waitingItems(live, current.lead.scope).filter((item) => item.kind === kind);
    return {
      worker: true,
      delegated: items.length === waits.length && items.every((item) => item.youMayDecide),
    };
  }

  #canDelegate({ lead, lane }: Assignment, live?: Live): boolean {
    try {
      return (
        !this.source.closed() &&
        !lead.paused &&
        this.source.leadEnabled(lead.sessionId) &&
        this.source.leadReachable(lead.sessionId) &&
        this.source.inAssignedWorkspace(lane, live)
      );
    } catch {
      return false;
    }
  }
}
