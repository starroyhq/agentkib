import { ApiError, REMOTE_ERROR_CODES, type Live } from "@agentkib/web-client";

export function checkLiveSession(live: Live, sessionId: string): void {
  if (live.sessionId !== sessionId) throw new ApiError(409, "session-state-unavailable");
}

export function matchesPendingApproval(
  current: Live | undefined,
  fresh: Live | ApiError,
  id: string,
) {
  return (
    !(fresh instanceof ApiError) &&
    current?.sessionId === id &&
    fresh.sessionId === id &&
    !!fresh.runtimeBootId &&
    current.runtimeBootId === fresh.runtimeBootId &&
    fresh.executionMode === "acp-managed" &&
    current.executionMode === fresh.executionMode &&
    current.status === "waiting-approval" &&
    fresh.status === "waiting-approval" &&
    !!fresh.turnId &&
    current.turnId === fresh.turnId &&
    [current, fresh].every(
      (live) =>
        !live.sendEnabled && !live.cancelling && !live.reconciliation && !live.ownershipReason,
    ) &&
    fresh.approvals.some(
      (approval) =>
        approval.method === "session/request_permission" &&
        approval.supported &&
        approval.turnId === fresh.turnId &&
        current.approvals.some(
          (previous) =>
            previous.supported &&
            previous.method === approval.method &&
            previous.requestId === approval.requestId &&
            previous.turnId === approval.turnId,
        ),
    )
  );
}

export function isBusyRead(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error instanceof ApiError && (error.status === 401 || error.status === 403)) return false;
  const code = error instanceof ApiError ? error.code : error.message.replace(/^Error: /, "");
  return code === REMOTE_ERROR_CODES.operationBusy || code === REMOTE_ERROR_CODES.queueFull;
}

export function shouldRetryBusyRead(attempt: number, error: unknown): boolean {
  return attempt < 2 && isBusyRead(error);
}

export function busyReadBackoffMs(attempt: number): number {
  return 150 * (attempt + 1);
}

// A busy live read cannot schedule a new refresh until the selected history
// read settles. Its sibling may have a definite history failure.
export function readHistoryAndLive<T>(history: Promise<T>, live: Promise<Live>) {
  return Promise.all([
    history,
    live.catch((error: unknown) => {
      if (error instanceof ApiError && isBusyRead(error)) return error;
      throw error;
    }),
  ]);
}

/** Admission contention only retries observation, never a scan or command. */
export async function retryBusyRead<T>(read: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      return await read();
    } catch (error) {
      if (!shouldRetryBusyRead(attempt, error) || signal?.aborted) throw error;
      await new Promise<void>((resolve, reject) => {
        const abort = () => {
          clearTimeout(timer);
          reject(new DOMException("Cancelled", "AbortError"));
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", abort);
          resolve();
        }, busyReadBackoffMs(attempt));
        signal?.addEventListener("abort", abort, { once: true });
      });
    }
  }
}

export type SessionRefresh = (
  manual?: boolean,
  preserveHistory?: boolean,
  initial?: boolean,
  signal?: AbortSignal,
) => Promise<void>;

export function refreshRefusedSend(refresh: SessionRefresh) {
  return refresh(false, false, false, AbortSignal.timeout(4000));
}

export async function waitForSessionRead<T>(read: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return read;
  let cancel = () => {};
  const deadline = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason);
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
  });
  try {
    return await Promise.race([deadline, read]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
