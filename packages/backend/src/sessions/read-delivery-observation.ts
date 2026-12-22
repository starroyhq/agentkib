import { AsyncLocalStorage } from "node:async_hooks";
import type { QueueReadWitness } from "./queue-read-world";
import type { ReadDeliverySource } from "./read-delivery-ipc";

export type ReadDeliveryObservation = {
  witness?: QueueReadWitness;
  source?: ReadDeliverySource;
};

export const readDeliveryObservation = new AsyncLocalStorage<ReadDeliveryObservation>();

/** Transfer the original witness at provider exit, including after asynchronous native reads. */
export function closeOrTransferQueueRead(witness: QueueReadWitness): void {
  const observation = readDeliveryObservation.getStore();
  if (!observation || observation.witness) witness.close();
  else observation.witness = witness;
}

export function captureReadDeliverySource(source: ReadDeliverySource): void {
  const observation = readDeliveryObservation.getStore();
  if (observation && !observation.source)
    observation.source = { homeEntry: source.homeEntry, homeIdentity: source.homeIdentity };
}
