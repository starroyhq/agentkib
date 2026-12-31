import {
  REMOTE_CAPABILITIES,
  REMOTE_CONTROL_OUTCOMES,
  REMOTE_ERROR_CODES,
  REMOTE_ERROR_CONTRACT,
} from "@agentkib/runtime-protocol";
import {
  isSerialQueueMode,
  serialQueueRequiresSend,
} from "@agentkib/backend/session-control-validation";
import { correlatedControlOutcome, managedActionInputHash } from "./conversation-transport";
import { HttpError } from "./http-error";
import { settleOutcome } from "./local-desktop";
import { replayPinnedSend } from "./send-scope-admission";
import { replayQueuedAttachments } from "./session-attachments";
import {
  queueActionRefusal,
  refusedReceiptReason,
  sendModelReceiptRefusal,
  settingsActionRefusal,
} from "./session-control-reasons";
import { codexScope, replayHistoryRequest } from "./session-history";
import type { WebAccessService } from "./service";
import type { ActionAdmission } from "./service-types";

export async function readSessionActionReceipt(
  svc: WebAccessService,
  input: Pick<
    ActionAdmission,
    | "hash"
    | "device"
    | "grantStamp"
    | "operation"
    | "body"
    | "control"
    | "permission"
    | "sessionId"
    | "requestId"
    | "opensPicker"
    | "expectedSendScope"
  > & { generic: boolean },
): Promise<{ ack: unknown } | Pick<ActionAdmission, "prior" | "publicInputHash">> {
  const { hash, operation, body, control, permission, sessionId, requestId, opensPicker, generic } =
    input;
  const prior = await svc.controlReceipt(requestId, svc.grant(hash, permission).id, control);
  svc.grant(hash, permission);
  const pinned = await replayPinnedSend(
    svc,
    hash,
    permission,
    operation,
    body,
    input.expectedSendScope,
    prior,
    control,
  );
  if (pinned) return pinned;
  const publicInputHash =
    generic || input.expectedSendScope ? managedActionInputHash(operation, body) : undefined;
  if (
    generic &&
    operation === "queue-add" &&
    prior?.found === true &&
    isSerialQueueMode(prior.executionMode)
  ) {
    const ack = await replayQueuedAttachments(svc, prior, {
      hash,
      stamp: input.grantStamp,
      deviceId: input.device.id,
      sessionId,
      requestId,
      operation,
      body,
      control,
      publicInputHash,
    });
    if (ack) {
      settleOutcome(svc, sessionId, requestId);
      return { ack };
    }
  }
  if (generic && prior?.found === true && typeof prior.publicInputHash === "string") {
    await codexScope(svc, sessionId, hash, false);
    if (body.attachmentIds !== undefined) svc.grant(hash, REMOTE_CAPABILITIES.device.attachments);
    svc.grant(hash, permission);
    const serialQueue = isSerialQueueMode(prior.executionMode) && operation.startsWith("queue-");
    if (serialQueue && serialQueueRequiresSend(operation))
      svc.grant(hash, REMOTE_CAPABILITIES.device.send);
    if (
      prior.sessionId !== sessionId ||
      prior.operation !== operation ||
      prior.publicInputHash !== publicInputHash
    )
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.requestIdConflict);
    if (
      opensPicker &&
      (prior.requestId !== requestId ||
        (prior.status === "accepted" &&
          correlatedControlOutcome(prior.ack, requestId, sessionId, prior.runtimeBootId) !==
            "accepted"))
    ) {
      control.priorUncertain = true;
      throw new HttpError(
        REMOTE_ERROR_CONTRACT.outcomeUnknown.http.overrides.runtimeResponseUnconfirmed,
        REMOTE_ERROR_CODES.outcomeUnknown,
      );
    }
    if (prior.status === "accepted" && prior.ack && typeof prior.ack === "object") {
      control.priorUncertain = false;
      if (serialQueue) settleOutcome(svc, sessionId, requestId);
      return { ack: prior.ack };
    }
    control.priorUncertain = prior.status !== REMOTE_CONTROL_OUTCOMES.notDispatched;
    const reason = refusedReceiptReason(prior, requestId, sessionId);
    if (
      operation === "queue-delete" &&
      (prior.executionMode === "claude-managed" || prior.executionMode === "claude-follower")
    ) {
      const queueRefusal = queueActionRefusal(operation, prior.executionMode, reason);
      if (queueRefusal) throw queueRefusal;
    }
    const settingsRefusal = settingsActionRefusal(operation, reason);
    if (settingsRefusal) throw settingsRefusal;
    const modelRefusal = sendModelReceiptRefusal(operation, reason);
    if (modelRefusal) throw modelRefusal;
    throw new HttpError(
      409,
      control.priorUncertain
        ? REMOTE_ERROR_CODES.outcomeUnknown
        : REMOTE_ERROR_CODES.controlPreflightRejected,
      undefined,
      reason,
    );
  }
  if (body.historyReferences !== undefined || prior?.historyInputHash)
    await codexScope(svc, sessionId, hash, !generic);
  const replay = replayHistoryRequest(prior, body, operation, control);
  if (replay !== undefined) return { ack: replay };
  return { prior, publicInputHash };
}
