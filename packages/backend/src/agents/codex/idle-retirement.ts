import { recordLocalRuntimeTrace } from "../../local-runtime-activity";
import { LOCAL_RUNTIME_TRACE_CODEX_RETIRE_METHOD } from "../../local-runtime-trace";
import { saveManagedRecord } from "../../managed-ledger";
import type { ManagedRecord } from "./managed-records";

/** Persist the idle snapshot while the managed-session lease is still held. */
export function persistIdleCodexRetirement(
  dataDir: string,
  record: ManagedRecord,
  hasRegisteredLead?: (sessionId: string) => boolean,
  strongOwnership = false,
): void {
  const started = performance.now();
  try {
    if (!strongOwnership) record.released ||= !hasRegisteredLead?.(record.id);
  } catch {
    // Preserve the durable ownership when the registry cannot be read.
    recordLocalRuntimeTrace({
      kind: "request",
      method: LOCAL_RUNTIME_TRACE_CODEX_RETIRE_METHOD,
      durationMs: performance.now() - started,
      stage: "lead-registration-read",
      outcome: "failed",
      reason: "request_failed",
    });
  }
  record.snapshot = {
    ...record.snapshot,
    status: "idle",
    executionLocation: null,
    ownershipReason: null,
    reason: null,
  };
  saveManagedRecord(dataDir, record);
}
