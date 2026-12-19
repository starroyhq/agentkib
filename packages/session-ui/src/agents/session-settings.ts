import {
  managedAgentOf,
  REMOTE_ERROR_CODES,
  type ConversationSessionSummary,
} from "@agentkib/web-client";

export function projectedExecutionMode(projection?: { executionMode?: string }) {
  return projection?.executionMode;
}

/** A settings read must use the Provider of the selected session, even across a route change. */
export function settingsAgentForCurrentSession(
  session: ConversationSessionSummary | undefined,
  sessionId: string,
) {
  return session?.id === sessionId ? managedAgentOf(session.agent) : undefined;
}

export function settingsEvidenceConflict(reason: string | undefined) {
  return (
    reason === REMOTE_ERROR_CODES.staleState ||
    reason === REMOTE_ERROR_CODES.staleClaudeRevision ||
    reason === REMOTE_ERROR_CODES.settingsChanged
  );
}
