import {
  REMOTE_CAPABILITIES,
  REMOTE_ERROR_CODES,
  REMOTE_ERROR_CONTRACT,
} from "@agentkib/runtime-protocol";
import { continuationPreflightReason } from "./continuation-reason";
import type { ConversationResponse } from "./conversation-transport";
import { HttpError } from "./http-error";
import { notifyControlChanged } from "./local-desktop";
import type { WebAccessService } from "./service";
import { codexScope } from "./session-history";
import { projectSettings } from "./session-projection";
import { acquireWebUser } from "./user-admission";

export async function prepareClaudeSettings(
  svc: WebAccessService,
  res: ConversationResponse,
  hash: string,
  body: Record<string, unknown>,
) {
  if (svc.options.mode === "lan")
    throw new HttpError(
      REMOTE_ERROR_CONTRACT.capabilityUnavailable.http.overrides.routeDenied,
      REMOTE_ERROR_CODES.capabilityUnavailable,
    );
  if (Object.keys(body).some((key) => !["sessionId", "bootId", "expectedRevision"].includes(key)))
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidInput);
  const device = svc.fullAccess(hash, "advancedControl");
  svc.grant(hash, REMOTE_CAPABILITIES.device.settings);
  const sessionId = svc.field(body.sessionId);
  if (body.bootId !== svc.bootId) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
  if (!Number.isSafeInteger(body.expectedRevision) || Number(body.expectedRevision) < 0)
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidRevision);
  if (
    !svc.options.verifiedClaudeManaged ||
    !svc.claudeSessionRequest ||
    !svc.controlsEnabled(sessionId, device)
  )
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.sessionControlNotAllowed);
  const workspaceId = await codexScope(svc, sessionId, hash, false);
  const stamp = svc.grantStamp(hash);
  const permit = await acquireWebUser(svc, { operation: "managedSettingsPrepare", sessionId, res });
  svc.active.set(sessionId, permit.holder);
  permit.release();
  let started = false;
  try {
    if (svc.fullAccess(hash, "advancedControl").id !== device.id || stamp !== svc.grantStamp(hash))
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessChanged);
    svc.grant(hash, REMOTE_CAPABILITIES.device.settings);
    if (body.bootId !== svc.bootId) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
    if ((await codexScope(svc, sessionId, hash, false)) !== workspaceId)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessChanged);
    permit.ensureConnected();
    const capabilities = (await svc.runtime({
      operation: "capabilities",
      sessionId,
      experimentalEnabled: true,
    })) as {
      executionMode?: string;
      features?: Record<string, { available?: boolean; reason?: string }>;
    };
    if (
      capabilities.executionMode !== "claude-managed" ||
      capabilities.features?.settings?.available !== true
    )
      throw new HttpError(
        409,
        continuationPreflightReason(
          capabilities.features?.settings?.reason,
          REMOTE_ERROR_CODES.capabilityUnavailable,
        ),
      );
    const live = (await svc.runtime({
      operation: "live",
      sessionId,
      experimentalEnabled: true,
    })) as {
      runtimeBootId?: string;
      revision?: number;
    };
    if (!live.runtimeBootId || live.revision !== body.expectedRevision)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleState);
    if (svc.fullAccess(hash, "advancedControl").id !== device.id)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
    svc.grant(hash, REMOTE_CAPABILITIES.device.settings);
    if (!(await svc.workspaceAllowed(workspaceId, device)))
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
    if (svc.fullAccess(hash, "advancedControl").id !== device.id)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
    svc.grant(hash, REMOTE_CAPABILITIES.device.settings);
    if (body.bootId !== svc.bootId) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
    const params = {
      operation: "settings-prepare",
      sessionId,
      deviceId: device.id,
      runtimeBootId: live.runtimeBootId,
      expectedRevision: body.expectedRevision,
      experimentalEnabled: true,
    };
    // Initialization has no command receipt. Keep only this session reserved
    // until the real preparation settles, even if the HTTP request times out.
    permit.ensureConnected();
    const pending = svc.claudeSessionRequest(params).finally(() => {
      svc.active.delete(sessionId);
      svc.admissionState.arbiter.advance();
      notifyControlChanged(svc, sessionId);
    });
    started = true;
    const settings = await svc.runtime(params, pending);
    if (body.bootId !== svc.bootId) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
    if (svc.fullAccess(hash, "advancedControl").id !== device.id)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
    svc.grant(hash, REMOTE_CAPABILITIES.device.settings);
    await codexScope(svc, sessionId, hash, false);
    if (body.bootId !== svc.bootId) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
    if (svc.fullAccess(hash, "advancedControl").id !== device.id)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
    svc.grant(hash, REMOTE_CAPABILITIES.device.settings);
    return svc.json(res, 200, {
      sessionId,
      ...projectSettings(settings, undefined, svc.isFullAccess(svc.grant(hash))),
    });
  } finally {
    permit.finish();
    if (!started) {
      svc.active.delete(sessionId);
      svc.admissionState.arbiter.advance();
    }
  }
}
