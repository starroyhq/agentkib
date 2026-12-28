import { isSessionVisible, pinnedSessionsFirst, sortSessions, type CatalogSession } from "./index";

/** What a session on the home waits for from the person. */
/** "delegation": a Project Agent whose delegation paused until the person looks at it. */
export type HomeNeed = "approval" | "question" | "delegation";
/** The unread result of a session; "unread" is a session marked unread without a result. */
export type HomeResult = "completed" | "failed" | "cancelled" | "ended" | "unread";
/** Where a turn runs now: in AgentKib, in a connected terminal, or in another client. */
export type HomePlace = "agentkib" | "terminal" | "external";

/** The catalog fields the home reads; desktop and Web summaries both carry them. */
export interface HomeSession extends CatalogSession {
  /** A user-assigned name confirmed independently of the catalog preview. */
  notificationTitle?: string;
  /** From the registered workspace rather than transcript metadata. */
  workspaceName?: string;
  remote?: unknown;
  archived?: boolean;
  indexedSessionId?: string | null;
  indexedSessionIds?: readonly string[];
  continuation?: {
    status: string;
    executionLocation?: string | null;
    reason?: string | null;
    /** Background tasks running in AgentKib's process after their turn. */
    backgroundTasks?: number;
  };
  externalTurn?: { status: string; startedAt?: string | null; turnId?: string | null } | null;
  /** A Project Agent or its Worker (docs/agents/project-agent.md). */
  orchestration?: {
    role: string;
    paused?: boolean;
    recovering?: true;
    reason?: string | null;
    reports?: number;
    reportsUnavailable?: true;
    reportWait?: { count: number; since: number; openElsewhere?: true };
    autoTurnWarning?: { reason: "auto-turn-milestone"; turns: number; id: string };
    leadId?: string;
  };
  readState?: {
    status: string;
    freshness?: string;
    firstUnread?: { type: string } | null;
    latestResult?: { id?: string; outcome?: string | null } | null;
  };
}

interface HomeRunningSession {
  place: HomePlace;
  startedAt?: string;
}

export interface HomeSessionGroups<S extends HomeSession = HomeSession> {
  needsYou: { session: S; need: HomeNeed }[];
  unconfirmed: S[];
  approvalUnavailable: S[];
  review: { session: S; result: HomeResult }[];
  running: ({ session: S } & HomeRunningSession)[];
  recent: S[];
}

export type HomeTaskOutcome = "completed" | "failed";

export interface HomeTaskGroups<S extends HomeSession = HomeSession> {
  pendingApproval: { session: S }[];
  pendingAnswer: { session: S }[];
  running: ({ session: S } & HomeRunningSession)[];
  needsReview: { session: S; outcome: HomeTaskOutcome }[];
  failed: { session: S; outcome: "failed" }[];
  completed: { session: S; outcome: "completed" }[];
}

const RESULTS = new Set<string>(["completed", "failed", "cancelled", "ended"]);
/**
 * Why a Project Agent's delegation pauses until the person looks: its automatic turns ran out, a
 * report's delivery is unknown, or AgentKib restarted. A pause they chose is not a need.
 */
const DELEGATION_NEEDS = new Set([
  "auto-turn-limit",
  "report-undelivered",
  "restart-confirmation-required",
]);

function visibleHomeSessions<S extends HomeSession>(sessions: readonly S[]): S[] {
  return sortSessions(
    sessions.filter(
      (session) =>
        !session.remote &&
        !session.archived &&
        session.availability === "readable" &&
        session.orchestration?.role !== "worker" &&
        isSessionVisible(session),
    ),
  );
}

function homeActivity(
  session: HomeSession,
  unconfirmed?: boolean,
): { need: HomeNeed } | HomeRunningSession | "unconfirmed" | "approval-unavailable" | undefined {
  const state = session.continuation;
  if (
    unconfirmed ||
    state?.status === "outcome-unknown" ||
    state?.reason === "control-outcome-unconfirmed"
  )
    return "unconfirmed";
  if (state?.status === "awaiting-approval")
    return state.reason === "interaction-not-actionable"
      ? "approval-unavailable"
      : { need: "approval" };
  if (state?.status === "waiting-input") return { need: "question" };
  if (state?.status === "running" || state?.status === "starting")
    return {
      place:
        state.executionLocation === "terminal" || state.executionLocation === "external"
          ? state.executionLocation
          : "agentkib",
    };
  if (session.externalTurn?.status === "running")
    return { place: "external", startedAt: session.externalTurn.startedAt ?? undefined };
  if (
    session.orchestration?.role === "lead" &&
    session.orchestration.paused &&
    !session.orchestration.recovering &&
    DELEGATION_NEEDS.has(session.orchestration.reason ?? "")
  )
    return { need: "delegation" };
}

/** The first-run card has one list, so active work and resumable sessions share the same limit. */
export function recommendHomeSessions<S extends HomeSession>(
  sessions: readonly S[],
  canContinue: (session: S) => boolean,
  answered?: ReadonlySet<string>,
) {
  const waiting: S[] = [];
  const running: S[] = [];
  const continuable: S[] = [];
  const other: S[] = [];
  for (const session of visibleHomeSessions(sessions)) {
    const activity = homeActivity(session);
    if (typeof activity === "object" && "place" in activity) running.push(session);
    else if (typeof activity === "object" && !answered?.has(session.id)) waiting.push(session);
    else if (canContinue(session)) continuable.push(session);
    else other.push(session);
  }
  return {
    waiting,
    running,
    recommended: [...waiting, ...running, ...continuable, ...other].slice(0, 3),
  };
}

/**
 * Sorts this computer's sessions into the home's groups, pinned first then newest first, as the phone's first tab
 * does: what waits for the person, then unread results, then running turns. Each session appears
 * once; a running session that waits for the person is under "needs you" only. Only what the
 * catalog reports counts, so a session another client merely has open shows nothing.
 *
 * `unconfirmed` names sessions whose last decision may or may not have reached the Agent. They
 * appear as information and remain unavailable for another answer while the outcome is unknown.
 */
export function homeSessionGroups<S extends HomeSession>(
  sessions: readonly S[],
  {
    recent = 8,
    unconfirmed,
    pinnedFirst = true,
    canContinue,
  }: {
    recent?: number;
    unconfirmed?: ReadonlySet<string>;
    pinnedFirst?: boolean;
    canContinue?: (session: S) => boolean;
  } = {},
): HomeSessionGroups<S> {
  const groups: HomeSessionGroups<S> = {
    needsYou: [],
    unconfirmed: [],
    approvalUnavailable: [],
    review: [],
    running: [],
    recent: [],
  };
  const browse: S[] = [];
  const sorted = visibleHomeSessions(sessions);
  for (const session of pinnedFirst ? pinnedSessionsFirst(sorted) : sorted) {
    const activity = homeActivity(session, unconfirmed?.has(session.id));
    if (activity === "unconfirmed") groups.unconfirmed.push(session);
    else if (activity === "approval-unavailable") groups.approvalUnavailable.push(session);
    else if (activity && "need" in activity) groups.needsYou.push({ session, ...activity });
    else if (activity) groups.running.push({ session, ...activity });
    else if (session.readState?.status === "unread") {
      const outcome = session.readState.latestResult?.outcome;
      groups.review.push({
        session,
        result:
          session.readState.firstUnread?.type !== "threadStart" && outcome && RESULTS.has(outcome)
            ? (outcome as HomeResult)
            : "unread",
      });
    } else if (canContinue && !canContinue(session)) {
      if (browse.length < recent) browse.push(session);
    } else if (groups.recent.length < recent) groups.recent.push(session);
  }
  groups.recent.push(...browse.slice(0, recent - groups.recent.length));
  return groups;
}

/** Groups the host's current tasks and last observed results for its task summary. */
export function homeTaskGroups<S extends HomeSession>(sessions: readonly S[]): HomeTaskGroups<S> {
  const groups: HomeTaskGroups<S> = {
    pendingApproval: [],
    pendingAnswer: [],
    running: [],
    needsReview: [],
    failed: [],
    completed: [],
  };
  for (const session of visibleHomeSessions(sessions)) {
    const activity = homeActivity(session);
    if (typeof activity === "string") continue;
    if (activity) {
      if ("place" in activity) groups.running.push({ session, ...activity });
      else if (activity.need === "approval") groups.pendingApproval.push({ session });
      else if (activity.need === "question") groups.pendingAnswer.push({ session });
      continue;
    }
    const read = session.readState;
    const outcome = read?.latestResult?.outcome;
    if (outcome !== "failed" && outcome !== "completed") continue;
    if (outcome === "failed") groups.failed.push({ session, outcome });
    else groups.completed.push({ session, outcome });
    if (
      read?.status === "unread" &&
      read.freshness === "current" &&
      read.firstUnread?.type === "result"
    )
      groups.needsReview.push({ session, outcome });
  }
  return groups;
}

/**
 * Sessions whose work stops when AgentKib quits: a turn running, or waiting for the person, in
 * a process AgentKib started (managed Codex, Claude Code and Antigravity, Devin's `devin -p`, and
 * a DeepSeek Harness it started in the background), and Claude Code background tasks still
 * running in one. Turns in a connected terminal or another client go on.
 */
export function workStoppedByQuit<S extends HomeSession>(sessions: readonly S[]): S[] {
  const groups = homeSessionGroups(sessions, { recent: 0, pinnedFirst: false });
  const here = (session: S) => {
    const place = session.continuation?.executionLocation;
    return place !== "terminal" && place !== "external";
  };
  const work = [
    ...groups.needsYou
      .filter(
        (entry) => (entry.need === "approval" || entry.need === "question") && here(entry.session),
      )
      .map((entry) => entry.session),
    ...groups.approvalUnavailable.filter(here),
    ...groups.running.filter((entry) => entry.place === "agentkib").map((entry) => entry.session),
  ];
  // Background tasks end with the process that runs them, even while no turn runs.
  const listed = new Set(work);
  for (const session of sessions)
    if (
      !listed.has(session) &&
      !session.archived &&
      session.continuation?.executionLocation === "agentkib" &&
      (session.continuation.backgroundTasks ?? 0) > 0
    )
      work.push(session);
  return work;
}
