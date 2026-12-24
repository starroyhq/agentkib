import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import path from "node:path";
import { acquirePortableFileLease } from "../managed-session-lock";

export class OpenCodeImportLockError extends Error {
  constructor(readonly reason: "import-busy" | "preview-required") {
    super(reason);
  }
}

function statEmptyLock(file: string) {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1n || stat.size !== 0n)) {
    throw new OpenCodeImportLockError("preview-required");
  }
  return stat;
}

function takeEmptyLock(file: string): () => void {
  const previous = statEmptyLock(file);
  let release: () => void;
  try {
    release = acquirePortableFileLease(file);
  } catch (error) {
    throw new OpenCodeImportLockError(
      error instanceof Error && error.message === "session-managed-by-another-runtime"
        ? "import-busy"
        : "preview-required",
    );
  }
  try {
    const opened = statEmptyLock(file);
    if (!opened || (previous && (opened.dev !== previous.dev || opened.ino !== previous.ino))) {
      throw new OpenCodeImportLockError("preview-required");
    }
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

export function acquireOpenCodeAuthorityLock(dataDir: string): () => void {
  return takeEmptyLock(path.join(dataDir, "opencode-import-authority.lock"));
}

export type OpenCodeHostCustody = (
  operationId: string,
  targetKeys: readonly string[],
) => () => void;

/** Held through terminal writer evidence and receipt settlement. This is an advisory host lease. */
export function createOpenCodeHostCustody(dataDir: string): OpenCodeHostCustody {
  const lock = (kind: "operation" | "target", key: string) =>
    takeEmptyLock(
      path.join(
        dataDir,
        `opencode-import-${kind}-${createHash("sha256").update(key).digest("hex")}.lock`,
      ),
    );
  return (operationId, targetKeys) => {
    const releases: Array<() => void> = [];
    const release = () => {
      while (releases.length) releases.pop()!();
    };
    try {
      releases.push(lock("operation", operationId));
      for (const key of [...new Set(targetKeys)].sort()) releases.push(lock("target", key));
      return release;
    } catch (error) {
      release();
      throw error;
    }
  };
}
