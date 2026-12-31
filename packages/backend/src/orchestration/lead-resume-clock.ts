import { REMOTE_ERROR_CODES as codes } from "@agentkib/runtime-protocol";

export type LeadResumeClockSample = Readonly<{ wall: number; monotonic: number }>;

export type PairedLeadResumeTime = {
  epoch: string;
  expiresAt: number;
  dispatchUntil?: number;
  received?: LeadResumeClockSample;
};

export function sampleLeadResumeClock(): LeadResumeClockSample {
  const monotonic = performance.now();
  return { wall: Date.now(), monotonic };
}

function monotonicDeadline(deadline: number, sample: LeadResumeClockSample): number {
  return sample.monotonic + (deadline - sample.wall);
}

export class LeadResumeAuthorizationClock {
  // These observations share the lifetime of the runtime's signing key.
  readonly #deadlines = new Map<string, number>();

  require(
    deviceId: string,
    paired: PairedLeadResumeTime,
    clock: LeadResumeClockSample,
    before?: LeadResumeClockSample,
  ) {
    const { epoch, expiresAt, dispatchUntil, received } = paired;
    const key = JSON.stringify([deviceId, epoch, expiresAt]);
    // A new read or click may tighten this grant's deadline, never prolong it.
    const deadline = Math.min(
      this.#deadlines.get(key) ?? Infinity,
      monotonicDeadline(expiresAt, clock),
      received ? monotonicDeadline(expiresAt, received) : Infinity,
    );
    if (clock.monotonic >= deadline) {
      this.#deadlines.set(key, -Infinity);
      throw new Error(codes.accessEnded);
    }
    this.#deadlines.set(key, deadline);

    // A missed dispatch budget only ends this attempt.
    if (
      dispatchUntil !== undefined &&
      (clock.wall >= dispatchUntil ||
        (received && clock.monotonic >= monotonicDeadline(dispatchUntil, received)))
    )
      throw new Error(codes.staleState);
    const movedBack = (other: LeadResumeClockSample) =>
      clock.wall < other.wall || clock.monotonic < other.monotonic;
    if ((received && movedBack(received)) || (before && movedBack(before)))
      throw new Error(codes.staleState);
  }
}
