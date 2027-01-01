import { runWithAcpWriteAuthority } from "../agents/acp/write-authority";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { enterWorkerProvider } from "../orchestration/worker-effect";
import type { EffectSourceCheck } from "../managed/effect-permission";
import { acpDispatchGuard, type AcpDispatchGuard } from "../agents/acp/prompt-dispatch";

type AcpSendAuthority = "personal" | { source: EffectSourceCheck | undefined };

function requireAcpSource(source: EffectSourceCheck | undefined): EffectSourceCheck {
  if (!source) throw new Error(REMOTE_ERROR_CODES.leadUnavailable);
  return source;
}

/** Preserve the first Worker prompt source through optional provider preflight tracing. */
export function dispatchAcpSend(
  send: (guard?: AcpDispatchGuard) => Promise<unknown>,
  guard: (() => void) | undefined,
  authority: AcpSendAuthority,
  traceWorker?: (
    dispatch: (check: () => void) => Promise<unknown>,
    checkAssignment: () => void,
  ) => Promise<unknown>,
  enter?: EffectSourceCheck,
) {
  const source = authority === "personal" ? undefined : requireAcpSource(authority?.source);
  const dispatch = (prepare?: () => void) => {
    const permission = acpDispatchGuard(prepare, source);
    return enterWorkerProvider(enter, () =>
      source ? runWithAcpWriteAuthority("send", source, () => send(permission)) : send(permission),
    );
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
    ? acpDispatchGuard(prepare, requireAcpSource(source))
    : prepare;
}

export function runAcpDecision<Result>(
  operation: unknown,
  guard: AcpDispatchGuard | undefined,
  run: () => Promise<Result>,
): Promise<Result> {
  if ((operation === "stop" || operation === "approve") && guard?.effectSource)
    return runWithAcpWriteAuthority(operation, guard.effectSource, run);
  return run();
}
