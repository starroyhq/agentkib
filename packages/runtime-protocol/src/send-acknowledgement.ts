// Compatibility: Earlier hosts returned accepted without echoing the attempt.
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
  const expected = {
    ...attempt,
    operation: "send",
    controlOutcome: "accepted",
  };
  return (
    ack.accepted === true &&
    Object.entries(expected).every(
      ([field, value]) => value == null || ack[field] === undefined || ack[field] === value,
    )
  );
}
