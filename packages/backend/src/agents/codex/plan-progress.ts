import type { SessionPlanProgress } from "@agentkib/runtime-protocol";
import { projectSessionPlanProgress } from "../../session-plan-progress";

export function codexPlanProgress(turnId: unknown, steps: unknown) {
  if (!Array.isArray(steps)) return;
  return projectSessionPlanProgress(
    turnId,
    (function* () {
      for (const value of steps as unknown[]) {
        const step =
          value && typeof value === "object"
            ? (value as { step?: unknown; status?: unknown })
            : undefined;
        yield { text: step?.step, status: step?.status };
      }
    })(),
  );
}

export function planForTurn(
  plan: SessionPlanProgress | null,
  status: string,
  activeTurnId: string | null,
  lastTurnId: string | null,
  closedTurns: ReadonlySet<string>,
): SessionPlanProgress | null {
  if (status !== "idle") return plan?.turnId === activeTurnId ? plan : null;
  // An empty native read can leave the last observed turn id without confirming its end.
  return plan?.turnId === lastTurnId && closedTurns.has(lastTurnId) ? plan : null;
}
