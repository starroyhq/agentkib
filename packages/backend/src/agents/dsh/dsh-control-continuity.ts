import type { DshBridgeServices } from "@agentkib/runtime-protocol";
import { EffectEpoch, sampleEffectClock, type EffectClock } from "../../managed/effect-permission";

type Runtime = {
  managed: boolean;
  lastSeen: number;
  lastSeenMonotonic: number;
  services: DshBridgeServices;
  states: ReadonlyMap<string, { live: boolean }>;
  summaries: ReadonlyMap<string, { live: boolean }>;
};

type Controller<R> = { runtime: R; loaded: boolean; cwd: string };
type Tracked<R> = { epoch: EffectEpoch; value: Controller<R> | undefined; users: number };

function canResume<R extends Runtime>(online: readonly R[], uniqueManaged: boolean) {
  const eligible = online.filter((runtime) => runtime.services.sessionController);
  const user = eligible.filter((runtime) => !runtime.managed);
  if (user.length) return user.length === 1 ? user[0] : undefined;
  return uniqueManaged && eligible.length > 1 ? undefined : eligible[0];
}

export function selectDshController<R extends Runtime>(
  online: readonly R[],
  id: string,
  loadedOnly: boolean,
): R | null {
  const loaded = online.filter(
    (runtime) => runtime.states.get(id)?.live || runtime.summaries.get(id)?.live,
  );
  if (loadedOnly) return loaded.length === 1 ? loaded[0]! : null;
  if (loaded.length)
    return loaded.sort(
      (a, b) => Number(a.managed) - Number(b.managed) || b.lastSeen - a.lastSeen,
    )[0]!;
  return canResume(online, false) ?? null;
}

/** One observed controller generation for all outstanding actions on the native session. */
export class DshControlContinuity<R extends Runtime> {
  readonly #watched = new Map<string, Tracked<R>>();
  #changes = 0;

  constructor(
    private readonly target: (id: string) => { cwd: string } | undefined,
    private readonly offlineMs: number,
  ) {}

  change<T>(update: () => T, observed: () => void): T {
    this.#changes++;
    try {
      return update();
    } finally {
      try {
        observed();
      } finally {
        this.#changes--;
      }
    }
  }

  #read(id: string, online: readonly R[]): Controller<R> | undefined {
    const row = this.target(id);
    if (!row) return;
    const loaded = online.filter(
      (runtime) => runtime.states.get(id)?.live ?? runtime.summaries.get(id)?.live,
    );
    const runtime =
      loaded.length === 0 ? canResume(online, true) : loaded.length === 1 ? loaded[0] : undefined;
    if (runtime?.services.sessionController)
      return { runtime, loaded: loaded.length === 1, cwd: row.cwd };
  }

  #connected(online: readonly R[], clock: EffectClock) {
    return online.filter((runtime) => {
      const wallAge = clock.wall - runtime.lastSeen;
      const awakeAge = clock.monotonic - runtime.lastSeenMonotonic;
      return (
        wallAge >= 0 && wallAge <= this.offlineMs && awakeAge >= 0 && awakeAge <= this.offlineMs
      );
    });
  }

  observe(online: readonly R[], clock: EffectClock, complete = false) {
    if (!this.#watched.size) return;
    const connected = this.#connected(online, clock);
    const published = complete || this.#changes === 0;
    for (const [id, tracked] of this.#watched) {
      const before = tracked.value;
      // An unfinished report cannot select a controller, but an observed outage is conclusive.
      if (!published && (!before || connected.includes(before.runtime))) continue;
      const after = published ? this.#read(id, connected) : undefined;
      if (
        before?.runtime !== after?.runtime ||
        before?.cwd !== after?.cwd ||
        (before?.loaded && !after?.loaded)
      )
        tracked.epoch.invalidate();
      tracked.value = after;
    }
  }

  capture(id: string, runtime: R, online: readonly R[], requireLoaded = false) {
    if (this.#changes) return;
    const clock = sampleEffectClock();
    this.observe(online, clock);
    const value = this.#read(id, this.#connected(online, clock));
    if (value?.runtime !== runtime || (requireLoaded && !value.loaded)) return;
    let tracked = this.#watched.get(id);
    if (!tracked) {
      tracked = { epoch: new EffectEpoch(), value, users: 0 };
      this.#watched.set(id, tracked);
    }
    const current = tracked.epoch.capture();
    tracked.users++;
    return {
      current: () => this.#changes === 0 && current(),
      release: () => {
        if (--tracked.users === 0) this.#watched.delete(id);
      },
    };
  }
}
