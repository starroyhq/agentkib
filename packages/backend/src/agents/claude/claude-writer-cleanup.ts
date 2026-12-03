import { createHash } from "node:crypto";
import { macOwnedExitConfirmed } from "../../mac-owned-process-tree";
import { settledClaudeSnapshot } from "./claude-execution";
import type { ClaudeRecord } from "./claude-managed-record";
import type { ClaudeManagedRunnerProcess } from "./claude-managed-runner";
import { claudeOwnedWriterUnconfirmed } from "./claude-reconciliation-state";

export type ClaudeCleanupRunner = Pick<
  ClaudeManagedRunnerProcess,
  "cleanupEvidence" | "cleanupExitObservation" | "isRetiring"
>;

const runnerCleanupScopes = new WeakMap<ClaudeCleanupRunner, string>();

function cleanupScope(record: ClaudeRecord): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        record.id,
        record.createdAt,
        record.nativeId,
        record.workspaceId,
        record.workspace,
        record.registeredWorkspace,
        record.home,
        record.terminalHandover,
        record.terminalHandoverAt,
        record.terminalHandoverLeaseId,
        record.terminalHandoverInstanceId,
        record.terminalHandoverTranscript,
        record.fresh,
        record.adopted,
        record.terminalReturn,
        record.snapshot.status,
        record.released,
        record.snapshot.revision,
        record.snapshot.turnId,
        record.snapshot.reason,
      ]),
    )
    .digest("hex");
}

/** Called only for snapshots emitted by the resident runner. The evidence stays on disk, not in live. */
export function recordClaudeWriterCleanup(record: ClaudeRecord, runner: ClaudeCleanupRunner): void {
  const identities = runner.cleanupEvidence;
  if (!claudeOwnedWriterUnconfirmed(record)) {
    runnerCleanupScopes.delete(runner);
    delete record.writerCleanup;
    return;
  }
  const scope = cleanupScope(record);
  runnerCleanupScopes.set(runner, scope);
  if (identities) record.writerCleanup = { version: 1, scope, identities };
  else delete record.writerCleanup;
}

function capturedCleanup(record: ClaudeRecord): unknown {
  const proof = record.writerCleanup;
  // Compatibility: Older records have no proof. An unfamiliar version cannot lift a writer fence.
  if (
    proof &&
    typeof proof === "object" &&
    "version" in proof &&
    proof.version === 1 &&
    "scope" in proof &&
    proof.scope === cleanupScope(record) &&
    "identities" in proof
  )
    return proof.identities;
}

export function canObserveClaudeWriterCleanup(
  record: ClaudeRecord,
  runner?: ClaudeCleanupRunner,
): boolean {
  return runner
    ? runnerCleanupScopes.get(runner) === cleanupScope(record) &&
        (runner.cleanupExitObservation !== null || runner.cleanupEvidence !== undefined)
    : capturedCleanup(record) !== undefined;
}

export async function recoverClaudeWriterCleanup(
  original: ClaudeRecord,
  runner: ClaudeCleanupRunner | undefined,
  options: {
    read: () => ClaudeRecord | null;
    save: (record: ClaudeRecord) => void;
    stillAllowed: (record: ClaudeRecord) => boolean;
    verifyNoOwner: () => Promise<void>;
  },
): Promise<boolean> {
  const exited = (record: ClaudeRecord) =>
    runner
      ? !runner.isRetiring &&
        runnerCleanupScopes.get(runner) === cleanupScope(record) &&
        (runner.cleanupExitObservation === "exited" ||
          macOwnedExitConfirmed(runner.cleanupEvidence))
      : macOwnedExitConfirmed(capturedCleanup(record));
  if (
    original.released ||
    original.snapshot.status !== "outcome-unknown" ||
    !options.stillAllowed(original) ||
    !exited(original)
  )
    return false;
  await options.verifyNoOwner();
  const current = options.read();
  if (
    !current ||
    !claudeOwnedWriterUnconfirmed(current) ||
    cleanupScope(current) !== cleanupScope(original) ||
    !options.stillAllowed(current) ||
    !exited(current)
  )
    return false;
  const { snapshot } = current;
  const { turnId, terminalResult: result, lastOutcome } = snapshot;
  const completed =
    typeof turnId === "string" &&
    current.completedRequests.includes(turnId) &&
    result &&
    typeof result === "object" &&
    "turnId" in result &&
    result.turnId === turnId;
  current.snapshot = {
    ...settledClaudeSnapshot(snapshot, completed ? turnId : null),
    terminalResult: completed ? result : null,
    lastOutcome: completed ? lastOutcome : null,
  };
  delete current.writerCleanup;
  delete current.reconcileFailure;
  options.save(current);
  return true;
}
