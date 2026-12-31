import type { LocalRuntimeTraceLockHolder } from "@agentkib/backend/local-runtime-trace";
import {
  REMOTE_ERROR_CONTRACT,
  type ReadRefusal,
  type ReadRefusalCategory,
  type ReadRefusalCode,
  type RemoteErrorCode,
} from "@agentkib/runtime-protocol";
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
    readonly historyClass?: string,
    readonly retryAction?: string,
  ) {
    super(code);
  }

  responseBody(): {
    error: RemoteErrorCode | ReadRefusalCode;
    reason?: RemoteErrorCode | ReadRefusalCode;
    historyClass?: string;
    retryAction?: string;
  } {
    return {
      error: this.code,
      ...(this.reason && { reason: this.reason }),
      ...(this.historyClass && { historyClass: this.historyClass }),
      ...(this.retryAction && { retryAction: this.retryAction }),
    };
  }
}

type RefusalResponse =
  | { error: ReadRefusalCode; reason?: never }
  | { error: RemoteErrorCode; reason: ReadRefusalCode };

const readRefusalResponse = {
  revoked: REMOTE_ERROR_CONTRACT.accessEnded,
  denied: REMOTE_ERROR_CONTRACT.permissionDenied,
  "workspace-mismatch": REMOTE_ERROR_CONTRACT.sessionWorkspaceMismatch,
  ineligible: REMOTE_ERROR_CONTRACT.sessionUnavailable,
  conflict: REMOTE_ERROR_CONTRACT.staleState,
  released: REMOTE_ERROR_CONTRACT.sessionReleased,
  temporary: {
    code: REMOTE_ERROR_CONTRACT.runtimeUnavailable.code,
    http: { status: REMOTE_ERROR_CONTRACT.runtimeUnavailable.http.overrides.accessRuntimeStarting },
  },
} satisfies Record<
  ReadRefusalCategory,
  { code: RemoteErrorCode; http: { status: 401 | 403 | 409 | 503 } }
>;

export class HttpReadRefusal extends HttpError {
  constructor(readonly refusal: ReadRefusal) {
    const { code, http } = readRefusalResponse[refusal.category];
    super(http.status, code);
  }

  override responseBody(): RefusalResponse {
    const original = this.refusal.code;
    return original === this.code ? { error: original } : { error: this.code, reason: original };
  }
}

export class WebAdmissionBusyError extends HttpError {
  constructor(readonly lockHolder?: LocalRuntimeTraceLockHolder) {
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
