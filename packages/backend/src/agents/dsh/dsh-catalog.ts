import type { DshBridge } from "./dsh-bridge";
import { nextCatalogActivityVersion } from "../../session-catalog-stream";

export function projectDshCatalogRow(
  bridge: DshBridge | undefined,
  id: string,
  row: Record<string, unknown>,
) {
  if (bridge?.handles(id)) {
    try {
      const { status, executionLocation, ownershipReason, reason } = bridge.live(id, false);
      return {
        ...row,
        continuation: { status, executionLocation, ownershipReason, reason },
        activityVersion: nextCatalogActivityVersion(),
      };
    } catch {
      // Keep the indexed row readable while the bridge is unavailable.
    }
  }
  return row;
}
