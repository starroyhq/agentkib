import { lstatSync } from "node:fs";
import path from "node:path";
import { HostReadRefusal, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { canonicalize } from "../paths";

export type ReadDeliveryDatabase = {
  readonly role: "managed-ledger" | "session-index";
  readonly entry: string;
  readonly directory: string | null;
  readonly database: string | null;
};

function noSource(): never {
  throw new HostReadRefusal(REMOTE_ERROR_CODES.sessionUnavailable, "ineligible");
}

function identity(entry: string, kind: "directory" | "file"): string | null {
  const stat = lstatSync(entry, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  if (kind === "directory" ? !stat.isDirectory() : !stat.isFile()) noSource();
  return JSON.stringify([
    canonicalize(entry),
    ...[stat.dev, stat.ino, stat.birthtimeNs].map(String),
  ]);
}

export function observeReadDeliveryDatabase(
  role: ReadDeliveryDatabase["role"],
  entry: string,
): ReadDeliveryDatabase {
  if (!path.isAbsolute(entry)) noSource();
  try {
    const directory = identity(path.dirname(entry), "directory");
    const database = directory === null ? null : identity(entry, "file");
    return { role, entry, directory, database };
  } catch {
    noSource();
  }
}

export function managedLedgerPath(dataDir: string): string {
  return path.join(dataDir, "codex-managed", "executions.sqlite");
}

export function assertReadDeliveryDatabase(source: ReadDeliveryDatabase): void {
  const current = observeReadDeliveryDatabase(source.role, source.entry);
  if (current.database !== source.database || current.directory !== source.directory) noSource();
}
