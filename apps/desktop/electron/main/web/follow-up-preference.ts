import {
  isSendWhileRunningWrite,
  REMOTE_ERROR_CONTRACT,
  REMOTE_ROUTE,
  SEND_WHILE_RUNNING_CHANGED,
} from "@agentkib/runtime-protocol";
import { HttpError } from "./http-error";
import type { WebAccessService } from "./service";
import type { RouteContext } from "./service-types";

export function matchFollowUpPreference(
  svc: WebAccessService,
  { path, hash, res }: RouteContext,
  body?: Record<string, unknown>,
) {
  if (path !== REMOTE_ROUTE.sendWhileRunningPreference) return;
  return async () => {
    const device = svc.fullAccess(hash, "settings");
    const boot = svc.bootId;
    if (body && !isSendWhileRunningWrite(body))
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidInput);
    if (!svc.options.sendWhileRunningPreference)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.capabilityUnavailable);
    const { preference, changed } = await svc.options.sendWhileRunningPreference(body ?? {});
    if (changed) svc.controlEvents.emit(SEND_WHILE_RUNNING_CHANGED);
    if (boot !== svc.bootId || svc.fullAccess(hash, "settings") !== device)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessChanged);
    svc.json(res, 200, { preference });
  };
}
