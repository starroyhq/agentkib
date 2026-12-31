export type QueuePauseScope = "lead" | "provider" | "worker-dispatch";
export type QueuePauseSource =
  | "user"
  | "usage"
  | "authorization"
  | "turn"
  | "preflight"
  | "recovery";
export type QueueResumeOutcome = "applied" | "held" | "blocked";

export type QueuePauseDiagnostic = {
  scope: QueuePauseScope;
  reason: string | null;
  source: QueuePauseSource;
  queueRevision: number | null;
  pendingReports: number | null;
  resumeOutcome: QueueResumeOutcome;
};

export function queuePauseSource(reason: string | null | undefined): QueuePauseSource {
  if (reason === "user-paused") return "user";
  if (reason === "usage-limit") return "usage";
  if (reason === "authorization-changed") return "authorization";
  if (
    reason === "control-outcome-unconfirmed" ||
    reason === "scheduled-input-unconfirmed" ||
    reason === "restart-confirmation-required"
  )
    return "preflight";
  if (reason === "turn-block" || reason === "auto-turn-limit" || reason === "auto-turn-runaway")
    return "turn";
  return "recovery";
}

export function providerQueuePauseDiagnostic(
  reason: string | null,
  queueRevision: number | null,
  resumeOutcome: QueueResumeOutcome,
): QueuePauseDiagnostic {
  return {
    scope: "provider",
    reason,
    source: queuePauseSource(reason),
    queueRevision,
    pendingReports: null,
    resumeOutcome,
  };
}

export function emitQueuePauseDiagnostic(
  operation: string,
  result: Record<string, unknown>,
  paused: boolean,
  reason: string | null,
  revision: number | null,
  emit: (event: QueuePauseDiagnostic) => void,
) {
  if (operation !== "queue-resume" && operation !== "queue-pause") return;
  const resumeOutcome: QueueResumeOutcome =
    operation === "queue-resume"
      ? result.resumeOutcome === "held" || result.resumeOutcome === "blocked"
        ? result.resumeOutcome
        : paused
          ? "held"
          : "applied"
      : "held";
  if (operation === "queue-resume" && result.resumeOutcome === undefined)
    result.resumeOutcome = resumeOutcome;
  emit(providerQueuePauseDiagnostic(reason, revision, resumeOutcome));
}

export function recordProviderQueuePause(
  operation: string,
  result: Record<string, unknown>,
  paused: boolean,
  reason: string | null,
  revision: number | null,
  sessionId: string,
  emit?: (sessionId: string, event: QueuePauseDiagnostic) => void,
) {
  if (emit)
    emitQueuePauseDiagnostic(operation, result, paused, reason, revision, (event) =>
      emit(sessionId, event),
    );
}
