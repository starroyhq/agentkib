import { createHash } from "node:crypto";
import path from "node:path";
import { setImmediate as yieldToHost } from "node:timers/promises";
import { acquirePortableFileLease } from "../../managed-session-lock";
import { macBootIdentity, type MacBootIdentity } from "../../mac-boot-identity";
import { macOwnedExitConfirmed } from "../../mac-owned-process-tree";
import { settledClaudeSnapshot } from "./claude-execution";
import {
  listClaudeRecordIds,
  readClaudeRecord,
  writeClaudeRecord,
  type ClaudeRecord,
} from "./claude-managed-record";
import type { ClaudeManagedRunnerProcess } from "./claude-managed-runner";

export type ClaudeCleanupRunner = Pick<
  ClaudeManagedRunnerProcess,
  "cleanupEvidence" | "cleanupExitObservation" | "isRetiring"
> & {
  readonly cleanupRootExited?: boolean;
};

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

export function claudeOwnedWriterUnconfirmed(record: ClaudeRecord | null): boolean {
  const reason = record?.snapshot.reason;
  return typeof reason === "string" && reason.startsWith("Claude process cleanup unconfirmed");
}

type CleanupProof = {
  version: 1;
  scope: string;
  identities?: unknown;
  system?: MacBootIdentity;
};

function readCleanupProof(record: ClaudeRecord): CleanupProof | undefined {
  const proof = record.writerCleanup;
  if (
    !proof ||
    typeof proof !== "object" ||
    !("version" in proof) ||
    proof.version !== 1 ||
    !("scope" in proof) ||
    typeof proof.scope !== "string"
  )
    return;
  return proof as CleanupProof;
}

function capturedCleanup(record: ClaudeRecord): CleanupProof | undefined {
  const proof = readCleanupProof(record);
  return proof && proof.scope === cleanupScope(record) ? proof : undefined;
}

function needsBootObservation(record: ClaudeRecord, system: MacBootIdentity): boolean {
  if (!record.writerCleanup) return true;
  const proof = readCleanupProof(record);
  return (
    !!proof &&
    proof.scope !== cleanupScope(record) &&
    (proof.system === undefined || proof.system?.machine === system.machine)
  );
}

function systemRestarted(previous: MacBootIdentity | undefined, system: MacBootIdentity) {
  return (
    previous?.machine === system.machine &&
    typeof previous.boot === "string" &&
    /^[a-f0-9]{64}$/.test(previous.boot) &&
    previous.boot !== system.boot
  );
}

function previousTreeExited(proof: CleanupProof | undefined, system: MacBootIdentity | undefined) {
  if (!proof || (proof.system && proof.system.machine !== system?.machine)) return false;
  return (
    macOwnedExitConfirmed(proof.identities) ||
    (system !== undefined && systemRestarted(proof.system, system))
  );
}

function bootOnly(proof: CleanupProof | undefined, system: MacBootIdentity | undefined): boolean {
  return (
    !!system &&
    proof?.system?.machine === system.machine &&
    proof.system.boot === system.boot &&
    (proof.identities === undefined ||
      (Array.isArray(proof.identities) && !proof.identities.length))
  );
}

/** Called only for snapshots emitted by the resident runner. The proof is never projected. */
export function recordClaudeWriterCleanup(record: ClaudeRecord, runner: ClaudeCleanupRunner): void {
  if (!claudeOwnedWriterUnconfirmed(record)) {
    runnerCleanupScopes.delete(runner);
    delete record.writerCleanup;
    return;
  }
  const scope = cleanupScope(record);
  runnerCleanupScopes.set(runner, scope);
  const identities = runner.cleanupEvidence;
  const system = capturedCleanup(record)?.system ?? macBootIdentity();
  if (identities || system) record.writerCleanup = { version: 1, scope, identities, system };
  else delete record.writerCleanup;
}

export function canObserveClaudeWriterCleanup(
  record: ClaudeRecord,
  runner?: ClaudeCleanupRunner,
): boolean {
  if (!legacyWriterFence(record)) return false;
  if (runner)
    return (
      runnerCleanupScopes.get(runner) === cleanupScope(record) &&
      (runner.cleanupExitObservation !== null ||
        runner.cleanupEvidence !== undefined ||
        runner.cleanupRootExited === true)
    );
  return canObserveColdCleanup(record, macBootIdentity);
}

function canObserveColdCleanup(
  record: ClaudeRecord,
  bootIdentity: () => MacBootIdentity | undefined,
): boolean {
  const proof = capturedCleanup(record);
  if (proof?.identities !== undefined) return true;
  const system = bootIdentity();
  return Boolean(
    system &&
    (needsBootObservation(record, system) ||
      systemRestarted(proof?.system, system) ||
      bootOnly(proof, system)),
  );
}

function bootObservation(record: ClaudeRecord, system: MacBootIdentity): CleanupProof {
  return { version: 1, scope: cleanupScope(record), system };
}

function legacyWriterFence(record: ClaudeRecord | null): record is ClaudeRecord {
  return (
    record !== null &&
    !record.released &&
    record.snapshot.status === "outcome-unknown" &&
    claudeOwnedWriterUnconfirmed(record)
  );
}

function observeStartupBoot(file: string, id: string, system: MacBootIdentity) {
  const release = acquirePortableFileLease(path.join(path.dirname(file), `${id}.lock`));
  try {
    const current = readClaudeRecord(file, id);
    if (!legacyWriterFence(current) || !needsBootObservation(current, system)) return current;
    current.writerCleanup = bootObservation(current, system);
    writeClaudeRecord(file, current);
    return current;
  } finally {
    release();
  }
}

/** Observe old fences before the host becomes ready, and seed recovery from the same scan. */
export async function recordStartupClaudeWriterBoots(
  dataDir: string,
  active: () => boolean,
): Promise<string[]> {
  if (process.platform !== "darwin") return [];
  const directory = path.join(dataDir, "claude-managed");
  let ids: string[];
  try {
    ids = listClaudeRecordIds(directory);
  } catch {
    return []; // Unreadable metadata cannot supply cleanup evidence.
  }
  const recovery: string[] = [];
  let system: MacBootIdentity | null | undefined;
  const bootIdentity = () => system ?? undefined;
  for (const id of ids) {
    await yieldToHost();
    if (!active()) return [];
    const file = path.join(directory, `${id}.json`);
    try {
      let record = readClaudeRecord(file, id);
      if (!legacyWriterFence(record)) continue;
      if (system === undefined) system = macBootIdentity() ?? null;
      if (system && needsBootObservation(record, system))
        try {
          record = observeStartupBoot(file, id, system);
        } catch {
          // Leave the candidate for recovery to retry under the session lease.
        }
      if (legacyWriterFence(record) && canObserveColdCleanup(record, bootIdentity))
        recovery.push(id);
    } catch {
      // Unreadable metadata affects only this candidate.
    }
  }
  return recovery;
}

export async function recoverClaudeWriterCleanup(
  original: ClaudeRecord,
  runner: ClaudeCleanupRunner | undefined,
  options: {
    read: () => ClaudeRecord | null;
    save: (record: ClaudeRecord) => void;
    stillAllowed: (record: ClaudeRecord) => boolean;
    verifyOwnership: (sessionOnly?: boolean) => Promise<void>;
  },
): Promise<boolean> {
  if (
    original.released ||
    original.snapshot.status !== "outcome-unknown" ||
    !options.stillAllowed(original)
  )
    return false;
  const system = runner ? undefined : macBootIdentity();
  if (system && needsBootObservation(original, system)) {
    // Compatibility: Older records have no proof. Record this boot under the lease
    // before allowing the session-level recovery path.
    original.writerCleanup = bootObservation(original, system);
    options.save(original);
    return false;
  }
  const sessionOnly = (record: ClaudeRecord) =>
    runner
      ? !runner.isRetiring &&
        runnerCleanupScopes.get(runner) === cleanupScope(record) &&
        runner.cleanupEvidence === undefined &&
        runner.cleanupRootExited === true
      : bootOnly(capturedCleanup(record), system);
  const exited = (record: ClaudeRecord) =>
    runner
      ? !runner.isRetiring &&
        runnerCleanupScopes.get(runner) === cleanupScope(record) &&
        (runner.cleanupExitObservation === "exited" ||
          macOwnedExitConfirmed(runner.cleanupEvidence))
      : previousTreeExited(capturedCleanup(record), system);
  const sessionProof = !exited(original) && sessionOnly(original);
  if (!sessionProof && !exited(original)) return false;
  await options.verifyOwnership(sessionProof);
  const current = options.read();
  if (
    !current ||
    !claudeOwnedWriterUnconfirmed(current) ||
    cleanupScope(current) !== cleanupScope(original) ||
    JSON.stringify(current.writerCleanup) !== JSON.stringify(original.writerCleanup) ||
    !options.stillAllowed(current) ||
    !(sessionProof ? sessionOnly(current) : exited(current))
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
