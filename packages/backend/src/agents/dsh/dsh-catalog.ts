import type { DshBridge } from "./dsh-bridge";

export function projectDshCatalogRow(
  bridge: DshBridge | undefined,
  id: string,
  row: Record<string, unknown>,
) {
  if (bridge?.handles(id)) {
    try {
      const { status, executionLocation, ownershipReason, reason } = bridge.live(id, false);
      return { ...row, continuation: { status, executionLocation, ownershipReason, reason } };
    } catch {
      // Keep the indexed row readable while the bridge is unavailable.
    }
  }
  return row;
}
