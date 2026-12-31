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
  pendingReports: null;
  resumeOutcome: QueueResumeOutcome;
};

function queuePauseSource(reason: string | null | undefined): QueuePauseSource {
  if (reason === "user-paused" || reason === "cancelled") return "user";
  if (reason === "usage-limit" || reason === "antigravity-usage-limited") return "usage";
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

const recoveryReasons = new Set(["released", "unsupported-model"]);

export function queuePauseDiagnostic(
  scope: QueuePauseScope,
  reason: string | null | undefined,
  queueRevision: number | null,
  resumeOutcome: QueueResumeOutcome,
): QueuePauseDiagnostic {
  const source = queuePauseSource(reason);
  return {
    scope,
    reason:
      reason == null
        ? null
        : source !== "recovery" || recoveryReasons.has(reason)
          ? reason
          : "unknown",
    source,
    queueRevision,
    // Shared frames have no workspace grant. Report counts come from the authorized Lead view.
    pendingReports: null,
    resumeOutcome,
  };
}

export function recordProviderQueuePause(
  operation: string,
  sessionId: string,
  snapshot: () => { reason: string | null; revision: number } | null,
  emit?: (sessionId: string, event: QueuePauseDiagnostic) => void,
) {
  if (!emit || (operation !== "queue-pause" && operation !== "queue-resume")) return;
  const observe = () => {
    try {
      return snapshot();
    } catch {
      // Diagnostic observation cannot affect the control or its receipt.
      return null;
    }
  };
  const before = operation === "queue-resume" ? observe() : null;
  return (result: Record<string, unknown>) => {
    const after = observe();
    const reported = result.resumeOutcome;
    const fromResume = reported === "held" || reported === "blocked" || reported === "applied";
    const receiptReason = fromResume && typeof result.reason === "string" ? result.reason : null;
    const reason =
      operation === "queue-pause"
        ? after?.reason
        : reported === "held"
          ? (receiptReason ?? before?.reason)
          : (before?.reason ?? receiptReason);
    const outcome = fromResume
      ? reported
      : result.accepted === true
        ? operation === "queue-pause"
          ? "held"
          : "applied"
        : "blocked";
    emit(sessionId, queuePauseDiagnostic("provider", reason, after?.revision ?? null, outcome));
  };
}
