import type { DatabaseSync } from "node:sqlite";
import { pathIdentity } from "../paths";
import type { ReadDeliveryAuthority } from "./read-delivery-coordination";

const authorities = new Map<string, ReadDeliveryAuthority>();

/** Installed only by the local runtime that holds the exclusive data-root lease. */
export function installReadDeliveryWriteAuthority(
  dataDir: string,
  authority: ReadDeliveryAuthority,
): () => void {
  const key = pathIdentity(dataDir);
  if (authorities.has(key)) throw new Error("read-delivery-authority-already-installed");
  authorities.set(key, authority);
  return () => {
    if (authorities.get(key) === authority) authorities.delete(key);
  };
}

/** The local owner witness is usable for a synchronous operation without yielding. */
export function readDeliveryWriteOwner(dataDir: string): string | undefined {
  const authority = authorities.get(pathIdentity(dataDir));
  return authority?.observe()() ? authority.instance : undefined;
}

/** Fence one synchronous publication whose outcome is unknown if its callback throws. */
export function writeReadDeliveryFacts<T>(dataDir: string, write: () => T): T {
  const authority = authorities.size ? authorities.get(pathIdentity(dataDir)) : undefined;
  return authority ? authority.write(() => ({ outcome: "committed", value: write() })) : write();
}

/** The caller owns the transaction and rolls back on failure. */
export function commitReadDeliveryFacts(
  database: DatabaseSync,
  dataDir: string | undefined,
  publish?: () => void,
  settlement?: { committed?(): void; unknown?(): void },
): void {
  const authority =
    dataDir && authorities.size ? authorities.get(pathIdentity(dataDir)) : undefined;
  if (!authority) {
    try {
      database.exec("COMMIT");
    } catch (error) {
      if (settlement?.unknown && rollbackOpenWrite(database) === "unknown") settlement.unknown();
      throw error;
    }
    settlement?.committed?.();
    publish?.();
    return;
  }
  const result = authority.write(() => {
    try {
      database.exec("COMMIT");
    } catch (error) {
      // Only a confirmed rollback can restore a candidate from this write attempt.
      const outcome = rollbackOpenWrite(database);
      if (outcome === "unknown") settlement?.unknown?.();
      return { outcome, value: { error } };
    }
    settlement?.committed?.();
    try {
      publish?.();
    } catch {
      // The write already committed. Abandon its read candidates without reporting
      // business failure, which could trigger a duplicate write by the caller.
      return { outcome: "unknown", value: undefined };
    }
    return { outcome: "committed", value: undefined };
  });
  if (result) throw result.error;
}

function rollbackOpenWrite(database: DatabaseSync): "rolled-back" | "unknown" {
  try {
    if (database.isTransaction) {
      database.exec("ROLLBACK");
      return "rolled-back";
    }
  } catch {
    // SQLite may have ended the write before returning its error.
  }
  return "unknown";
}
