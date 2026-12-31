import { REMOTE_ERROR_CODES, type RemoteErrorCode } from "@agentkib/runtime-protocol";

/** The original caller lost write authority before the input was handed off. */
export class LeadCallerAbandonedError extends Error {
  constructor(readonly reason: RemoteErrorCode = REMOTE_ERROR_CODES.leadUnavailable) {
    super(reason);
  }
}
