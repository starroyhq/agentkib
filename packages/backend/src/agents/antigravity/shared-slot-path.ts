import path from "node:path";
import { sharedSlotIdSchema } from "../../sessions/managed-slot-id";

/** Derive the location only. The owner verifies real directories while holding the auth lock. */
export function antigravitySharedSlotPath(dataDir: string, slotId: string): string {
  if (!path.isAbsolute(dataDir) || dataDir.includes("\0"))
    throw new Error("invalid-antigravity-data-root");
  return path.join(dataDir, "antigravity", "shared-slots", sharedSlotIdSchema.parse(slotId));
}
