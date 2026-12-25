import {
  isSerialQueueMode,
  serialQueueRequiresSend,
} from "@agentkib/backend/session-control-validation";
import { registeredWorkspaces } from "./server-lifecycle";
import { isCodexMode } from "./session-capability-projection";
import {
  REMOTE_CAPABILITIES,
  REMOTE_CONTROL_OUTCOMES,
  REMOTE_ERROR_CODES,
  REMOTE_ERROR_CONTRACT,
  SESSION_SEND_SCOPE_CAPABILITY,
  parseSendScope,
  type SendScope,
  type SessionScopeClaim,
} from "@agentkib/runtime-protocol";
import { snapshotField } from "./catalog-stream";
import { correlatedControlOutcome, managedActionInputHash } from "./conversation-transport";
import { HttpError } from "./http-error";
import type { codexPermission } from "./session-capability-projection";
import type { WebAccessService } from "./service";

type Permission = ReturnType<typeof codexPermission>;

export function readExpectedSendScope(operation: string, body: Record<string, unknown>) {
  if (!Object.hasOwn(body, "expectedSendScope")) return;
  const scope = parseSendScope(body.expectedSendScope);
  if (!scope || (operation !== "send" && operation !== "queue-add"))
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidInput);
  return scope;
}

function runtimeScopeUnavailable() {
  const { code, http } = REMOTE_ERROR_CONTRACT.runtimeUnavailable;
  return new HttpError(http.overrides.accessRuntimeStarting, code);
}

export function pinnedSendRefusal(reason: unknown) {
  if (
    reason === REMOTE_ERROR_CODES.bindingChanged ||
    reason === REMOTE_ERROR_CODES.runtimeRestarted
  )
    return HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleState, reason);
}

export function beginSendScopeAdmission(
  svc: WebAccessService,
  hash: string,
  permission: Permission,
  expected: SendScope | undefined,
) {
  if (!expected) return;
  const runtime = () => {
    const handshake = svc.options.scopeRuntime?.();
    return svc.options.sessionRequest &&
      svc.options.receiptRequest &&
      handshake?.boot &&
      handshake.capabilities.includes(SESSION_SEND_SCOPE_CAPABILITY)
      ? handshake.boot
      : undefined;
  };
  const boot = runtime();
  if (!boot) throw runtimeScopeUnavailable();
  svc.grant(hash, permission);
  const stamp = svc.grantStamp(hash);

  return {
    snapshot(live: unknown) {
      if (snapshotField(live, "runtimeBootId") !== expected.runtimeBootId)
        throw HttpError.fromContract(
          REMOTE_ERROR_CONTRACT.staleState,
          REMOTE_ERROR_CODES.runtimeRestarted,
        );
      const observed = parseSendScope(snapshotField(live, "sendScope"));
      if (!observed) throw runtimeScopeUnavailable();
      if (
        snapshotField(live, "workspaceId") !== expected.workspaceId ||
        observed.workspaceId !== expected.workspaceId ||
        observed.bindingId !== expected.bindingId ||
        observed.runtimeBootId !== expected.runtimeBootId
      )
        throw HttpError.fromContract(
          REMOTE_ERROR_CONTRACT.staleState,
          REMOTE_ERROR_CODES.bindingChanged,
        );
    },
    claim(): SessionScopeClaim {
      const device = svc.grant(hash, permission);
      if (stamp !== svc.grantStamp(hash))
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessChanged);
      if (runtime() !== boot)
        throw HttpError.fromContract(
          REMOTE_ERROR_CONTRACT.staleState,
          REMOTE_ERROR_CODES.runtimeRestarted,
        );
      const workspaces =
        svc.isFullAccess(device) || svc.options.mode === "lan"
          ? "registered"
          : [...(svc.config.allowedWorkspaceIds ?? [])];
      if (workspaces !== "registered" && !workspaces.includes(expected.workspaceId))
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
      return { workspaces, expect: { workspaceId: expected.workspaceId } };
    },
  };
}

export type SendScopeAdmission = ReturnType<typeof beginSendScopeAdmission>;

/** Replaying a result is authorized against the recorded workspace, even after the session moves. */
export async function replayPinnedSend(
  svc: WebAccessService,
  hash: string,
  permission: Permission,
  operation: string,
  body: Record<string, unknown>,
  scope: SendScope | undefined,
  prior: Record<string, unknown> | undefined,
  control: { priorUncertain: boolean },
) {
  if (prior?.found !== true) return;
  if (!scope) {
    // Scoped sends are the only sends with a browser-input digest.
    if (operation === "send" && typeof prior.publicInputHash === "string")
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.requestIdConflict);
    return;
  }
  const device = svc.grant(hash, permission);
  const stamp = svc.grantStamp(hash);
  const workspace = prior.workspaceId;
  if (typeof workspace !== "string")
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
  const lan = svc.options.mode === "lan";
  const allowed = lan
    ? isCodexMode(prior.executionMode)
    : await svc.workspaceAllowed(workspace, device);
  if (
    !allowed ||
    ((lan || !svc.isFullAccess(device)) &&
      !(await registeredWorkspaces(svc)).some(({ id }) => id === workspace))
  )
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
  if (isSerialQueueMode(prior.executionMode) && serialQueueRequiresSend(operation))
    svc.grant(hash, REMOTE_CAPABILITIES.device.send);
  if (body.attachmentIds !== undefined) svc.grant(hash, REMOTE_CAPABILITIES.device.attachments);
  if (svc.grant(hash, permission) !== device || stamp !== svc.grantStamp(hash))
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessChanged);
  if (
    workspace !== scope.workspaceId ||
    prior.requestId !== body.requestId ||
    prior.sessionId !== body.sessionId ||
    prior.operation !== operation ||
    prior.publicInputHash !== managedActionInputHash(operation, body)
  )
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.requestIdConflict);
  const { requestId, sessionId, runtimeBootId } = prior;
  const outcome =
    typeof requestId === "string" &&
    typeof sessionId === "string" &&
    runtimeBootId === scope.runtimeBootId
      ? correlatedControlOutcome(prior.ack, requestId, sessionId, runtimeBootId)
      : undefined;
  if (prior.status === "accepted" && outcome === "accepted") {
    control.priorUncertain = false;
    return { ack: prior.ack };
  }
  if (prior.status === REMOTE_CONTROL_OUTCOMES.notDispatched && outcome === prior.status) {
    control.priorUncertain = false;
    const reason = snapshotField(prior.ack, "reason") ?? snapshotField(prior.ack, "error");
    throw (
      pinnedSendRefusal(reason) ??
      HttpError.fromContract(REMOTE_ERROR_CONTRACT.controlPreflightRejected)
    );
  }
  throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.outcomeUnknown);
}

export function unwrapPinnedSend(
  reply: unknown,
  params: unknown,
  workspaceId: string | undefined,
  boot: string | undefined,
  waiting: boolean,
) {
  const proof = snapshotField(reply, "scope");
  const session = snapshotField(proof, "session");
  const result = snapshotField(reply, "result");
  const sessionId = snapshotField(params, "sessionId");
  const requestId = snapshotField(params, "requestId");
  if (
    !boot ||
    snapshotField(proof, "boot") !== boot ||
    snapshotField(session, "requested") !== sessionId ||
    snapshotField(session, "canonical") !== sessionId ||
    snapshotField(session, "workspaceId") !== workspaceId ||
    snapshotField(session, "registered") !== true ||
    typeof sessionId !== "string" ||
    typeof requestId !== "string" ||
    (!(waiting && snapshotField(result, "ready") === true) &&
      !correlatedControlOutcome(
        result,
        requestId,
        sessionId,
        snapshotField(params, "runtimeBootId"),
      ))
  )
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.outcomeUnknown);
  if (waiting && snapshotField(session, "changed") === true)
    throw pinnedSendRefusal(REMOTE_ERROR_CODES.bindingChanged);
  return result;
}
