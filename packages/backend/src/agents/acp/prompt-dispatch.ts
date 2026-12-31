import type { EffectSourceCheck } from "../../managed/effect-permission";

/** The preflight and the originating permit follow different timing rules. */
export type AcpDispatchGuard = (() => void) & { readonly promptSource?: EffectSourceCheck };

export function acpDispatchGuard(
  prepare: (() => void) | undefined,
  promptSource: EffectSourceCheck | undefined,
): AcpDispatchGuard | undefined {
  if (!promptSource) return prepare;
  return Object.freeze(Object.assign(() => prepare?.(), { promptSource }));
}

export class AcpUndispatchedError extends Error {
  constructor(readonly reason = "session-compacting") {
    super(reason);
  }
}

/** This request reached the transport guard, but the stream write was never entered. */
export class AcpPromptSourceRefused extends AcpUndispatchedError {
  constructor(error: unknown) {
    super(error instanceof Error ? error.message : "control-preflight-rejected");
  }
}

class AcpDispatchCommitUnconfirmed extends AcpUndispatchedError {}

export function commitAcpPromptDispatch(commit: () => void, source?: EffectSourceCheck): void {
  try {
    commit();
  } catch (error) {
    if (source && error instanceof Error && error.message === "control-outcome-unconfirmed")
      throw new AcpDispatchCommitUnconfirmed(error.message);
    throw error;
  }
}

export function acpPromptOutcomeUnknown(
  error: unknown,
  dispatched: boolean,
  runnerUnknown = false,
) {
  return (
    !(error instanceof AcpPromptSourceRefused) &&
    (dispatched ||
      error instanceof AcpDispatchCommitUnconfirmed ||
      (runnerUnknown && !(error instanceof AcpUndispatchedError)))
  );
}
