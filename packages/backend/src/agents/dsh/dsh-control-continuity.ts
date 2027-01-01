import type { DshBridgeCommand, DshBridgeServices } from "@agentkib/runtime-protocol";
import { EffectEpoch, sampleEffectClock, type EffectClock } from "../../managed/effect-permission";
import type { DshWriterStatus } from "./dsh-writer";

type Runtime = {
  managed: boolean;
  lastSeen: number;
  lastSeenMonotonic: number;
  services: DshBridgeServices;
  states: ReadonlyMap<string, { live: boolean; status: string; turn?: number | null }>;
  summaries: ReadonlyMap<string, { live: boolean }>;
};

type Controller<R> = { runtime: R; loaded: boolean; cwd: string; runningTurn: number | null };
type Tracked<R> = {
  epoch: EffectEpoch;
  turn: EffectEpoch;
  coldWriter: EffectEpoch;
  value: Controller<R> | undefined;
  users: number;
};
type Selection = { kind: "loaded" } | { kind: "delivery" } | { kind: "running-turn"; turn: number };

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
    if (runtime?.services.sessionController) {
      const state = runtime.states.get(id);
      const runningTurn = state?.live && state.status === "running" ? (state.turn ?? null) : null;
      return { runtime, loaded: loaded.length === 1, cwd: row.cwd, runningTurn };
    }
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
      if (before?.runningTurn !== after?.runningTurn) tracked.turn.invalidate();
      tracked.value = after;
    }
  }

  observeWriter(id: string, cwd: string, read: () => DshWriterStatus | undefined) {
    const status = read();
    if (status === "held") {
      const tracked = this.#watched.get(id);
      if (tracked?.value?.cwd === cwd) tracked.coldWriter.invalidate();
    }
    return status;
  }

  captureCommand(
    id: string,
    runtime: R,
    online: () => readonly R[],
    command: DshBridgeCommand,
    turn: number | null,
  ) {
    const steers =
      (command.type === "prompt" && command.mode === "steer") ||
      (command.type === "queue" && command.action.kind === "steer");
    if (command.type === "cancel-turn")
      return (
        this.capture(id, runtime, online(), { kind: "running-turn", turn: command.turn }) ?? null
      );
    if (steers)
      return turn === null
        ? null
        : (this.capture(id, runtime, online(), { kind: "running-turn", turn }) ?? null);
    if (command.type === "prompt" || command.type === "idle-prompt" || command.type === "answer")
      return this.capture(id, runtime, online(), { kind: "delivery" }) ?? null;
  }

  capture(id: string, runtime: R, online: readonly R[], selection: Selection) {
    if (this.#changes) return;
    const clock = sampleEffectClock();
    this.observe(online, clock);
    const value = this.#read(id, this.#connected(online, clock));
    if (
      value?.runtime !== runtime ||
      (selection.kind === "loaded" && !value.loaded) ||
      (selection.kind === "running-turn" && value.runningTurn !== selection.turn)
    )
      return;
    let tracked = this.#watched.get(id);
    if (!tracked) {
      tracked = {
        epoch: new EffectEpoch(),
        turn: new EffectEpoch(),
        coldWriter: new EffectEpoch(),
        value,
        users: 0,
      };
      this.#watched.set(id, tracked);
    }
    const current = tracked.epoch.capture();
    const turnCurrent = selection.kind === "running-turn" ? tracked.turn.capture() : undefined;
    const writerCurrent =
      selection.kind === "delivery" && !value.runtime.states.get(id)?.live
        ? tracked.coldWriter.capture()
        : undefined;
    tracked.users++;
    return {
      current: () =>
        this.#changes === 0 &&
        current() &&
        (turnCurrent?.() ?? true) &&
        (writerCurrent?.() ?? true),
      release: () => {
        if (--tracked.users === 0) this.#watched.delete(id);
      },
    };
  }
}
