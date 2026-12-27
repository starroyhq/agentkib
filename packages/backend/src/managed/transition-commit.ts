import { finishManagedCommand } from "../managed-ledger";
import { assertManagedReceipt } from "../sessions/transition-authority";
import { notifyD4SettlementObserver, settlementStatus } from "../d4/settlement-observer";

export function finishManagedCommandWithAuthority(
  dataDir: string,
  result: Record<string, unknown>,
  expectedRuntimeBootId?: string,
  recoveryEvidence?: Readonly<Record<string, unknown>>,
): void {
  assertManagedReceipt(result, expectedRuntimeBootId);
  const requestId = result.requestId as string;
  const committed = finishManagedCommand(dataDir, requestId, result, recoveryEvidence);
  notifyD4SettlementObserver({
    source: !committed || result.controlOutcome === "unknown" ? "unknown-withheld" : "control",
    requestId,
    status: !committed ? "unknown-withheld" : settlementStatus(result),
  });
}
