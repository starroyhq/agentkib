import { addLeadRecord, LEAD_DEFAULTS, type Lead } from "../orchestration-registry";
import { planLeadAutoTurn, recentTurns, RUNAWAY_TURNS } from "./lead-auto-turn-plan";

export function leadAutoTurnBlock(lead: Lead, reserved = 0): string | null {
  if (
    lead.scope.maxAutoTurns !== LEAD_DEFAULTS.maxAutoTurns &&
    lead.autoTurns + reserved >= lead.scope.maxAutoTurns
  )
    return "auto-turn-limit";
  if (recentTurns(lead).length + reserved >= RUNAWAY_TURNS) return "auto-turn-runaway";
  return null;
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
