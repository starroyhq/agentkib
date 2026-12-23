import {
  ApiError,
  REMOTE_ERROR_CODES,
  type Access,
  type ConversationSessionSummary,
  type Live,
  type WebClient,
} from "@agentkib/web-client";
import type { PreloadedProbeAccess } from "./conversation/sessions/session-online-degradation";

export function endedSessionAccess(): Access {
  return { status: "ended", csrfToken: "", bootId: "", experimentalEnabled: false };
}

export function matchesControlWorkspace(
  catalog: readonly ConversationSessionSummary[],
  state: Live | undefined,
) {
  const workspace = catalog.find((row) => row.id === state?.sessionId)?.workspace_id;
  return workspace == null || state?.workspaceId == null || workspace === state.workspaceId;
}

export function checkLiveSession(live: Live, sessionId: string): void {
  if (live.sessionId !== sessionId) throw new ApiError(409, "session-state-unavailable");
}

function activeAcpTurn(state: Live | ApiError | undefined, id: string): state is Live {
  return (
    !!state &&
    !(state instanceof ApiError) &&
    state.sessionId === id &&
    state.executionMode === "acp-managed" &&
    !!state.runtimeBootId &&
    !!state.turnId &&
    (state.status === "running" || state.status === "waiting-approval") &&
    !state.sendEnabled &&
    !state.cancelling &&
    !state.reconciliation &&
    !state.ownershipReason
  );
}

function pendingPermission(state: Live, item: Live["approvals"][number]) {
  return (
    item.supported && item.method === "session/request_permission" && item.turnId === state.turnId
  );
}

function hasApproval(state: Live, requestId: string | number) {
  return state.approvals.some(
    (item) => item.requestId === requestId && pendingPermission(state, item),
  );
}

export function matchesPendingApproval(
  current: Live | undefined,
  fresh: Live | ApiError,
  id: string,
  trigger?: Live,
) {
  return (
    activeAcpTurn(current, id) &&
    activeAcpTurn(fresh, id) &&
    current.runtimeBootId === fresh.runtimeBootId &&
    current.turnId === fresh.turnId &&
    current.status === "waiting-approval" &&
    fresh.status === "waiting-approval" &&
    (!trigger ||
      (trigger.runtimeBootId === fresh.runtimeBootId && trigger.turnId === fresh.turnId)) &&
    fresh.approvals.some(
      (approval) =>
        pendingPermission(fresh, approval) &&
        hasApproval(current, approval.requestId) &&
        (!trigger || hasApproval(trigger, approval.requestId)),
    )
  );
}

// An active turn cannot replay history. A later approval can trigger one fresh
// verification, but a stream update alone never authorizes either control.
export function watchForPendingApproval(
  state: Live | ApiError,
  id: string,
  recheck: (trigger: Live) => void,
) {
  if (!activeAcpTurn(state, id)) return;
  return (current: Live | undefined) => {
    if (
      activeAcpTurn(current, id) &&
      current.runtimeBootId === state.runtimeBootId &&
      current.turnId === state.turnId &&
      current.status === "waiting-approval" &&
      current.approvals.some(
        (item) =>
          pendingPermission(current, item) &&
          (state.status === "running" || hasApproval(state, item.requestId)),
      )
    )
      recheck(current);
  };
}

export function isControlAccessRefusal(error: ApiError) {
  return (
    error.status === 401 ||
    error.status === 403 ||
    error.code === REMOTE_ERROR_CODES.accessEnded ||
    error.code === REMOTE_ERROR_CODES.accessChanged ||
    error.code === REMOTE_ERROR_CODES.staleBoot ||
    error.code === "incompatible_protocol"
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
export function readHistoryAndLive<T>(
  history: Promise<T>,
  live: Promise<Live>,
  onBusy: () => void,
) {
  return Promise.all([
    history,
    live.catch((error: unknown) => {
      if (error instanceof ApiError && isBusyRead(error)) {
        onBusy();
        return error;
      }
      throw error;
    }),
  ]);
}

/** Admission contention only retries observation, never a scan or command. */
export async function retryBusyRead<T>(
  read: () => Promise<T>,
  signal?: AbortSignal,
  onBusy?: () => void,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      return await read();
    } catch (error) {
      if (!signal?.aborted && isBusyRead(error)) onBusy?.();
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

export type SessionRefreshEvidence = {
  foreground?: boolean;
  approvalTrigger?: Live;
  preloadedAccess?: PreloadedProbeAccess;
};

export type SessionRefresh = (
  manual?: boolean,
  preserveHistory?: boolean,
  initial?: boolean,
  signal?: AbortSignal,
  evidence?: SessionRefreshEvidence,
) => Promise<void>;

export async function readBeforeSend<T>(read: (signal: AbortSignal) => Promise<T>) {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      resolve(undefined);
      abort.abort();
    }, 4000);
  });
  try {
    return await Promise.race([read(abort.signal), deadline]);
  } catch (error) {
    if (
      error instanceof ApiError &&
      (error.status === 401 || error.status === 403 || error.code === "access_changed")
    )
      throw new ApiError(409, "session-state-unavailable", "not-dispatched");
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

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
