import type { ServerResponse } from "node:http";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { recordLocalRuntimeTrace } from "../local-runtime-activity";
import { LOCAL_RUNTIME_TRACE_WORKER_METHOD } from "../local-runtime-trace";

/** In-process evidence for the synchronous native write fence. */
export type LeadCallerWait = {
  abandoned(): boolean;
  assertWaiting(): void;
  /** Additional transport authority, when dispatch depends on a live source lease. */
  assertSource?(): void;
  settle(): void;
};

export class LeadCallerAbandonedError extends Error {
  constructor() {
    super(REMOTE_ERROR_CODES.leadUnavailable);
  }
}

export function createLeadCallerWait(isAbandoned?: () => boolean): LeadCallerWait {
  const started = performance.now();
  const abandoned = () => isAbandoned?.() === true;
  return {
    abandoned,
    assertWaiting() {
      if (!abandoned()) return;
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

/** A deferred write commits when the wait is accepted, before the caller receives its reply. */
export function refuseAbandonedLeadCaller<T>(
  wait: LeadCallerWait | undefined,
  refuse: (reason: string) => T,
): T | undefined {
  try {
    wait?.assertWaiting();
  } catch (error) {
    if (!(error instanceof Error) || error.message !== REMOTE_ERROR_CODES.leadUnavailable)
      throw error;
    return refuse(REMOTE_ERROR_CODES.leadUnavailable);
  }
}

function leadCallerWaitForResponse(
  response: ServerResponse,
  stillAuthorized?: () => boolean,
): LeadCallerWait {
  let disconnected = response.destroyed && !response.writableFinished;
  const onClose = () => {
    if (!response.writableFinished) disconnected = true;
  };
  response.once("close", onClose);
  let detach: (() => void) | undefined = () => response.off("close", onClose);
  const callerWait = createLeadCallerWait(() => disconnected || stillAuthorized?.() === false);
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
  stillAuthorized?: () => boolean,
): Promise<T> {
  return withLeadCallerWait(leadCallerWaitForResponse(response, stillAuthorized), action);
}

export function withInternalLeadCallerWait<T>(
  action: (wait: LeadCallerWait) => Promise<T>,
): Promise<T> {
  return withLeadCallerWait(createLeadCallerWait(), action);
}
