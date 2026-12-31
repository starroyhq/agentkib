import type { EffectSourceCheck } from "../managed/effect-permission";
import { acpDispatchGuard, type AcpDispatchGuard } from "../agents/acp/prompt-dispatch";

/** Preserve the first Worker prompt source through optional provider preflight tracing. */
export function dispatchAcpSend(
  send: (guard?: AcpDispatchGuard) => Promise<unknown>,
  guard: (() => void) | undefined,
  source: EffectSourceCheck | undefined,
  traceWorker?: (
    dispatch: (check: () => void) => Promise<unknown>,
    checkAssignment: () => void,
  ) => Promise<unknown>,
) {
  const dispatch = (prepare?: () => void) => send(acpDispatchGuard(prepare, source));
  return traceWorker && source && guard ? traceWorker(dispatch, guard) : dispatch(guard);
}
