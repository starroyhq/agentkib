/** One sample for all effects at the same point of application. */
export type EffectClock = Readonly<{ wall: number; monotonic: number }>;

export type EffectSourceCheck = (clock?: EffectClock) => void;

const preparations = new WeakMap<EffectSourceCheck, () => void>();
const dependencies = new WeakMap<EffectSourceCheck, readonly EffectSourceCheck[]>();

/** Verify that this exact source was forwarded, even when additional checks were composed. */
export function includesEffectSource(check: EffectSourceCheck, source: EffectSourceCheck): boolean {
  return (
    check === source ||
    !!dependencies.get(check)?.some((entry) => includesEffectSource(entry, source))
  );
}

/** Separate the (possibly slow) route check from the time and continuity check. */
export function withEffectPreparation(
  prepare: () => void,
  source?: EffectSourceCheck,
): EffectSourceCheck {
  const check: EffectSourceCheck = (clock) => {
    if (!clock) prepare();
    source?.(clock);
  };
  if (source) dependencies.set(check, [source]);
  const underlying = source && preparations.get(source);
  preparations.set(
    check,
    underlying
      ? () => {
          prepare();
          underlying();
        }
      : prepare,
  );
  return check;
}

/** A dependency scoped to the host fact that can actually change. */
export class EffectEpoch {
  #generation = {};
  #changing = 0;
  #uncertain = false;

  get blocked(): boolean {
    return this.#changing > 0 || this.#uncertain;
  }

  capture(): () => boolean {
    if (this.blocked) return () => false;
    const generation = this.#generation;
    return () => !this.#changing && !this.#uncertain && this.#generation === generation;
  }

  invalidate(): void {
    this.#generation = {};
  }

  beginChange(): (outcome: "committed" | "rolled-back" | "unknown") => void {
    this.#changing++;
    let pending = true;
    return (outcome) => {
      if (!pending) return;
      pending = false;
      if (outcome !== "rolled-back") this.invalidate();
      if (outcome === "unknown") this.#uncertain = true;
      this.#changing--;
    };
  }
}

export function combineEffectSources(
  first: EffectSourceCheck,
  ...checks: (EffectSourceCheck | undefined)[]
): EffectSourceCheck;
export function combineEffectSources(
  ...checks: (EffectSourceCheck | undefined)[]
): EffectSourceCheck | undefined;
export function combineEffectSources(
  ...checks: (EffectSourceCheck | undefined)[]
): EffectSourceCheck | undefined {
  const sources = checks.filter((check): check is EffectSourceCheck => check !== undefined);
  if (sources.length <= 1) return sources[0];
  const prepare = () => {
    for (const source of sources) preparations.get(source)?.();
  };
  const verify = (clock?: EffectClock) => {
    if (!clock) prepare();
    const observed = clock ?? sampleEffectClock();
    for (const source of sources) source(observed);
  };
  preparations.set(verify, prepare);
  dependencies.set(verify, sources);
  return verify;
}

export function sampleEffectClock(): EffectClock {
  const monotonic = performance.now();
  return { wall: Date.now(), monotonic };
}

export function assertEffectSources(checks: readonly EffectSourceCheck[]) {
  if (!checks.length) return;
  for (const check of checks) preparations.get(check)?.();
  const clock = sampleEffectClock();
  for (const check of checks) check(clock);
}

const delivered = new WeakSet<EffectDelivery>();

/** One physical handoff, independent of earlier registration and commit checks. */
export class EffectDelivery {
  get pending(): boolean {
    return !delivered.has(this);
  }
}

/** Prepare outside the handoff, then consume the whole effect before entering its write primitive. */
export function deliverEffect<T>(
  checks: readonly EffectSourceCheck[],
  handoff: () => T,
  deliveries: readonly EffectDelivery[] = [],
): T {
  const unique = new Set(deliveries);
  if (unique.size !== deliveries.length) throw new Error("not-dispatched");
  assertEffectSources(checks);
  for (const delivery of unique) if (!delivery.pending) throw new Error("not-dispatched");
  for (const delivery of unique) delivered.add(delivery);
  return handoff();
}

export function mapEffectRejection(
  source: EffectSourceCheck,
  map: (error: unknown) => unknown,
): EffectSourceCheck {
  const mapped =
    (verify: EffectSourceCheck): EffectSourceCheck =>
    (clock) => {
      try {
        verify(clock);
      } catch (error) {
        throw map(error);
      }
    };
  const check = mapped(source);
  const prepare = preparations.get(source);
  if (prepare) preparations.set(check, mapped(prepare));
  return check;
}
