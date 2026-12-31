import type { DatabaseSync } from "node:sqlite";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { ClaudeHostState, ClaudeHostWork } from "../agents/claude/claude-host-state";
import { refusal } from "./serial-queue-requests";
import { serialPendingOriginsVerified } from "./serial-queue-dispatch";
import type { PersonalQueueScope } from "./personal-queue-attempt-facts";

export function applySerialQueueResume({
  state,
  codex,
  providerQuota,
  scope,
  database,
  held,
  assertNoSerialPreflight,
}: {
  state: ClaudeHostState;
  codex: boolean;
  providerQuota: "pending" | "held" | null;
  scope: PersonalQueueScope;
  database: DatabaseSync;
  held: (item: ClaudeHostWork) => boolean;
  assertNoSerialPreflight: () => void;
}) {
  if (providerQuota === "pending")
    return {
      ...refusal(REMOTE_ERROR_CODES.controlOutcomeUnconfirmed),
      resumeOutcome: "blocked" as const,
      pauseScope: "provider" as const,
      recovery: "reconcile",
    };
  if (state.work.some(({ status }) => status === "unknown" || status === "dispatched"))
    throw new Error("control-outcome-unconfirmed");
  assertNoSerialPreflight();
  if (!codex && !serialPendingOriginsVerified(database, state, scope))
    return {
      ...refusal(REMOTE_ERROR_CODES.controlOutcomeUnconfirmed),
      resumeOutcome: "blocked" as const,
      pauseScope: "provider" as const,
      recovery: "reconcile",
    };
  state.paused = false;
  state.reason = null;
  delete state.queueResumeRequired;
  delete state.userScheduleStopped;
  for (const item of state.work)
    if (item.requiresUpgradeResume && !held(item)) delete item.requiresUpgradeResume;
  if (providerQuota === "held")
    return {
      resumeOutcome: "held" as const,
      pauseScope: "provider" as const,
      reason: "antigravity-usage-limited",
      recovery: "usage-limit",
    };
  return {
    resumeOutcome: "applied" as const,
    pauseScope: "provider" as const,
    recovery: "dispatch-after-turn",
  };
}

export function applySerialQueuePause(state: ClaudeHostState, codex: boolean) {
  state.paused = true;
  state.reason = "user-paused";
  if (codex) for (const item of state.work) if (item.status === "claimed") item.status = "pending";
  return {};
}
