import type { EffectClock, EffectSourceCheck } from "../managed/effect-permission";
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

export function createLeadCallerWait(
  isAbandoned?: (clock?: EffectClock) => boolean,
): LeadCallerWait {
  const started = performance.now();
  const abandoned = (clock?: EffectClock) => isAbandoned?.(clock) === true;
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
      isAbandoned = undefined;
    },
  };
}

function leadCallerWaitForResponse(
  response: ServerResponse,
  stillAuthorized?: (clock?: EffectClock) => boolean,
): LeadCallerWait {
  let disconnected = response.destroyed && !response.writableFinished;
  const onClose = () => {
    if (!response.writableFinished) disconnected = true;
  };
  response.once("close", onClose);
  let detach: (() => void) | undefined = () => response.off("close", onClose);
  const callerWait = createLeadCallerWait(
    (clock) => disconnected || stillAuthorized?.(clock) === false,
  );
  return {
    ...callerWait,
    ...(stillAuthorized && { assertSource: callerWait.assertWaiting }),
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
  stillAuthorized?: (clock?: EffectClock) => boolean,
): Promise<T> {
  return withLeadCallerWait(leadCallerWaitForResponse(response, stillAuthorized), action);
}

export function withInternalLeadCallerWait<T>(
  action: (wait: LeadCallerWait) => Promise<T>,
): Promise<T> {
  return withLeadCallerWait(createLeadCallerWait(), action);
}
