import {
  withEffectPreparation,
  type EffectClock,
  type EffectSourceCheck,
} from "../managed/effect-permission";
import { LeadCallerAbandonedError } from "./lead-caller-abandoned";
import type { ServerResponse } from "node:http";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { recordLocalRuntimeTrace } from "../local-runtime-activity";
import { LOCAL_RUNTIME_TRACE_WORKER_METHOD } from "../local-runtime-trace";

/** In-process evidence for the synchronous native write fence. */
export type LeadCallerWait = {
  abandoned(): boolean;
  assertWaiting: EffectSourceCheck;
  /** Additional transport authority, when dispatch depends on a live source lease. */
  assertSource?: EffectSourceCheck;
  settle(): void;
};

export type LeadCallerSource = {
  prepare?(): boolean;
  current(clock?: EffectClock): boolean;
};

export function createLeadCallerWait(
  isAbandoned?: (clock?: EffectClock) => boolean,
): LeadCallerWait {
  const started = performance.now();
  let settled = false;
  const abandoned = (clock?: EffectClock) => settled || isAbandoned?.(clock) === true;
  return {
    abandoned,
    assertWaiting(clock) {
      if (!abandoned(clock)) return;
      recordLocalRuntimeTrace({
        kind: "request",
        method: LOCAL_RUNTIME_TRACE_WORKER_METHOD,
        operation: "worker_send",
        stage: "worker-caller-abandoned",
        durationMs: performance.now() - started,
        outcome: "failed",
        reason: REMOTE_ERROR_CODES.leadUnavailable,
      });
      throw new LeadCallerAbandonedError();
    },
    settle() {
      settled = true;
      isAbandoned = undefined;
    },
  };
}

function leadCallerWaitForResponse(
  response: ServerResponse,
  source?: LeadCallerSource,
): LeadCallerWait {
  let disconnected = response.destroyed && !response.writableFinished;
  let invalidated = false;
  const onClose = () => {
    if (!response.writableFinished) disconnected = true;
  };
  response.once("close", onClose);
  let detach: (() => void) | undefined = () => response.off("close", onClose);
  const callerWait = createLeadCallerWait((clock) => {
    if (!invalidated && source?.current(clock) === false) invalidated = true;
    return disconnected || invalidated;
  });
  const prepare = source?.prepare;
  const assertSource = prepare
    ? withEffectPreparation(() => {
        if (!invalidated && !prepare()) invalidated = true;
      }, callerWait.assertWaiting)
    : callerWait.assertWaiting;
  return {
    ...callerWait,
    ...(source && { assertSource }),
    settle() {
      callerWait.settle();
      detach?.();
      detach = undefined;
    },
  };
}

async function withLeadCallerWait<T>(
  callerWait: LeadCallerWait,
  action: (wait: LeadCallerWait) => Promise<T>,
): Promise<T> {
  try {
    return await action(callerWait);
  } finally {
    callerWait.settle();
  }
}

export function withLeadCallerWaitForResponse<T>(
  response: ServerResponse,
  action: (wait: LeadCallerWait) => Promise<T>,
  source?: LeadCallerSource,
): Promise<T> {
  return withLeadCallerWait(leadCallerWaitForResponse(response, source), action);
}

export function withInternalLeadCallerWait<T>(
  action: (wait: LeadCallerWait) => Promise<T>,
): Promise<T> {
  return withLeadCallerWait(createLeadCallerWait(), action);
}
