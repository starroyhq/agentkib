import { createHash } from "node:crypto";
import { AdmissionArbiter, UndispatchedAdmissions } from "./admission-arbiter";
import type { LocalRuntimeTraceLockHolder } from "@agentkib/backend/local-runtime-trace";
import { EventEmitter } from "node:events";
import { ControlReceiptObservation } from "./control-receipt-observation";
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

export function webControlLock(operation: string, sessionId?: string): LocalRuntimeTraceLockHolder {
  return {
    operation,
    startedAt: Date.now(),
    ...(sessionId && {
      sessionFingerprint: createHash("sha256")
        .update("host-admission:")
        .update(sessionId)
        .digest("hex")
        .slice(0, 24),
    }),
  };
}

export function createAdmissionState(events: EventEmitter) {
  return {
    arbiter: new AdmissionArbiter(() => events.emit("admission-released")),
    undispatched: new UndispatchedAdmissions(),
    userRequests: new Set<string>(),
  };
}

export function createWebControlState() {
  const events = new EventEmitter().setMaxListeners(64);
  return {
    admissionState: createAdmissionState(events),
    active: new Map<string, LocalRuntimeTraceLockHolder>(),
    receiptObservation: new ControlReceiptObservation(),
    requests: new Set<string>(),
    events,
    claudeScheduler: undefined as ClaudeHostScheduler | undefined,
  };
}
