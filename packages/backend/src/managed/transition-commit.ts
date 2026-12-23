import { finishManagedCommand } from "../managed-ledger";
import { assertManagedReceipt } from "../sessions/transition-authority";

export function finishManagedCommandWithAuthority(
  dataDir: string,
  result: Record<string, unknown>,
  expectedRuntimeBootId?: string,
): void {
  assertManagedReceipt(result, expectedRuntimeBootId);
  finishManagedCommand(dataDir, result.requestId as string, result);
}
