import { z } from "zod";

/** DSH rejects changes if the goal has changed in another client. */
export const goalRefusal = (error: string | undefined) =>
  error === "GOAL_STALE_REVISION" || error === "GOAL_NOT_FOUND" || error === "GOAL_ALREADY_EXISTS"
    ? "goal-changed"
    : error === "GOAL_INVALID_TRANSITION"
      ? "goal-action-unavailable"
      : error === "GOAL_INVALID_OBJECTIVE"
        ? "invalid-objective"
        : error;

/** The reason a control was refused before it reached DSH. */
export const preflightReason = (error: unknown) =>
  error instanceof z.ZodError
    ? "invalid-managed-control"
    : error instanceof Error
      ? error.message
      : "control-unavailable";
