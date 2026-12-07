import type { LocalRuntimeTraceLockHolder } from "@agentkib/backend/local-runtime-trace";
import { REMOTE_ERROR_CONTRACT, type RemoteErrorCode } from "@agentkib/runtime-protocol";
import { RuntimeUnavailableError } from "../runtime-host";

export class HttpError extends Error {
  static fromContract(
    { code, http }: { code: RemoteErrorCode; http: { status: number } },
    reason?: RemoteErrorCode,
  ) {
    return new HttpError(http.status, code, undefined, reason);
  }

  constructor(
    readonly status: number,
    readonly code: RemoteErrorCode,
    readonly retryAfter?: number,
    readonly reason?: RemoteErrorCode,
  ) {
    super(code);
  }
}

export class WebAdmissionBusyError extends HttpError {
  constructor(
    readonly lockHolder?: LocalRuntimeTraceLockHolder,
    readonly admissionWait = { queued: false, waitedMs: 0, timedOut: false },
  ) {
    const { code, http } = REMOTE_ERROR_CONTRACT.operationBusy;
    super(http.status, code);
  }
}

export function rejectAccessRead(error: unknown, verifyGrant: () => void): never {
  if (!(error instanceof RuntimeUnavailableError)) throw error;
  verifyGrant();
  const { code, http } = REMOTE_ERROR_CONTRACT.runtimeUnavailable;
  throw new HttpError(http.overrides.accessRuntimeStarting, code, 1);
}
