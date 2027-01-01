import { AsyncLocalStorage } from "node:async_hooks";
import {
  combineEffectSources,
  includesEffectSource,
  type EffectSourceCheck,
} from "../../managed/effect-permission";
import { LeadCallerAbandonedError } from "../../orchestration/lead-caller-abandoned";

type StopAuthority = {
  readonly source: EffectSourceCheck;
  readonly turnId: string | undefined;
  available: boolean;
};

const workerStop = new AsyncLocalStorage<StopAuthority>();

function refuseStop(): never {
  throw new LeadCallerAbandonedError();
}

/** Only the Provider's delegated ingress can establish this route. */
export function runWithCodexWorkerStop<T>(
  turnId: string | undefined,
  source: EffectSourceCheck | undefined,
  apply: () => Promise<T>,
): Promise<T> {
  if (!source) refuseStop();
  const action: StopAuthority = { source, turnId, available: true };
  return workerStop.run(action, async () => {
    try {
      return await apply();
    } finally {
      action.available = false;
    }
  });
}

/** Missing evidence stays a definite refusal even before the native step. */
export function codexWorkerStopControlSource(
  source?: EffectSourceCheck,
): EffectSourceCheck | undefined {
  const action = workerStop.getStore();
  return !action || (source && includesEffectSource(source, action.source)) ? source : refuseStop;
}

/** A delegated interruption cannot use the transport's ordinary request without its original source. */
export function codexWorkerStopWriteSource(
  method: string,
  params: unknown,
  source?: EffectSourceCheck,
): EffectSourceCheck | undefined {
  const action = workerStop.getStore();
  if (!action) return source;
  const key =
    method === "turn/interrupt"
      ? "turnId"
      : method === "thread-follower-interrupt-turn"
        ? "expectedTurnId"
        : undefined;
  if (!key) return source;
  if (
    !source ||
    !includesEffectSource(source, action.source) ||
    !action.turnId ||
    typeof params !== "object" ||
    params === null ||
    (params as Record<string, unknown>)[key] !== action.turnId
  )
    return refuseStop;
  const consume = () => {
    if (!action.available) refuseStop();
    action.available = false;
  };
  return combineEffectSources(source, consume);
}
