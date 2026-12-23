export function codexGoalCapabilityFacts(goal: unknown) {
  const status =
    goal && typeof goal === "object" && !Array.isArray(goal) && "status" in goal
      ? goal.status
      : undefined;
  return {
    hasGoal: goal != null,
    canPause: status === "active",
    canResume: ["paused", "blocked", "budgetLimited", "usageLimited"].includes(String(status)),
  };
}

export function codexGoalCapabilities({
  goal,
  healthy,
  idle,
  settingsConfirmed,
  reason,
}: {
  goal: unknown;
  healthy: boolean;
  idle: boolean;
  settingsConfirmed: boolean;
  reason: string;
}) {
  const { hasGoal, canPause, canResume } = codexGoalCapabilityFacts(goal);
  const feature = (available: boolean, unavailableReason = reason) =>
    available ? { available: true } : { available: false, reason: unavailableReason };
  return {
    "goal-set": feature(
      idle && (hasGoal || settingsConfirmed),
      settingsConfirmed ? reason : "settings-not-applied",
    ),
    "goal-clear": feature(idle && hasGoal, hasGoal ? reason : "goal-unavailable"),
    "goal-pause": feature(healthy && canPause),
    "goal-resume": feature(healthy && canResume && settingsConfirmed),
  };
}
