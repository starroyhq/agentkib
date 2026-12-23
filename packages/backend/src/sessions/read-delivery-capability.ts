import { HostReadRefusal, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { QueueReadWitness } from "./queue-read-world";
import { readDeliveryObservation, type ReadDeliveryObservation } from "./read-delivery-observation";

export type CapabilityReadClaim = {
  readonly sessionId: string;
  output?: Readonly<{ sessionId: string }>;
};

function unavailable() {
  return new HostReadRefusal(REMOTE_ERROR_CODES.sessionUnavailable, "ineligible");
}

export function readDeliveryNow(): number {
  return Number(process.hrtime.bigint() / 1_000_000n);
}

/** One private observation may seal only its own immutable projected result. */
export async function readProtectedCapability<T extends { sessionId: string }>(
  witness: QueueReadWitness,
  sessionId: string,
  project: () => Promise<T>,
): Promise<T> {
  const observation = readDeliveryObservation.getStore();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (observation) {
      if (observation.closed || observation.capability || observation.witness) throw unavailable();
      observation.witness = witness;
      observation.capability = { sessionId };
    }
    const remaining =
      observation?.collectionDeadline === undefined
        ? undefined
        : observation.collectionDeadline - readDeliveryNow();
    if (remaining !== undefined && remaining <= 0) throw unavailable();
    const reading = project();
    const result =
      remaining === undefined
        ? await reading
        : await Promise.race([
            reading,
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(unavailable()), remaining);
              timer.unref();
            }),
          ]);
    if (result.sessionId !== sessionId || !witness.current()) throw unavailable();
    if (observation?.capability) observation.capability.output = Object.freeze(result);
    return result;
  } catch (error) {
    witness.close();
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    if (!observation) witness.close();
  }
}

export function assertProjectedCapability(
  observation: ReadDeliveryObservation,
  result: unknown,
  scoped: boolean,
): void {
  const claim = observation.capability;
  if (!claim) {
    if (observation.capabilityRequired) throw unavailable();
    return;
  }
  const output =
    scoped && result && typeof result === "object" && "result" in result ? result.result : result;
  if (!claim.output || claim.output !== output) throw unavailable();
}
