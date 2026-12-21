import { createHash } from "node:crypto";
import {
  NOTIFICATION_ACTIVITY_LIMITS,
  type NotificationActivityCategory,
  type NotificationActivityRunningItem,
  type NotificationActivitySnapshot,
} from "@agentkib/runtime-protocol";
import {
  homeSessionGroups,
  isSessionVisible,
  type HomeSession,
  type HomeSessionGroups,
} from "@agentkib/session-catalog";
import { notificationTitle } from "./notification-title";

export type NotificationActivitySession = HomeSession & { sidechain?: boolean };
export type NotificationActivityObservation = {
  snapshot: NotificationActivitySnapshot;
  /** This work map stays on the host and never enters a push or HTTP response. */
  work: ReadonlyMap<string, "running" | "waiting">;
  isCurrent?: () => boolean;
};

/**
 * A running Worker is work for its Project Agent, so it keeps the Live Activity going and counts
 * once per Worker. Its approvals and questions still reach the person through that Project Agent
 * (U90), so they are not counted as waiting or picked as the priority; a Worker whose Project
 * Agent is not listed counts as nothing.
 */
export function notificationActivityGroups<T extends NotificationActivitySession>(
  groups: HomeSessionGroups<T>,
  sessions: readonly T[],
): HomeSessionGroups<T> {
  const leads = new Set(
    sessions.filter((session) => session?.orchestration?.role === "lead").map(({ id }) => id),
  );
  return {
    ...groups,
    running: groups.running.filter(({ session }) =>
      session.orchestration?.role === "worker"
        ? leads.has(session.orchestration.leadId ?? "")
        : true,
    ),
    needsYou: groups.needsYou.filter(({ session }) => session.orchestration?.role !== "worker"),
    unconfirmed: groups.unconfirmed.filter((session) => session.orchestration?.role !== "worker"),
    approvalUnavailable: groups.approvalUnavailable.filter(
      (session) => session.orchestration?.role !== "worker",
    ),
  };
}

const MAX_MISSING_WORK = 4096;

type WorkStart = { sequence: number; at: number };
type ObservedWork =
  | { idle: true }
  | { idle: false; turnId?: string; start?: WorkStart; firstSeenAt: number };

/** Tracks observed turns once, independently of any phone's active request or authorization. */
export class NotificationActivityWork {
  #observed = new Map<string, ObservedWork>();
  #sequence = 0;
  /** The running segment of each Project Agent that has Workers, keyed by the lead's ID. */
  #segments = new Map<string, WorkStart>();

  get sequence(): number {
    return this.#sequence;
  }

  observe(
    sessions: readonly NotificationActivitySession[],
    groups: HomeSessionGroups<NotificationActivitySession>,
    at: number,
  ): void {
    const observed = new Map<string, ObservedWork>();
    const active = (session: NotificationActivitySession, inTurn: boolean) => {
      const previous = this.#observed.get(session.id);
      const lastActive = previous?.idle === false ? previous : undefined;
      const turnId =
        session.externalTurn?.status === "running" ? session.externalTurn.turnId : undefined;
      const newTurn = !!turnId && !!lastActive?.turnId && turnId !== lastActive.turnId;
      const start =
        newTurn || (inTurn && previous?.idle)
          ? { sequence: ++this.#sequence, at }
          : lastActive?.start;
      observed.set(session.id, {
        idle: false,
        turnId: turnId ?? lastActive?.turnId,
        start,
        firstSeenAt: newTurn ? at : (lastActive?.firstSeenAt ?? at),
      });
    };
    for (const { session } of groups.running) active(session, true);
    for (const { session, need } of groups.needsYou)
      active(session, need === "approval" || need === "question");
    for (const session of groups.unconfirmed) active(session, false);
    for (const session of groups.approvalUnavailable) active(session, true);
    for (const session of sessions) {
      if (
        !observed.has(session.id) &&
        session.continuation?.status === "idle" &&
        !session.remote &&
        !session.archived &&
        !session.sidechain &&
        session.availability === "readable" &&
        isSessionVisible(session)
      )
        observed.set(session.id, { idle: true });
    }
    this.#groupSegments(sessions, observed);
    // Retain last observations across holes, with a bound for deletions or removed sources.
    // An evicted ID has no work evidence and cannot establish a new turn.
    let missing = 0;
    for (const [id, work] of this.#observed) {
      if (observed.has(id)) continue;
      observed.set(id, work);
      if (++missing === MAX_MISSING_WORK) break;
    }
    this.#observed = observed;
  }

  /**
   * A Project Agent and its Workers are one stretch of work: while any of them is still active,
   * a member starting a new turn does not start a new segment, so a dismissed Live Activity
   * stays dismissed while Workers take turns. Only a turn after the whole group was idle does.
   * Sessions with no Workers keep their own per-session turns.
   */
  #groupSegments(
    sessions: readonly NotificationActivitySession[],
    observed: Map<string, ObservedWork>,
  ) {
    const leads = new Set(
      sessions.filter((session) => session?.orchestration?.role === "lead").map(({ id }) => id),
    );
    const members = new Map<string, string[]>();
    for (const session of sessions) {
      const orchestration = session?.orchestration;
      if (orchestration?.role !== "worker" || !leads.has(orchestration.leadId ?? "")) continue;
      const lead = orchestration.leadId!;
      members.set(lead, [...(members.get(lead) ?? [lead]), session.id]);
    }
    const segments = new Map<string, WorkStart>();
    for (const [lead, ids] of members) {
      const active = ids.flatMap((id) => {
        const work = observed.get(id);
        return work?.idle === false ? [{ id, work }] : [];
      });
      if (!active.length) continue;
      let segment = this.#segments.get(lead);
      if (!segment)
        for (const { work } of active)
          if (work.start && (!segment || work.start.sequence < segment.sequence))
            segment = work.start;
      if (!segment) continue;
      segments.set(lead, segment);
      for (const { id, work } of active) observed.set(id, { ...work, start: segment });
    }
    this.#segments = segments;
  }

  observedStart(id: string): number | undefined {
    const work = this.#observed.get(id);
    return work?.idle === false ? work.firstSeenAt : undefined;
  }

  startAfter(
    work: NotificationActivityObservation["work"],
    boundary: number,
  ): WorkStart | undefined {
    let first: WorkStart | undefined;
    for (const [id, phase] of work) {
      if (phase !== "running") continue;
      const observed = this.#observed.get(id);
      const start = observed?.idle === false ? observed.start : undefined;
      if (start && start.sequence > boundary && (!first || start.sequence < first.sequence))
        first = start;
    }
    return first;
  }
}

const priorityOrder: readonly NotificationActivityCategory[] = [
  "approval",
  "question",
  "delegation",
];

function sessionTime(session: HomeSession): number | undefined {
  for (const source of [session.updated_at, session.created_at]) {
    const time = Date.parse(source ?? "");
    if (Number.isFinite(time)) return time;
  }
}

function selectPriority(
  needs: HomeSessionGroups<NotificationActivitySession>["needsYou"],
): NotificationActivitySnapshot["priority"] {
  for (const category of priorityOrder) {
    const candidates = needs.filter((row) => row.need === category);
    const first = candidates[0];
    if (!first) continue;
    // Home groups order by the latest session time. Break equal-time ties by ID so catalog
    // ordering changes do not change a widget or generate a version on reconnect.
    const time = sessionTime(first.session);
    const session = candidates.reduce(
      (current, { session: candidate }) =>
        (sessionTime(candidate) ?? 0) === (time ?? 0) && candidate.id < current.id
          ? candidate
          : current,
      first.session,
    );
    const selectedTime = sessionTime(session);
    return {
      sessionId: session.id,
      agent: session.agent,
      category,
      count: candidates.length,
      title: notificationTitle(session),
      ...(selectedTime === undefined ? {} : { time: new Date(selectedTime).toISOString() }),
    };
  }
}

function runningDetails(
  groups: HomeSessionGroups<NotificationActivitySession>,
  visible: readonly NotificationActivitySession[],
  startedAt: (id: string) => number | undefined,
  now: number,
) {
  const leads = new Map(
    visible
      .filter(
        (session) =>
          session.orchestration?.role === "lead" &&
          session.availability === "readable" &&
          !session.archived &&
          !session.remote &&
          isSessionVisible(session),
      )
      .map((session) => [session.id, session]),
  );
  const rows = new Map<string, NotificationActivityRunningItem>();
  for (const { session } of groups.running) {
    const worker = session.orchestration?.role === "worker";
    const owner = worker ? leads.get(session.orchestration?.leadId ?? "") : session;
    if (!owner) continue;
    const at = startedAt(session.id) ?? now;
    const row = rows.get(owner.id);
    if (row) {
      row.startedAt = Math.min(row.startedAt, at);
      if (worker) row.activeWorkers = (row.activeWorkers ?? 0) + 1;
    } else {
      rows.set(owner.id, {
        sessionId: owner.id,
        agent: owner.agent,
        title: notificationTitle(owner),
        startedAt: at,
        ...(worker ? { activeWorkers: 1 } : {}),
      });
    }
  }
  const runningItems = [...rows.values()].slice(0, NOTIFICATION_ACTIVITY_LIMITS.runningItems);
  return { runningItems, runningMore: rows.size - runningItems.length };
}

/** Uses the host's current authorized workspace scope before counting or choosing a session. */
export function projectNotificationActivity(
  sessions: readonly NotificationActivitySession[],
  scope: {
    workspaceIds: readonly string[];
    versionScope: string;
    unconfirmed?: ReadonlySet<string>;
    observedStart?: (id: string) => number | undefined;
  },
  now = Date.now(),
): NotificationActivityObservation {
  const workspaceIds = new Set(scope.workspaceIds);
  const visible = sessions.filter(
    (row) =>
      row &&
      typeof row.id === "string" &&
      typeof row.agent === "string" &&
      workspaceIds.has(row.workspace_id) &&
      !row.sidechain,
  );
  const groups = notificationActivityGroups(
    homeSessionGroups(visible, {
      recent: 0,
      pinnedFirst: false,
      unconfirmed: scope.unconfirmed,
    }),
    visible,
  );
  const waiting = groups.needsYou.length;
  const running = groups.running.length;
  const priority = selectPriority(groups.needsYou);
  const details = scope.observedStart
    ? runningDetails(groups, visible, scope.observedStart, now)
    : undefined;
  const work = new Map<string, "running" | "waiting">();
  for (const { session } of groups.needsYou) work.set(session.id, "waiting");
  for (const { session } of groups.running) work.set(session.id, "running");
  const version = createHash("sha256")
    .update(
      JSON.stringify([
        scope.versionScope,
        [...workspaceIds].sort(),
        waiting,
        running,
        priority,
        ...(details ? [details] : []),
      ]),
    )
    .digest("base64url");
  return {
    work,
    snapshot: {
      version,
      observedAt: now,
      waiting,
      running,
      ...details,
      ...(priority ? { priority } : {}),
    },
  };
}
