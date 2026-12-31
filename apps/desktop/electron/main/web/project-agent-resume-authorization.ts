import {
  REMOTE_CAPABILITIES,
  REMOTE_FEATURE_VERSIONS,
  REMOTE_PROJECT_AGENT_RESUME_GUARD_CONTRACT as resume,
} from "@agentkib/runtime-protocol";
import type { WebAccessService } from "./service";

export function supportsProjectAgentResumeGuard(svc: WebAccessService) {
  return (
    !!svc.options.sessionRequest &&
    svc.options.scopeRuntime?.()?.capabilities.includes(resume.runtimeCapability) === true
  );
}

export function projectAgentAccess(svc: WebAccessService, approved: boolean) {
  if (!approved || !svc.claudeSessionRequest) return {};
  return {
    [REMOTE_CAPABILITIES.access.projectAgentAssignmentVersion]:
      REMOTE_FEATURE_VERSIONS.projectAgentAssignmentVersion,
    ...(supportsProjectAgentResumeGuard(svc) && {
      [REMOTE_CAPABILITIES.access.projectAgentResumeGuardVersion]:
        REMOTE_FEATURE_VERSIONS.projectAgentResumeGuardVersion,
    }),
  };
}

export function projectAgentResumeAuthorization(svc: WebAccessService, hash: string) {
  const device = svc.grant(hash);
  if (hash === "desktop-local") return;
  const credential = svc.credentials.find((entry) => entry.hash === hash);
  if (!credential) return;
  return {
    resumeAuthorizationEpoch: svc.grantStamp(hash),
    resumeAuthorizationExpiresAt: Math.min(
      credential.expiresAt,
      credential.account?.expiresAt ?? credential.expiresAt,
    ),
    resumeMayDelegateApprovals: device.approve === true,
  };
}
