import { AsyncLocalStorage } from "node:async_hooks";
import type { CapabilityReadClaim } from "./read-delivery-capability";
import type { QueueReadWitness } from "./queue-read-world";
import type { ReadDeliveryDatabase } from "./read-delivery-database";
import type { ReadDeliveryDirectoryRelation } from "./read-delivery-directory-relations";
import type { ReadDeliveryHistory } from "./read-delivery-history";
import type { ReadDeliveryLease } from "./read-delivery-lease";
import {
  executableEvidenceUnavailable,
  type ReadDeliveryExecutables,
} from "./read-delivery-executable";
import { HostReadRefusal, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import {
  sameReadDeliveryDirectory,
  type ReadDeliveryDirectory,
  type ReadDeliverySource,
  type ReadDeliverySourceKind,
} from "./read-delivery-source";

import type { DeleteProtectionDecision } from "./read-delivery-ipc";

type ExternalReadEvidence<T> = { proof: T; current: () => boolean };

export type ReadDeliveryObservation = {
  closed?: true;
  witness?: QueueReadWitness;
  capability?: CapabilityReadClaim;
  capabilityRequired?: true;
  collectionDeadline?: number;
  required?: true;
  scope?: { sessionId: string; workspaceId: string };
  directories?: Map<ReadDeliveryDirectory["role"], ReadDeliveryDirectory>;
  directoryRelations?: ExternalReadEvidence<readonly ReadDeliveryDirectoryRelation[]>;
  storage?: readonly ReadDeliveryDatabase[];
  kind?: ReadDeliverySourceKind;
  executables?: ExternalReadEvidence<ReadDeliveryExecutables>;
  credentials?: ExternalReadEvidence<ReadDeliveryExecutables | undefined>;
  needsDeleteProtection?: true;
  deleteProtection?: {
    decision: DeleteProtectionDecision;
    current: () => boolean;
    close: () => void;
    aliasHistory?: ReadDeliveryHistory;
  };
  settings?: ExternalReadEvidence<ReadDeliveryExecutables>;
  history?: ExternalReadEvidence<ReadDeliveryHistory | undefined>;
  lease?: ReadDeliveryLease;
  deadline?: ReadDeliverySource["deadline"];
};

export const readDeliveryObservation = new AsyncLocalStorage<ReadDeliveryObservation>();

/** Transfer the original witness at provider exit, including after asynchronous native reads. */
export function closeOrTransferQueueRead(witness: QueueReadWitness): void {
  const observation = readDeliveryObservation.getStore();
  if (!observation || observation.closed || observation.witness) witness.close();
  else observation.witness = witness;
}

export function requireReadDeliveryObservation(kind?: "capabilities"): void {
  const observation = readDeliveryObservation.getStore();
  if (!observation) return;
  observation.required = true;
  if (kind === "capabilities") observation.capabilityRequired = true;
}

export function captureReadDeliveryScope(sessionId: string, workspaceId: string): void {
  const observation = readDeliveryObservation.getStore();
  if (!observation) return;
  const scope = observation.scope;
  if (scope && (scope.sessionId !== sessionId || scope.workspaceId !== workspaceId))
    throw new HostReadRefusal(REMOTE_ERROR_CODES.sessionUnavailable, "ineligible");
  observation.scope = { sessionId, workspaceId };
}

export function captureReadDeliveryDirectories(...directories: ReadDeliveryDirectory[]): void {
  const observation = readDeliveryObservation.getStore();
  if (!observation) return;
  const sources = (observation.directories ??= new Map());
  for (const directory of directories) {
    const previous = sources.get(directory.role);
    if (!previous) sources.set(directory.role, directory);
    else if (previous.entry !== directory.entry || !sameReadDeliveryDirectory(previous, directory))
      throw new HostReadRefusal(REMOTE_ERROR_CODES.sessionUnavailable, "ineligible");
  }
}

export function originalReadDeliveryDirectory(role: ReadDeliveryDirectory["role"]) {
  return readDeliveryObservation.getStore()?.directories?.get(role);
}

export function captureReadDeliveryDirectoryRelations(
  evidence: NonNullable<ReadDeliveryObservation["directoryRelations"]>,
): void {
  const observation = readDeliveryObservation.getStore();
  if (!observation) return;
  const previous = observation.directoryRelations;
  if (!previous) {
    observation.directoryRelations = evidence;
    return;
  }
  const proof = Object.freeze([...previous.proof, ...evidence.proof]);
  observation.directoryRelations = {
    proof,
    current: () => previous.current() && evidence.current(),
  };
}

export function captureReadDeliveryStorage(storage: readonly ReadDeliveryDatabase[]): void {
  const observation = readDeliveryObservation.getStore();
  if (observation) observation.storage = storage;
}

export function captureReadDeliveryExecutables(
  executables: NonNullable<ReadDeliveryObservation["executables"]>,
): void {
  const observation = readDeliveryObservation.getStore();
  if (!observation) return;
  if (
    executables.current() === false ||
    (observation.executables && observation.executables !== executables)
  )
    throw executableEvidenceUnavailable();
  observation.executables = executables;
}

export function captureReadDeliveryCredentials(evidence: {
  proof?: ReadDeliveryExecutables;
  current: () => boolean;
}): void {
  const observation = readDeliveryObservation.getStore();
  if (!observation) return;
  const previous = observation.credentials;
  if (previous && JSON.stringify(previous.proof) !== JSON.stringify(evidence.proof))
    throw executableEvidenceUnavailable();
  observation.credentials = {
    proof: evidence.proof,
    current: () => previous?.current() !== false && evidence.current(),
  };
}

export function needsReadDeliveryDeleteProtection(): boolean {
  return readDeliveryObservation.getStore()?.needsDeleteProtection === true;
}

export function captureReadDeliveryDeleteProtection(
  evidence: NonNullable<ReadDeliveryObservation["deleteProtection"]>,
): void {
  const observation = readDeliveryObservation.getStore();
  if (!observation?.needsDeleteProtection || observation.closed || observation.deleteProtection) {
    evidence.close();
    throw executableEvidenceUnavailable();
  }
  observation.deleteProtection = evidence;
}

export function closeReadDeliveryObservation(observation: ReadDeliveryObservation): void {
  if (observation.closed) return;
  observation.closed = true;
  observation.witness?.close();
  observation.deleteProtection?.close();
}

export function captureReadDeliverySettings(
  evidence: NonNullable<ReadDeliveryObservation["settings"]>,
): void {
  const observation = readDeliveryObservation.getStore();
  if (!observation) return;
  if (observation.settings) throw executableEvidenceUnavailable();
  observation.settings = evidence;
}

export function captureReadDeliveryHistory(evidence: {
  proof?: ReadDeliveryHistory;
  current: () => boolean;
}): void {
  const observation = readDeliveryObservation.getStore();
  if (!observation) return;
  const previous = observation.history;
  if (
    previous?.proof &&
    evidence.proof &&
    JSON.stringify(previous.proof) !== JSON.stringify(evidence.proof)
  )
    throw executableEvidenceUnavailable();
  observation.history = {
    proof: previous?.proof ?? evidence.proof,
    current: () => previous?.current() !== false && evidence.current(),
  };
}

export function captureReadDeliveryLease(lease: ReadDeliveryLease): void {
  const observation = readDeliveryObservation.getStore();
  if (!observation) return;
  if (observation.lease && JSON.stringify(observation.lease) !== JSON.stringify(lease))
    throw executableEvidenceUnavailable();
  observation.lease = lease;
}

export function captureReadDeliveryDeadline(until: number, blocked: boolean): void {
  const observation = readDeliveryObservation.getStore();
  if (!observation) return;
  if (
    observation.deadline &&
    (observation.deadline.until !== until || observation.deadline.blocked !== blocked)
  )
    throw executableEvidenceUnavailable();
  observation.deadline = { until, blocked };
}

export function readDeliveryObservationCurrent(
  observation: ReadDeliveryObservation,
  retainedOnly = false,
): boolean {
  return (
    (retainedOnly && observation.capability
      ? observation.witness?.retained()
      : observation.witness?.current()) === true &&
    observation.executables?.current() !== false &&
    observation.credentials?.current() !== false &&
    observation.deleteProtection?.current() !== false &&
    observation.history?.current() !== false &&
    observation.directoryRelations?.current() !== false &&
    observation.settings?.current() !== false
  );
}

export function setReadDeliverySourceKind(kind: ReadDeliverySourceKind): void {
  const observation = readDeliveryObservation.getStore();
  if (observation) observation.kind = kind;
}

export function readDeliverySource(
  observation: ReadDeliveryObservation,
): ReadDeliverySource | undefined {
  if (observation.kind && observation.scope && observation.storage) {
    return Object.freeze({
      ...observation.scope,
      kind: observation.kind,
      ...(observation.executables && { executables: observation.executables.proof }),
      ...(observation.settings && { settingsFiles: observation.settings.proof }),
      ...(observation.credentials?.proof && { credentialFiles: observation.credentials.proof }),
      ...(observation.history?.proof && { nativeHistory: observation.history.proof }),
      ...(observation.directoryRelations && {
        directoryRelations: observation.directoryRelations.proof,
      }),
      ...(observation.deleteProtection?.aliasHistory && {
        aliasHistory: observation.deleteProtection.aliasHistory,
      }),
      ...(observation.lease && { nativeLease: observation.lease }),
      ...(observation.deadline && { deadline: observation.deadline }),
      storage: Object.freeze(observation.storage.map((database) => Object.freeze({ ...database }))),
      directories: Object.freeze(
        [...(observation.directories?.values() ?? [])].map((directory) =>
          Object.freeze({ ...directory }),
        ),
      ),
    });
  }
}
