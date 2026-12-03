export function workerTurnCompleted(outcome: string | undefined): boolean {
  return outcome === "completed" || outcome === "ended";
}

/** Pick the last authentic reply among events the caller has tied to this turn. */
export function selectWorkerTurnReply(
  events: readonly Record<string, unknown>[],
  outcome: string,
  belongsToTurn: (event: Record<string, unknown>) => boolean,
): string | undefined {
  const completed = workerTurnCompleted(outcome);
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]!;
    if (
      event.kind === "agent-message" &&
      event.cli_output !== true &&
      event.claude_update_summary !== true &&
      (!completed || event.message_phase !== "commentary") &&
      typeof event.content === "string" &&
      event.content.trim() !== "" &&
      belongsToTurn(event)
    ) {
      return event.content;
    }
  }
}
