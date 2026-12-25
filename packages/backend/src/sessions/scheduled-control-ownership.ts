import type { DatabaseSync } from "node:sqlite";
import { queueFact, readQueueFact } from "./queue-evidence-row";
import { serialQueuePrefix } from "./serial-queue-requests";

/**
 * Re-check serial queue ownership at the later dispatch/settle write point.
 * Claim observation is scoped to the provider call, so a generic managed
 * receipt must not advance after the physical queue item has disappeared or
 * moved to another queue root.
 */
export function assertPersistedScheduledControlOwnership(
  database: DatabaseSync,
  claim: Record<string, unknown>,
): void {
  // A dispatched native command may still settle after the queue item is
  // withdrawn. Its write already happened and the receipt is the remaining
  // evidence. Only the pre-dispatch transition needs a live queue owner.
  if (claim.phase !== "prepared") return;
  const requestId = typeof claim.request_id === "string" ? claim.request_id : undefined;
  const sessionId = typeof claim.session_id === "string" ? claim.session_id : undefined;
  const deviceId = typeof claim.device_id === "string" ? claim.device_id : null;
  const evidence = readQueueFact(typeof claim.evidence === "string" ? claim.evidence : null);
  if (!requestId || !sessionId) return;
  // Ordinary provider receipts deliberately stay on the legacy compatibility path.
  // path. Only a claim observed inside the serial scheduler carries this bit.
  if (evidence?.serialQueueBound !== true) return;
  if (
    !database
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='claude_host_states'")
      .get()
  )
    throw new Error("request-id-reused-with-different-input");
  if (
    evidence?.operation !== "send" ||
    !["devin-print", "acp-managed", "antigravity-acp-managed", "dsh-follower"].includes(
      String(evidence.executionMode),
    )
  )
    return;

  const roots: string[] = [];
  const matches: string[] = [];
  for (const row of database
    .prepare(
      "SELECT session_id,record FROM claude_host_states WHERE session_id>=? AND session_id<?",
    )
    .iterate(serialQueuePrefix, `${serialQueuePrefix}\uffff`) as Iterable<{
    session_id: string;
    record: string;
  }>) {
    const separator = row.session_id.lastIndexOf(":");
    const queueSession = row.session_id.slice(
      serialQueuePrefix.length,
      separator === -1 ? row.session_id.length : separator,
    );
    if (queueSession !== sessionId) continue;
    roots.push(row.session_id);
    const state = readQueueFact(row.record);
    const item = Array.isArray(state?.work)
      ? state.work
          .map(queueFact)
          .find(
            (candidate) => candidate?.requestId === requestId && candidate?.deviceId === deviceId,
          )
      : undefined;
    if (item) matches.push(row.session_id);
  }

  if (!roots.length) throw new Error("request-id-reused-with-different-input");
  if (matches.length !== 1) throw new Error("request-id-reused-with-different-input");
}
