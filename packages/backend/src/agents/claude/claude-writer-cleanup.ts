import { createHash } from "node:crypto";
import path from "node:path";
import { setImmediate as yieldToHost } from "node:timers/promises";
import { acquirePortableFileLease } from "../../managed-session-lock";
import { readPendingManagedCommands } from "../../managed-ledger";
import { macBootIdentity, type MacBootIdentity } from "../../mac-boot-identity";
import {
  isMacOwnedIdentity,
  macOwnedExitConfirmed,
  macOwnedGroupRemainders,
  stopMacOwnedGroupRemainders,
  type MacOwnedIdentity,
} from "../../mac-owned-process-tree";
import { settledClaudeSnapshot } from "./claude-execution";
import {
  listClaudeRecordIds,
  readClaudeRecord,
  writeClaudeRecord,
  type ClaudeRecord,
} from "./claude-managed-record";
import type { ClaudeManagedRunnerProcess } from "./claude-managed-runner";
import type { ClaudeHostStateStore } from "./claude-host-state";
import type { ClaudeOwnershipCache } from "./claude-session-owner";

export type ClaudeCleanupRunner = Pick<
  ClaudeManagedRunnerProcess,
  "cleanupEvidence" | "cleanupExitObservation" | "isRetiring"
> & {
  readonly cleanupRootExited?: boolean;
  readonly subagentEpoch?: string;
};

const runnerCleanupScopes = new WeakMap<ClaudeCleanupRunner, string>();

// Compatibility: Version 1 proofs were scoped to the snapshot at the time of the fence.
function cleanupScope(record: ClaudeRecord, snapshot = true): string {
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
        ...(snapshot ? [record.fresh] : []),
        record.adopted,
        record.terminalReturn,
        ...(snapshot ? [record.snapshot.status] : []),
        record.released,
        ...(snapshot
          ? [record.snapshot.revision, record.snapshot.turnId, record.snapshot.reason]
          : []),
      ]),
    )
    .digest("hex");
}

export function claudeOwnedWriterUnconfirmed(record: ClaudeRecord | null): boolean {
  const reason = record?.snapshot.reason;
  return typeof reason === "string" && reason.startsWith("Claude process cleanup unconfirmed");
}

type LegacyCleanupProof = {
  version: 1;
  scope: string;
  identities?: unknown;
  system?: MacBootIdentity;
};

type RootCleanupProof = {
  version: 2;
  scope: string;
  launch: string;
  root: MacOwnedIdentity;
  fencedAt?: number;
  identities?: unknown;
  system?: MacBootIdentity;
};
type CleanupProof = LegacyCleanupProof | RootCleanupProof;

function readCleanupProof(record: ClaudeRecord): CleanupProof | undefined {
  const proof = record.writerCleanup;
  if (
    !proof ||
    typeof proof !== "object" ||
    !("version" in proof) ||
    (proof.version !== 1 && proof.version !== 2) ||
    !("scope" in proof) ||
    typeof proof.scope !== "string"
  )
    return;
  if (proof.version === 2) {
    const root = proof as Partial<RootCleanupProof>;
    if (
      !isMacOwnedIdentity(root.root) ||
      typeof root.launch !== "string" ||
      !root.launch ||
      (root.system !== undefined &&
        (!validDigest(root.system?.machine) || !validDigest(root.system?.boot))) ||
      (root.fencedAt !== undefined && !Number.isSafeInteger(root.fencedAt))
    )
      return;
  }
  return proof as CleanupProof;
}

function validDigest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function capturedCleanup(record: ClaudeRecord): CleanupProof | undefined {
  const proof = readCleanupProof(record);
  if (!proof) return;
  return proof.scope === cleanupScope(record, proof.version === 1) ? proof : undefined;
}

function needsBootObservation(record: ClaudeRecord, system: MacBootIdentity): boolean {
  if (!record.writerCleanup) return true;
  const proof = readCleanupProof(record);
  return (
    proof?.version === 1 &&
    proof.scope !== cleanupScope(record) &&
    (proof.system === undefined || proof.system?.machine === system.machine)
  );
}

function systemRestarted(previous: MacBootIdentity | undefined, system: MacBootIdentity) {
  return (
    previous?.machine === system.machine &&
    validDigest(previous.boot) &&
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
    proof?.version === 1 &&
    proof?.system?.machine === system.machine &&
    proof.system.boot === system.boot &&
    (proof.identities === undefined ||
      (Array.isArray(proof.identities) && !proof.identities.length))
  );
}

function observeClaudeWriterLaunch(
  record: ClaudeRecord,
  root: MacOwnedIdentity,
  launch: string,
): void {
  record.writerCleanup = {
    version: 2,
    scope: cleanupScope(record, false),
    launch,
    root,
    system: macBootIdentity(),
  } satisfies RootCleanupProof;
}

export function updateClaudeWriterLaunch(
  record: ClaudeRecord,
  root: MacOwnedIdentity | null,
  launch: string,
): void {
  if (root) observeClaudeWriterLaunch(record, root, launch);
  else {
    const proof = readCleanupProof(record);
    if (proof?.version === 2 && proof.launch === launch) delete record.writerCleanup;
  }
}

export function persistClaudeWriterLaunch(
  read: () => ClaudeRecord | null,
  save: (record: ClaudeRecord) => void,
) {
  return (root: MacOwnedIdentity | null, launch: string) => {
    const record = read();
    if (!record || record.released) return;
    updateClaudeWriterLaunch(record, root, launch);
    save(record);
  };
}

export function pruneClaudeWriterCleanup(record: ClaudeRecord): void {
  if (record.released) delete record.reconcileFailure;
  if (
    record.released ||
    (!claudeOwnedWriterUnconfirmed(record) && readCleanupProof(record)?.version !== 2)
  )
    delete record.writerCleanup;
}

export function recordClaudeWriterProbeFailure(cache: ClaudeOwnershipCache, id: string) {
  return (error: unknown): never => {
    if (
      error instanceof Error &&
      [
        "claude-owner-check-unavailable",
        "claude-owner-busy",
        "claude-background-session-running",
      ].includes(error.message)
    )
      cache.set(id, { at: Date.now(), reason: error.message });
    throw error;
  };
}

export function mayEndClaudeWriter(
  record: ClaudeRecord | null,
  runner: Pick<ClaudeManagedRunnerProcess, "canEndOwnedProcess"> | undefined,
  holdsLease: unknown,
) {
  return (
    (!!holdsLease && runner?.canEndOwnedProcess === true) || claudeCanEndWriterRemainders(record)
  );
}

export function claudeWriterLedgerSettled(
  record: ClaudeRecord,
  host: Pick<ClaudeHostStateStore, "unknownScheduleRequestIds" | "peek">,
  dataDir: string,
  reconcileId?: string,
) {
  const { id, snapshot } = record;
  return (
    host.unknownScheduleRequestIds(id).size === 0 &&
    !host.peek(id)?.work.some(({ status }) => status === "claimed" || status === "dispatched") &&
    !readPendingManagedCommands(dataDir, id).some(({ requestId }) => requestId !== reconcileId) &&
    !(Array.isArray(snapshot.pendingSteeringIds) && snapshot.pendingSteeringIds.length > 0)
  );
}

/** Called only for snapshots emitted by the resident runner. The proof is never projected. */
export function recordClaudeWriterCleanup(record: ClaudeRecord, runner: ClaudeCleanupRunner): void {
  const proof = readCleanupProof(record);
  if (!claudeOwnedWriterUnconfirmed(record)) {
    runnerCleanupScopes.delete(runner);
    return;
  }
  if (proof?.version === 2) {
    if (runner.subagentEpoch !== proof.launch || proof.scope !== cleanupScope(record, false))
      return;
    record.writerCleanup = {
      ...proof,
      fencedAt: proof.fencedAt ?? Date.now(),
      identities: runner.cleanupEvidence ?? proof.identities,
    };
    return;
  }
  if (record.writerCleanup && !proof) return;
  const scope = cleanupScope(record);
  runnerCleanupScopes.set(runner, cleanupScope(record, false));
  const identities = runner.cleanupEvidence ?? proof?.identities;
  const system = proof?.system ?? macBootIdentity();
  if (identities || system) record.writerCleanup = { version: 1, scope, identities, system };
  else delete record.writerCleanup;
}

export function canObserveClaudeWriterCleanup(
  record: ClaudeRecord,
  runner?: ClaudeCleanupRunner,
): boolean {
  if (!legacyWriterFence(record)) return false;
  const proof = capturedCleanup(record);
  if (proof?.version === 2)
    return !runner || (!runner.isRetiring && runner.subagentEpoch === proof.launch);
  if (runner)
    return (
      runnerCleanupScopes.get(runner) === cleanupScope(record, false) &&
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
  if (proof?.version === 2) return true;
  if (proof?.identities !== undefined) return true;
  const system = bootIdentity();
  return Boolean(
    system &&
    (needsBootObservation(record, system) ||
      systemRestarted(proof?.system, system) ||
      bootOnly(proof, system)),
  );
}

function bootObservation(record: ClaudeRecord, system: MacBootIdentity): LegacyCleanupProof {
  return {
    version: 1,
    scope: cleanupScope(record),
    system,
    identities: readCleanupProof(record)?.identities,
  };
}

export type ClaudeCleanupAttempt = {
  reconcileId?: string;
  holdUnproven?: boolean;
  forWrite?: boolean;
  end?: () => void;
};

function rootGroupRemainders(proof: RootCleanupProof, system: MacBootIdentity | undefined) {
  if (
    !system ||
    proof.system?.machine !== system?.machine ||
    proof.system?.boot !== system?.boot ||
    !Number.isSafeInteger(proof.fencedAt) ||
    !macOwnedExitConfirmed([proof.root])
  )
    return undefined;
  return macOwnedGroupRemainders(proof.root, proof.fencedAt!);
}

export function claudeCanEndWriterRemainders(record: ClaudeRecord | null): boolean {
  if (!legacyWriterFence(record)) return false;
  const proof = capturedCleanup(record);
  if (proof?.version !== 2) return false;
  try {
    return !!rootGroupRemainders(proof, macBootIdentity())?.length;
  } catch {
    return false;
  }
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
    end?: () => void;
  },
): Promise<boolean> {
  if (
    original.released ||
    original.snapshot.status !== "outcome-unknown" ||
    !options.stillAllowed(original)
  )
    return false;
  let proof = capturedCleanup(original);
  const system = runner && proof?.version !== 2 ? undefined : macBootIdentity();
  if (system && needsBootObservation(original, system)) {
    // Compatibility: Older records have no proof. Record this boot under the lease
    // before allowing the session-level recovery path.
    const observed = bootObservation(original, system);
    original.writerCleanup = observed;
    options.save(original);
    // An unscoped legacy kill set must survive a fresh observation, but is not
    // used to release the fence in the same attempt that changed its scope.
    if (observed.identities !== undefined) return false;
    proof = capturedCleanup(original);
  }
  const sessionOnly = (record: ClaudeRecord) =>
    runner
      ? !runner.isRetiring &&
        runnerCleanupScopes.get(runner) === cleanupScope(record, false) &&
        runner.cleanupEvidence === undefined &&
        runner.cleanupRootExited === true
      : bootOnly(capturedCleanup(record), system);
  const exited = (record: ClaudeRecord) =>
    runner
      ? !runner.isRetiring &&
        runnerCleanupScopes.get(runner) === cleanupScope(record, false) &&
        (runner.cleanupExitObservation === "exited" ||
          macOwnedExitConfirmed(runner.cleanupEvidence))
      : previousTreeExited(capturedCleanup(record), system);
  const rootExited = () => {
    if (
      proof?.version !== 2 ||
      (runner && (runner.isRetiring || runner.subagentEpoch !== proof.launch))
    )
      return false;
    if (!proof.system || !system) throw new Error("claude-owner-check-unavailable");
    if (systemRestarted(proof.system, system)) return true;
    try {
      return (
        rootGroupRemainders(proof, system)?.length === 0 &&
        (proof.identities === undefined || macOwnedExitConfirmed(proof.identities))
      );
    } catch {
      throw new Error("claude-owner-check-unavailable");
    }
  };
  const rootProof = proof?.version === 2;
  const sessionProof = rootProof || (!exited(original) && sessionOnly(original));
  const mayRecover = (record: ClaudeRecord) =>
    rootProof ? rootExited() : sessionProof ? sessionOnly(record) : exited(record);
  const cleanupConfirmed = mayRecover(original);
  if (!cleanupConfirmed && !rootProof) return false;
  await options.verifyOwnership(sessionProof);
  if (!cleanupConfirmed && !options.end) return false;
  const current = options.read();
  if (
    !current ||
    !claudeOwnedWriterUnconfirmed(current) ||
    cleanupScope(current) !== cleanupScope(original) ||
    JSON.stringify(current.writerCleanup) !== JSON.stringify(original.writerCleanup) ||
    !options.stillAllowed(current)
  )
    return false;
  if (
    options.end &&
    proof?.version === 2 &&
    (!runner || runner.subagentEpoch === proof.launch) &&
    !runner?.isRetiring
  ) {
    try {
      const remaining = rootGroupRemainders(proof, system);
      if (remaining?.length) {
        options.end();
        stopMacOwnedGroupRemainders(proof.root, remaining);
      }
    } catch {
      throw new Error("claude-owner-check-unavailable");
    }
  }
  if (!mayRecover(current)) return false;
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
