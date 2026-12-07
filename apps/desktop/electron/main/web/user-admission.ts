import { REMOTE_ERROR_CONTRACT } from "@agentkib/runtime-protocol";
import { USER_ADMISSION_WAIT_MS, type AdmissionIdentity } from "./admission-arbiter";
import type { ConversationResponse } from "./conversation-transport";
import { HttpError, WebAdmissionBusyError } from "./http-error";
import { sessionScope } from "./session-history";
import type { WebAccessService } from "./service";
import { webControlLock } from "./web-control-state";

type AdmissionInput = {
  operation: string;
  sessionId?: string;
  workspaceId?: string;
  identity?: AdmissionIdentity["identity"];
  res?: ConversationResponse;
  signal?: AbortSignal;
  control?: { priorUncertain: boolean };
};

export async function acquireWebUser(svc: WebAccessService, input: AdmissionInput) {
  const { operation, sessionId, identity, res, control } = input;
  const requestId = identity?.requestId;
  const state = svc.admissionState;
  if (identity && state.undispatched.get(identity)) {
    if (control) control.priorUncertain = false;
    throw new WebAdmissionBusyError();
  }
  if (requestId && state.userRequests.has(requestId)) {
    if (control) control.priorUncertain = true;
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.duplicateRequest);
  }
  const transport = new AbortController();
  const cancel = () => transport.abort();
  res?.once("close", cancel);
  if (res?.destroyed || svc.disposed) cancel();
  const signal = input.signal
    ? AbortSignal.any([transport.signal, input.signal])
    : transport.signal;
  if (requestId) state.userRequests.add(requestId);
  const finish = () => {
    res?.off("close", cancel);
    if (requestId) state.userRequests.delete(requestId);
  };
  const start = Date.now();
  const deadline = start + USER_ADMISSION_WAIT_MS;
  const holder = webControlLock(operation, sessionId);
  const ready = () => !sessionId || !svc.active.has(sessionId);
  const blocking = () =>
    state.arbiter.holder ?? (sessionId ? svc.active.get(sessionId) : undefined);
  const initial = blocking();
  const queued = operation !== "stop" && state.arbiter.wouldWait(ready);
  const refuse = (timedOut: boolean) => {
    if (!control?.priorUncertain && !(requestId && svc.requests.has(requestId)))
      state.undispatched.remember(input);
    return new WebAdmissionBusyError(blocking() ?? initial, {
      queued,
      waitedMs: Math.max(0, Date.now() - start),
      timedOut,
    });
  };
  try {
    const release =
      operation === "stop"
        ? !signal.aborted && ready() && state.arbiter.tryAcquireAutomatic(holder)
        : await state.arbiter.acquireUser({ holder, requestId, deadline, signal, ready });
    if (!release) throw refuse(!signal.aborted && operation !== "stop");
    if (signal.aborted || svc.disposed || (queued && Date.now() >= deadline)) {
      const error = refuse(!signal.aborted);
      release();
      throw error;
    }
    return {
      holder,
      release,
      finish,
      signal,
      queued,
      ensureConnected() {
        if (signal.aborted || svc.disposed) throw refuse(false);
      },
    };
  } catch (error) {
    finish();
    throw error;
  }
}

export async function withWebUser<T>(
  svc: WebAccessService,
  hash: string,
  res: ConversationResponse,
  params: Record<string, unknown>,
  invoke: () => Promise<T>,
) {
  const operation = String(params.operation);
  const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
  const stamp = svc.grantStamp(hash);
  const boot = svc.bootId;
  const identity =
    typeof params.requestId === "string" && typeof params.deviceId === "string"
      ? { requestId: params.requestId, deviceId: params.deviceId }
      : undefined;
  const permit = await acquireWebUser(svc, { operation, sessionId, identity, res });
  try {
    if (permit.queued) {
      if (sessionId) await sessionScope(svc, sessionId, hash, false);
      if (typeof params.worker === "string") await sessionScope(svc, params.worker, hash, false);
    }
    svc.grant(hash);
    if (stamp !== svc.grantStamp(hash) || boot !== svc.bootId)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessChanged);
    permit.ensureConnected();
    return await invoke();
  } finally {
    permit.release();
    permit.finish();
  }
}
