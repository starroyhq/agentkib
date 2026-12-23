import { AsyncLocalStorage } from "node:async_hooks";
import type { QueueReadWitness } from "./queue-read-world";
import type { ReadDeliveryDatabase } from "./read-delivery-database";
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

export type ReadDeliveryObservation = {
  witness?: QueueReadWitness;
  required?: true;
  scope?: { sessionId: string; workspaceId: string };
  directories?: Map<ReadDeliveryDirectory["role"], ReadDeliveryDirectory>;
  storage?: readonly ReadDeliveryDatabase[];
  kind?: ReadDeliverySourceKind;
  executables?: { proof: ReadDeliveryExecutables; current: () => boolean };
};

export const readDeliveryObservation = new AsyncLocalStorage<ReadDeliveryObservation>();

/** Transfer the original witness at provider exit, including after asynchronous native reads. */
export function closeOrTransferQueueRead(witness: QueueReadWitness): void {
  const observation = readDeliveryObservation.getStore();
  if (!observation || observation.witness) witness.close();
  else observation.witness = witness;
}

export function requireReadDeliveryObservation(): void {
  const observation = readDeliveryObservation.getStore();
  if (observation) observation.required = true;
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
    !executables.current() ||
    (observation.executables && observation.executables !== executables)
  )
    throw executableEvidenceUnavailable();
  observation.executables = executables;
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
      storage: Object.freeze(observation.storage.map((database) => Object.freeze({ ...database }))),
      directories: Object.freeze(
        [...(observation.directories?.values() ?? [])].map((directory) =>
          Object.freeze({ ...directory }),
        ),
      ),
    });
  }
}
