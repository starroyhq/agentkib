import {
  assertReadDeliveryHistory,
  observeReadDeliveryHistoryIndex,
  type ReadDeliveryHistory,
} from "./read-delivery-history";
import { observeReadDeliveryExecutables } from "./read-delivery-executable";

/** Pin the selector and each actual or alternate rollout before using its header. */
export function beginDeleteProtectionNativeRead(home: string) {
  const index = observeReadDeliveryHistoryIndex(home);
  const files = new Map<string, string>();
  return {
    observe(recorded: string, resolved: string) {
      const alternate = recorded.endsWith(".zst") ? recorded.slice(0, -4) : recorded + ".zst";
      for (const [entry, stamp] of observeReadDeliveryExecutables([
        recorded,
        resolved,
        alternate,
      ])) {
        if (!files.has(entry)) files.set(entry, stamp);
      }
      if (files.size > 48) throw new Error("alias-read-too-large");
    },
    proof(): ReadDeliveryHistory {
      const source = { index, alternateFiles: [...files] };
      assertReadDeliveryHistory(source);
      return source;
    },
  };
}
