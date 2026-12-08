import type { LocalRuntimeTraceLockHolder } from "@agentkib/backend/local-runtime-trace";
import { EventEmitter } from "node:events";
import { ControlReceiptObservation } from "./control-receipt-observation";
import { InteractionDecisionEvidence } from "./interaction-decision-evidence";
import type { ClaudeHostScheduler } from "./claude-scheduler";

/**
 * Request IDs this host dispatched. They stop a retry from being dispatched again before its
 * receipt is settled; the receipt ledger is what lasts, and this set starts empty after every
 * restart. The oldest IDs therefore make way for new ones instead of refusing new requests,
 * which used to stop all sending and approvals after the ten-thousandth control.
 */
const REMEMBERED_REQUESTS = 10_000;

export function rememberRequest(requests: Set<string>, requestId: string): void {
  requests.delete(requestId);
  requests.add(requestId);
  while (requests.size > REMEMBERED_REQUESTS) {
    const oldest = requests.values().next();
    if (oldest.done) break;
    requests.delete(oldest.value);
  }
}

export function webControlLock(operation: string): LocalRuntimeTraceLockHolder {
  return { operation, startedAt: Date.now() };
}

export function createWebControlState() {
  return {
    admission: false,
    // Maintained by the user admission queue shared by desktop and remote transports.
    waitingUserAdmissions: 0,
    admissionHolder: undefined as LocalRuntimeTraceLockHolder | undefined,
    active: new Map<string, LocalRuntimeTraceLockHolder>(),
    receiptObservation: new ControlReceiptObservation(),
    interactionDecisions: new InteractionDecisionEvidence(),
    requests: new Set<string>(),
    events: new EventEmitter().setMaxListeners(64),
    claudeScheduler: undefined as ClaudeHostScheduler | undefined,
  };
}
