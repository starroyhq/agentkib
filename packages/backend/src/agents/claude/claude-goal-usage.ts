import { claudeTurnTokens } from "./claude-context-usage";
import type { ClaudeHostState } from "./claude-host-state";

export function recoverGoalUsage(state: ClaudeHostState): void {
  const goal = state.goal;
  if (!goal) return;
  goal.missingUsageStepIds ??= [];
  for (const work of state.work) {
    if (
      work.kind !== "goal" ||
      (work.goalGeneration !== goal.generation && work.goalId !== goal.id)
    )
      continue;
    work.goalId ??= goal.id;
    const executed =
      ["succeeded", "failed", "unknown"].includes(work.status) ||
      (work.status === "cancelled" &&
        (work.dispatchedAt !== undefined || work.goalGeneration === goal.generation));
    if (!executed) continue;
    const known = work.status !== "unknown" && claudeTurnTokens(work.usage) !== null;
    // Legacy terminal usage was already included in tokensUsed. Unknown outcomes were not.
    work.usageAccounted ??= known;
    if (!work.usageAccounted && !goal.missingUsageStepIds.includes(work.id))
      goal.missingUsageStepIds.push(work.id);
  }
  goal.usageIncomplete = goal.usageIncomplete === true || goal.missingUsageStepIds.length > 0;
}
