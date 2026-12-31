import type { DatabaseSync } from "node:sqlite";

export type WorkerQuotaAuthority = (database?: DatabaseSync) => boolean;

const quotaAuthorities = new WeakMap<object, WorkerQuotaAuthority>();

/** Carry in-process authorization from a sampled Worker to the report transaction. */
export function bindWorkerQuotaAuthority(sample: object, authority: WorkerQuotaAuthority): void {
  quotaAuthorities.set(sample, authority);
}
export function workerQuotaAuthority(sample: object | null): WorkerQuotaAuthority | undefined {
  return sample ? quotaAuthorities.get(sample) : undefined;
}

/** Notifications from session execution to Project Agent orchestration. */
export type LaneObserver = {
  watchNativeTurn?(sessionId: string, attemptId: string): (() => void) | undefined;
  taskStarted?(
    sessionId: string,
    requestId: string,
    turnId?: string,
    updateTitle?: boolean,
    continuation?: boolean,
    queueItemId?: string,
  ): void;
  turnEnded(
    sessionId: string,
    turnId: string,
    outcome: string,
    durationMs: number | null,
    historyTurnId?: string,
    replyText?: string | null,
    occurredAt?: number,
    residentTerminal?: true,
    quotaAuthority?: WorkerQuotaAuthority,
  ): void;
  waiting(sessionId: string, turnId: string | null, status: string): void;
  /**
   * A turn Codex started by itself, as a goal continues (`CodexLeadTurns`), told for any session
   * AgentKib runs; the observer counts it when the session is a Project Agent.
   */
  ownTurn?(sessionId: string, turnId: string): void;
  /** The session's usage limit is over: AgentKib's continue, or a later turn, went through. */
  limitEnded?(sessionId: string): void;
};

export type AcpLaneTurnObserver = {
  watchActivity?(attemptId: string): (() => void) | undefined;
  started?(requestId: string): void;
  waiting(turnId: string): void;
  ended(
    id: string,
    outcome: string,
    duration: number,
    reply: string | null,
    endedAt: number,
    quotaAuthority?: WorkerQuotaAuthority,
  ): void;
};

export function createAcpLaneTurnObserver(
  sessionId: string,
  observe: <T>(notify: (observer: LaneObserver) => T) => T | undefined,
  started: (requestId: string) => void,
): AcpLaneTurnObserver {
  return {
    watchActivity: (attemptId) =>
      observe((observer) => observer.watchNativeTurn?.(sessionId, attemptId)),
    started,
    waiting: (turnId) =>
      observe((observer) => observer.waiting(sessionId, turnId, "awaiting-approval")),
    ended: (turnId, outcome, durationMs, replyText, endedAt, authority) =>
      observe((observer) =>
        observer.turnEnded(
          sessionId,
          turnId,
          outcome,
          durationMs,
          undefined,
          replyText,
          endedAt,
          true,
          ...(authority ? [authority] : []),
        ),
      ),
  };
}
