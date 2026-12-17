import { REMOTE_ERROR_CODES as codes } from "@agentkib/runtime-protocol";
import { traceAntigravityAdmission } from "./admission-trace";
import { AcpUndispatchedError } from "./antigravity-acp";

const refusals = {
  "connection-closing": { reason: codes.operationBusy, reasonDetail: codes.sessionRetiring },
  "slot-retirement-unconfirmed": {
    reason: codes.sessionUnavailable,
    reasonDetail: codes.sessionRetiring,
  },
  "slot-locked": { reason: codes.sessionManagedByAnotherRuntime },
  "approval-blocked": { reason: codes.sessionBusy },
} as const;

/** Carry source evidence without including native messages or process identities. */
export class AntigravityDispatchRefusal extends AcpUndispatchedError {
  readonly reasonDetail;
  constructor(readonly category: keyof typeof refusals) {
    const refusal = refusals[category];
    super(refusal.reason);
    this.reasonDetail = "reasonDetail" in refusal ? refusal.reasonDetail : undefined;
  }
}

export function assertAntigravityBeforeWrite(verify: () => void) {
  try {
    verify();
  } catch (error) {
    if (error instanceof AcpUndispatchedError) throw error;
    throw new AcpUndispatchedError(
      error instanceof Error ? error.message : "control-preflight-rejected",
    );
  }
}

export function antigravityControlFailure(
  error: unknown,
  operation: string,
  beforeWrite: boolean,
  started: number,
) {
  const reason =
    error instanceof AcpUndispatchedError
      ? error.reason
      : error instanceof Error
        ? error.message
        : "control-preflight-rejected";
  if (operation !== "send" || !beforeWrite) return { reason };
  if (error instanceof AntigravityDispatchRefusal) {
    traceAntigravityAdmission({ stage: "dispatch-refusal", result: error.category }, started);
    return { reason, ...(error.reasonDetail && { reasonDetail: error.reasonDetail }) };
  }
  return { reason: reason === "operation-busy" ? codes.operationBusy : reason };
}
