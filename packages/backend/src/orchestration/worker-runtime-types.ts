export type LaneTurnEnd = {
  turnId: string;
  outcome: string;
  startedAt: string | null;
  endedAt: string | null;
  historyTurnId?: string;
  taskTurnId?: string;
};

export type LaneEndedTurn = LaneTurnEnd & {
  /** This native input UUID identifies the completion without a time match. */
  exactNativeTurn?: true;
  /** Provisional time pairing. The assignment's native receipt can override this. */
  pairedNativeTurn?: LaneTurnEnd;
  /** An unverified history match for this scan, usable only to check for repeat delivery. */
  provisionalNativeTurn?: Pick<LaneTurnEnd, "turnId" | "taskTurnId">;
  /** Other verified IDs for this completion, scoped to the same Worker assignment. */
  reportTurnIds?: readonly string[];
  replyText?: string | null;
  /** Native history confirms a different turn started after this one ended. */
  superseded?: boolean;
};

export interface WorkerObserver {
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
  ): void;
  waiting(sessionId: string, turnId: string | null, status: string): void;
  controlled(sessionId: string, operation: string, nativeDispatched?: boolean): void;
  isWorker(sessionId: string): boolean;
}

/** Private control passed only from the Project Agent to the Worker owner. */
export type WorkerRestartRequest = {
  sessionId: string;
  workspaceId: string;
  requestId: string;
  deviceId: string;
  runtimeBootId: string;
  expectedRevision: number;
  turnId: string | null;
  experimentalEnabled: true;
};

export type WorkerRestartResult = {
  accepted: boolean;
  controlOutcome: "accepted" | "not-dispatched" | "unknown";
  requestId?: string;
  reason?: string;
};

/** The assignment and device that authorized a Worker send waiting for the Codex writer. */
export type DeferredCodexSendOwner = {
  leadId: string;
  laneId: string;
  sessionId: string;
  workspaceId: string;
  deviceId: string;
};

export type DeferredCodexSendResult =
  | { status: "sent"; interveningExternalTurns: boolean }
  | { status: "refused"; reason: string };
