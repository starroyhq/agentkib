import { REMOTE_ERROR_CONTRACT } from "@agentkib/runtime-protocol";
import { HttpError } from "./http-error";
import type { WebAccessService } from "./service";

export async function independentSessionForDelete(svc: WebAccessService, sessionId: string) {
  if (svc.options.sessionRequest) {
    const scope = (await svc.runtime({ operation: "catalog-scope", sessionId })) as {
      session?: unknown;
      independentOfProjectAgent?: boolean;
    };
    return !!scope.session && scope.independentOfProjectAgent === true;
  }
  const catalog = (await svc.scopeCatalog()) as {
    orchestrationUnavailable?: boolean;
    sessions?: { id: string; orchestration?: unknown }[];
  };
  const session = catalog.sessions?.find(({ id }) => id === sessionId);
  return !!session && !catalog.orchestrationUnavailable && !session.orchestration;
}

export async function verifyRemoteDeleteScope(
  svc: WebAccessService,
  hash: string,
  sessionId: string,
) {
  const device = svc.grant(hash, "organize");
  if (device.manage === true) return false;
  const independent = await independentSessionForDelete(svc, sessionId);
  const current = svc.grant(hash, "organize");
  if (current.id !== device.id) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
  if (current.manage === true) return false;
  if (!independent) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.permissionDenied);
  return true;
}
