import {
  assertReadDeliveryHistory,
  observeReadDeliveryHistoryIndex,
  type ReadDeliveryHistory,
} from "./read-delivery-history";
import { observeReadDeliveryExecutables } from "./read-delivery-executable";
import { beginReadDeliveryDirectoryRelations } from "./read-delivery-directory-relations";

/** Pin the selector and each actual or alternate rollout before using its header. */
export function beginDeleteProtectionNativeRead(home: string) {
  const index = observeReadDeliveryHistoryIndex(home);
  const files = new Map<string, string>();
  const directories = beginReadDeliveryDirectoryRelations();
  let conflict = false;
  return {
    directory: directories.compare,
    observe(recorded: string, resolved: string) {
      const alternate = recorded.endsWith(".zst") ? recorded.slice(0, -4) : recorded + ".zst";
      for (const [entry, stamp] of observeReadDeliveryExecutables([
        recorded,
        resolved,
        alternate,
      ])) {
        const previous = files.get(entry);
        if (previous !== undefined && previous !== stamp) {
          conflict = true;
          throw new Error("alias-source-changed");
        }
        files.set(entry, stamp);
      }
      if (files.size > 48) throw new Error("alias-read-too-large");
    },
    proof(): ReadDeliveryHistory {
      if (conflict) throw new Error("alias-source-changed");
      const source = { index, alternateFiles: [...files], directoryRelations: directories.proof() };
      assertReadDeliveryHistory(source);
      return source;
    },
  };
}
