import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import path from "node:path";
import { acquirePortableFileLease, existingFileLeaseBusy } from "../managed-session-lock";

export class OpenCodeImportLockError extends Error {
  constructor(
    readonly reason: "import-busy" | "preview-required" | "outcome-unknown",
    readonly finishCleanup?: () => void,
  ) {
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
  let close: () => void;
  try {
    close = acquirePortableFileLease(file);
  } catch (error) {
    throw new OpenCodeImportLockError(
      error instanceof Error && error.message === "session-managed-by-another-runtime"
        ? "import-busy"
        : "preview-required",
    );
  }
  let opened: ReturnType<typeof statEmptyLock>;
  let state: "held" | "verify" | "closed" = "held";
  function originalFileIsPresent(): boolean {
    const current = statEmptyLock(file);
    return (
      !!opened &&
      !!current &&
      opened.dev === current.dev &&
      opened.ino === current.ino &&
      opened.birthtimeNs === current.birthtimeNs
    );
  }
  function release() {
    if (state === "closed") return;
    try {
      if (state === "held") {
        // The portable closer is one-shot. After a failed close, probe the original
        // lock rather than invoking a closer that may already have closed its handle.
        state = "verify";
        close();
      } else if (
        !originalFileIsPresent() ||
        existingFileLeaseBusy(file) ||
        !originalFileIsPresent()
      ) {
        throw new OpenCodeImportLockError("outcome-unknown");
      }
      state = "closed";
    } catch {
      throw new OpenCodeImportLockError("outcome-unknown", release);
    }
  }
  try {
    opened = statEmptyLock(file);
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
      for (let index = releases.length - 1; index >= 0; index--) {
        try {
          releases[index]!();
          releases.splice(index, 1);
        } catch {
          // Keep this entry available for reconciliation and still visit earlier locks.
        }
      }
      if (releases.length) throw new OpenCodeImportLockError("outcome-unknown", release);
    };
    try {
      releases.push(lock("operation", operationId));
      for (const key of [...new Set(targetKeys)].sort()) releases.push(lock("target", key));
      return release;
    } catch (error) {
      if (error instanceof OpenCodeImportLockError && error.finishCleanup) {
        releases.push(error.finishCleanup);
      }
      release();
      throw error instanceof OpenCodeImportLockError && error.finishCleanup
        ? new OpenCodeImportLockError("preview-required")
        : error;
    }
  };
}
