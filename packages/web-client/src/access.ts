import {
  REMOTE_ERROR_CONTRACT,
  REMOTE_FEATURE_VERSIONS,
  REMOTE_NOTIFICATION_POLICY_CONTRACT,
  REMOTE_REQUEST_PATH,
} from "@agentkib/runtime-protocol";
import { ApiError } from "./api-error";

const ACCESS_STARTUP_RETRIES = 4;
const ACCESS_STARTUP_BACKOFF_MS = 250;
const ACCESS_STARTUP_WAIT_BUDGET_MS = 6000;
const runtimeUnavailable = REMOTE_ERROR_CONTRACT.runtimeUnavailable;

export interface AccessOptions {
  pushPolicyVersion?: typeof REMOTE_FEATURE_VERSIONS.pushPolicyVersion;
}

export function accessRequestPath(options?: AccessOptions): string {
  const version = options?.pushPolicyVersion;
  if (version === undefined) return REMOTE_REQUEST_PATH.access;
  return `${REMOTE_REQUEST_PATH.access}?${REMOTE_NOTIFICATION_POLICY_CONTRACT.requestVersionQuery}=${version}`;
}

export async function readAccessWithStartupRetry<T>(
  read: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  let remainingWaitMs = ACCESS_STARTUP_WAIT_BUDGET_MS;
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      return await read();
    } catch (error) {
      if (
        !(error instanceof ApiError) ||
        error.status !== runtimeUnavailable.http.overrides.accessRuntimeStarting ||
        error.code !== runtimeUnavailable.code ||
        attempt >= ACCESS_STARTUP_RETRIES
      )
        throw error;
      signal?.throwIfAborted();
      const delay = Math.max(ACCESS_STARTUP_BACKOFF_MS * 2 ** attempt, error.retryAfterMs ?? 0);
      // Stop rather than retry before a Retry-After that exceeds the startup budget.
      if (delay > remainingWaitMs) throw error;
      remainingWaitMs -= delay;
      await new Promise<void>((resolve, reject) => {
        const abort = () => {
          clearTimeout(timer);
          reject(signal?.reason);
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", abort);
          resolve();
        }, delay);
        signal?.addEventListener("abort", abort, { once: true });
      });
    }
  }
}
