import { AsyncLocalStorage } from "node:async_hooks";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { recordLocalRuntimeTrace } from "../local-runtime-activity";
import { LOCAL_RUNTIME_TRACE_WORKER_METHOD } from "../local-runtime-trace";

type PersonStop = { requestId: string; dispatched(): void };
const personStop = new AsyncLocalStorage<PersonStop>();

export function withPersonStop<
  Request extends { operation?: unknown; sessionId?: unknown; requestId?: unknown },
  Result,
>(
  request: Request,
  run: (request: Request) => Result,
  notify?: (sessionId: string, operation: "stop", dispatched: true) => void,
): Result {
  const { operation, sessionId, requestId } = request;
  if (operation !== "stop" || typeof sessionId !== "string" || typeof requestId !== "string")
    return run(request);
  let observed = false;
  return personStop.run(
    {
      requestId,
      dispatched() {
        if (observed) return;
        observed = true;
        notify?.(sessionId, "stop", true);
      },
    },
    () => run(request),
  );
}

/** The terminal bridge can dispatch a prepared receipt from a later poll request. */
export function capturePersonStop(requestId: string): (() => void) | undefined {
  const stop = personStop.getStore();
  return stop?.requestId === requestId ? stop.dispatched : undefined;
}

/** Add an effect only to a stop already identified as a person's control. */
export function withPersonStopEffect<Result>(
  request: unknown,
  run: () => Result,
  effect: (sessionId: string) => void,
): Result {
  if (!request || typeof request !== "object" || !("requestId" in request)) return run();
  const dispatch =
    typeof request.requestId === "string" ? capturePersonStop(request.requestId) : undefined;
  return dispatch
    ? withPersonStop(request, run, (sessionId) => {
        const started = performance.now();
        try {
          effect(sessionId);
        } catch {
          // The native stop still has to be sent after its dispatch receipt is committed.
          recordLocalRuntimeTrace({
            kind: "request",
            method: LOCAL_RUNTIME_TRACE_WORKER_METHOD,
            operation: "worker_stop",
            stage: "worker-bookkeeping",
            durationMs: performance.now() - started,
            outcome: "failed",
            reason: REMOTE_ERROR_CODES.workerControlRecordFailed,
          });
        }
        dispatch();
      })
    : run();
}
