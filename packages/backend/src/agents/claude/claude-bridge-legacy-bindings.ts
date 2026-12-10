import { existsSync, lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { acquirePortableFileLease } from "../../managed-session-lock";
import { readUnknownManagedCommands } from "../../managed-ledger";
import {
  bindingRegistrySchema,
  privatePath,
  readPrivateBridgeJson,
  type TerminalBridgeBinding,
} from "./claude-bridge-files";
import { autoStateSchema } from "./claude-bridge-schema";

export function readLegacyClaudeBindings(
  dataDir: string,
  legacyDataDir: string,
  sessionIdForNative: (nativeId: string) => string,
  strictManagedOwnership: boolean | undefined,
  bodyByteLimit: number,
) {
  let eligible: TerminalBridgeBinding[] = [];
  const unresolved = new Set<string>();
  let releaseLock: (() => void) | undefined;
  try {
    privatePath(legacyDataDir);
    if (realpathSync(legacyDataDir) === realpathSync(dataDir))
      return { eligible, unresolved, releaseLock };
    const root = path.join(legacyDataDir, "claude-bridge");
    const parent = lstatSync(legacyDataDir);
    const directory = lstatSync(root);
    const uid = process.getuid?.();
    if (
      !parent.isDirectory() ||
      (parent.mode & 0o022) !== 0 ||
      !directory.isDirectory() ||
      (directory.mode & 0o077) !== 0 ||
      (uid !== undefined && (parent.uid !== uid || directory.uid !== uid))
    )
      return { eligible, unresolved, releaseLock };
    const registry = path.join(root, "bindings-v1.json");
    let bindings = bindingRegistrySchema.parse(
      readPrivateBridgeJson(registry, bodyByteLimit),
    ).bindings;
    try {
      releaseLock = acquirePortableFileLease(path.join(root, "broker.lock"));
    } catch {
      // An older Dev process may still use these credentials. Leave its data in place.
      for (const row of bindings)
        if (!row.revoked || row.inflight) unresolved.add(sessionIdForNative(row.target.nativeId));
      return { eligible, unresolved, releaseLock };
    }
    // Read again under the old broker lease to catch writes that won the startup race.
    bindings = bindingRegistrySchema.parse(readPrivateBridgeJson(registry, bodyByteLimit)).bindings;
    for (const row of bindings) {
      const sessionId = sessionIdForNative(row.target.nativeId);
      try {
        if (
          row.inflight ||
          readUnknownManagedCommands(legacyDataDir, row.target.sessionId).length
        ) {
          unresolved.add(sessionId);
          continue;
        }
      } catch {
        unresolved.add(sessionId);
        continue;
      }
      if (!row.revoked) eligible.push(row);
    }
    const autoFile = path.join(root, "auto-v1.json");
    if (strictManagedOwnership || existsSync(autoFile)) {
      const { declined, autoBindings } = autoStateSchema.parse(
        readPrivateBridgeJson(autoFile, bodyByteLimit),
      );
      eligible = eligible.filter(
        (row) =>
          !declined.includes(row.target.nativeId) &&
          !(strictManagedOwnership && autoBindings.includes(row.bindingId)),
      );
    }
  } catch {
    // Legacy files are optional. Never replace or recreate an unreadable registry.
    releaseLock?.();
    releaseLock = undefined;
    eligible = [];
  }
  return { eligible, unresolved, releaseLock };
}
