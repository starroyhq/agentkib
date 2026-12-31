/** One sample for all effects at the same point of application. */
export type EffectClock = Readonly<{ wall: number; monotonic: number }>;

export type EffectSourceCheck = (clock?: EffectClock) => void;

const preparations = new WeakMap<EffectSourceCheck, () => void>();

/** Separate the (possibly slow) route check from the time and continuity check. */
export function withEffectPreparation(
  prepare: () => void,
  source?: EffectSourceCheck,
): EffectSourceCheck {
  const check: EffectSourceCheck = (clock) => {
    if (!clock) prepare();
    source?.(clock);
  };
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
