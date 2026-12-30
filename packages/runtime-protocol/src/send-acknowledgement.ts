export function matchesAcceptedSend(
  result: unknown,
  attempt: {
    requestId: unknown;
    sessionId: unknown;
    runtimeBootId?: unknown;
    workspaceId?: unknown;
  },
): boolean {
  if (!result || typeof result !== "object" || Array.isArray(result)) return false;
  const ack = result as Record<string, unknown>;
  const submission = ack.queuedSubmission;
  if (
    submission &&
    typeof submission === "object" &&
    "clientUserMessageId" in submission &&
    submission.clientUserMessageId !== undefined &&
    submission.clientUserMessageId !== attempt.requestId
  )
    return false;
  const expected = { ...attempt, operation: "send", controlOutcome: "accepted" };
  return (
    ack.accepted === true &&
    Object.entries(expected).every(
      ([field, value]) => value == null || ack[field] === undefined || ack[field] === value,
    )
  );
}

/** Strict acceptance evidence used at the send write point and by draft cleanup. */
export function matchesAcceptedSendStrict(
  result: unknown,
  attempt: {
    requestId: unknown;
    sessionId: unknown;
    runtimeBootId?: unknown;
    workspaceId?: unknown;
  },
): boolean {
  if (!matchesAcceptedSend(result, attempt)) return false;
  if (!result || typeof result !== "object" || Array.isArray(result)) return false;
  const ack = result as Record<string, unknown>;
  const required: ReadonlyArray<readonly [string, unknown]> = [
    ["requestId", attempt.requestId],
    ["sessionId", attempt.sessionId],
    ["runtimeBootId", attempt.runtimeBootId],
    ["workspaceId", attempt.workspaceId],
    ["operation", "send"],
    ["controlOutcome", "accepted"],
  ];
  return required.every(([field, value]) => ack[field] === value);
}
