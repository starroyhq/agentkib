import type { DatabaseSync } from "node:sqlite";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { pathIdentity } from "../paths";
import { hasStagedEffectPermissions } from "../managed/managed-write-epoch";
import { beginWorkerIndexCommit } from "./worker-index-authority";
import type { ReadDeliveryAuthority, ReadDeliveryWrite } from "./read-delivery-coordination";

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
export function captureReadDeliveryWriteOwner(dataDir: string) {
  const key = pathIdentity(dataDir);
  const authority = authorities.get(key);
  if (!authority) return;
  const claim = authority.observe();
  const current = () => authorities.get(key) === authority && claim();
  if (current()) return { instance: authority.instance, current };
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
  settlement?: {
    beforeCommit?(database: DatabaseSync): void;
    committed?(): void;
    unknown?(): void;
  },
): void {
  const authority =
    dataDir && authorities.size ? authorities.get(pathIdentity(dataDir)) : undefined;
  const protectedWrite = !!settlement?.beforeCommit || hasStagedEffectPermissions(database);
  const commit = (): ReadDeliveryWrite<{ error: unknown } | undefined> => {
    let publishIndex: ReturnType<typeof beginWorkerIndexCommit>;
    try {
      settlement?.beforeCommit?.(database);
      publishIndex = beginWorkerIndexCommit(database);
      database.exec("COMMIT");
    } catch (error) {
      // A pre-commit refusal is definitive only if the write transaction was rolled back.
      const outcome =
        authority || protectedWrite || settlement?.unknown || publishIndex
          ? rollbackOpenWrite(database)
          : "unknown";
      publishIndex?.(outcome);
      if (outcome === "unknown") {
        settlement?.unknown?.();
        if (protectedWrite) error = new Error(REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
      }
      return { outcome, value: { error } };
    }
    publishIndex?.("committed");
    settlement?.committed?.();
    try {
      publish?.();
    } catch (error) {
      if (!authority && !protectedWrite) throw error;
      // The write already committed. Abandon its read candidates without reporting
      // business failure, which could trigger a duplicate write by the caller.
      return { outcome: "unknown", value: undefined };
    }
    return { outcome: "committed", value: undefined };
  };
  const result = authority ? authority.write(commit) : commit().value;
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
