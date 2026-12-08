import { PROJECT_AGENT_ASSIGN_BATCH_MAX, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { z } from "zod";
import type { CodexSessionProvider } from "./session-provider";
import { codexWorkspaceResume, withCodexWorkspaceResume } from "./workspace-resume";

const sessionId = z.string().min(1).max(256);

export function prepareCodexWorkspaceResume(
  provider: CodexSessionProvider,
  request: Record<string, unknown>,
) {
  return provider.prepareWorkspaceResume(
    sessionId.parse(request.sessionId),
    z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .parse(request.intent),
  );
}

export function confirmCodexWorkspaceRoles(
  provider: CodexSessionProvider,
  request: Record<string, unknown>,
  register: () => Promise<unknown>,
): Promise<unknown> {
  const { tickets } = codexWorkspaceResume()!;
  const lead = sessionId.parse(request.sessionId);
  const allowed =
    request.operation === "lead-designate"
      ? [lead]
      : request.operation === "lead-assign-workers"
        ? [
            lead,
            ...z.array(sessionId).min(1).max(PROJECT_AGENT_ASSIGN_BATCH_MAX).parse(request.workers),
          ]
        : [];
  const ids = Object.keys(tickets).sort();
  if (!ids.length || ids.some((id) => !allowed.includes(id)))
    throw new Error(REMOTE_ERROR_CODES.invalidLeadRequest);
  return ids.reduceRight(
    (next, id) => () => provider.adoptCodexLead(id, undefined, false, next),
    () => withCodexWorkspaceResume(undefined, register),
  )();
}
