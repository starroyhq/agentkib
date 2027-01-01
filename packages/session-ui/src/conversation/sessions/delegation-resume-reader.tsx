import { useCallback } from "react";
import type { ProjectAgentPanelClient } from "./project-agent-panel";
import { useDelegationResume } from "./delegation-resume";
import {
  completeDelegationDisplay,
  DelegationResumeScopeDetails,
  readDelegationDisplay,
} from "./delegation-resume-display";

export function useReaderDelegationResume({
  client,
  sessionId,
  locale,
  scope,
  allowed,
  hostSupportsResume,
  memberCount,
  paired,
  mayApprove,
  workspaces,
}: {
  client: Pick<ProjectAgentPanelClient, "projectAgent" | "manageProjectAgent">;
  sessionId: string;
  locale: string;
  scope: string;
  allowed: boolean;
  hostSupportsResume: boolean;
  memberCount?: number;
  paired: boolean;
  mayApprove: boolean;
  workspaces?: readonly { id: string; name: string }[];
}) {
  const validateDisplay = useCallback(
    (status: unknown) => {
      const display = readDelegationDisplay(status, sessionId);
      if (!display || display.members.length !== memberCount) return false;
      if (paired && display.approvals.length && !mayApprove) return false;
      return completeDelegationDisplay(
        display,
        display.members.map(({ sessionId }) => sessionId),
        paired && workspaces ? new Set(workspaces.map(({ id }) => id)) : undefined,
      );
    },
    [sessionId, memberCount, paired, mayApprove, workspaces],
  );
  const resume = useDelegationResume({
    client,
    sessionId,
    scope: JSON.stringify([
      scope,
      memberCount,
      mayApprove,
      paired ? workspaces?.map(({ id }) => id).sort() : undefined,
    ]),
    allowed,
    hostSupportsResume,
    readForDisplay: true,
    validateDisplay,
  });
  const display = resume.key && readDelegationDisplay(resume.displayStatus, sessionId);
  const scopeDetails = display ? (
    <DelegationResumeScopeDetails locale={locale} display={display} workspaces={workspaces} />
  ) : undefined;
  return { ...resume, scopeDetails };
}
