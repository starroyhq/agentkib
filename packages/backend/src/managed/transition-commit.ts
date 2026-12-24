import { finishManagedCommand } from "../managed-ledger";
import { assertManagedReceipt } from "../sessions/transition-authority";

export function finishManagedCommandWithAuthority(
  dataDir: string,
  result: Record<string, unknown>,
  expectedRuntimeBootId?: string,
  recoveryEvidence?: Readonly<Record<string, unknown>>,
): void {
  assertManagedReceipt(result, expectedRuntimeBootId);
  const requestId = result.requestId as string;
  finishManagedCommand(dataDir, requestId, result, recoveryEvidence);
}
