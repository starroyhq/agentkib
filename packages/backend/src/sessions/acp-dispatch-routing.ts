import { enterWorkerProvider } from "../orchestration/worker-effect";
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
  enter?: EffectSourceCheck,
) {
  const dispatch = (prepare?: () => void) => {
    const permission = acpDispatchGuard(prepare, source);
    return enterWorkerProvider(enter, () => send(permission));
  };
  return traceWorker && source && guard ? traceWorker(dispatch, guard) : dispatch(guard);
}

/** Preserve the originating permit for each delegated ACP decision that can write. */
export function dispatchAcpDecision(
  operation: unknown,
  delegated: boolean,
  prepare?: () => void,
  source?: EffectSourceCheck,
) {
  return delegated && (operation === "approve" || operation === "stop")
    ? acpDispatchGuard(prepare, source)
    : prepare;
}
