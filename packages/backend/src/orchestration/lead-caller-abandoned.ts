import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";

/** The original caller lost write authority before the input was handed off. */
export class LeadCallerAbandonedError extends Error {
  readonly reason = REMOTE_ERROR_CODES.leadUnavailable;

  constructor() {
    super(REMOTE_ERROR_CODES.leadUnavailable);
  }
}
