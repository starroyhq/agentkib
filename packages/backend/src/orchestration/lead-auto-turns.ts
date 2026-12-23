import { randomUUID } from "node:crypto";
import { addLeadRecord, LEAD_DEFAULTS, type Lead } from "../orchestration-registry";

const RUNAWAY_TURNS = 30;
const RUNAWAY_WINDOW_MS = 10 * 60_000;

export function leadAutoTurnBlock(lead: Lead, reserved = 0): string | null {
  if (
    lead.scope.maxAutoTurns !== LEAD_DEFAULTS.maxAutoTurns &&
    lead.autoTurns + reserved >= lead.scope.maxAutoTurns
  )
    return "auto-turn-limit";
  if (recentTurns(lead).length + reserved >= RUNAWAY_TURNS) return "auto-turn-runaway";
  return null;
}

function recentTurns(lead: Lead, now = Date.now()): number[] {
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

export function countLeadAutoTurn(lead: Lead, plan = planLeadAutoTurn(lead)): boolean {
  const milestone = plan.autoTurnWarning !== lead.autoTurnWarning;
  Object.assign(lead, plan);
  if (milestone) {
    addLeadRecord(lead, "warning", null, null, "auto-turn-milestone");
  }
  return milestone;
}

export function clearLeadAutoTurns(lead: Lead): void {
  lead.autoTurns = 0;
  delete lead.recentAutoTurns;
  delete lead.autoTurnWarning;
}
