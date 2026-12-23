import { randomUUID } from "node:crypto";
import type { Lead } from "../orchestration-registry";
import { LEAD_DEFAULTS } from "./lead-scope";

export const RUNAWAY_TURNS = 30;
const RUNAWAY_WINDOW_MS = 10 * 60_000;

export function recentTurns(lead: Lead, now = Date.now()): number[] {
  return (lead.recentAutoTurns ?? []).filter((at) => at <= now && at > now - RUNAWAY_WINDOW_MS);
}

export type LeadAutoTurnPlan = Pick<Lead, "autoTurns" | "recentAutoTurns" | "autoTurnWarning">;

export function planLeadAutoTurn(lead: Lead, now = Date.now()): LeadAutoTurnPlan {
  const autoTurns = lead.autoTurns + 1;
  const recentAutoTurns = [...recentTurns(lead, now), now].slice(-RUNAWAY_TURNS);
  const milestone =
    lead.scope.maxAutoTurns === LEAD_DEFAULTS.maxAutoTurns &&
    autoTurns % LEAD_DEFAULTS.maxAutoTurns === 0;
  return {
    autoTurns,
    recentAutoTurns,
    autoTurnWarning: milestone
      ? { reason: "auto-turn-milestone", turns: autoTurns, id: randomUUID() }
      : lead.autoTurnWarning,
  };
}
