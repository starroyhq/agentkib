import {
  readStateCopy,
  sessionContinuationListState,
  SessionContinuationDot,
} from "@agentkib/session-ui";
import { Bot, CornerDownRight, GitBranch, Network } from "lucide-react";
import type { ConversationSessionSummary } from "@/core/types";
import { useI18n } from "@/core/useI18n";
import { AgentIcon } from "@/features/agents/AgentIcon";
import { displaySessionTitle } from "@/features/workspace/session-title";
import {
  isInteractiveFork,
  orchestrationLabel,
  sessionSourceLabel,
  worktreeLabel,
} from "./session-labels";
import { WorktreeMark } from "./WorktreeMark";
import type { ResolvedSessionTrailingStatus } from "./SessionDirectoryTrailing";

/** Shared row contents for the global directory and the workspace's session list. */
export function SessionDirectoryEntry({
  session,
  sessions,
  selected = false,
  hideIndicators = false,
  nested = false,
  mergedStatus,
}: {
  session: ConversationSessionSummary;
  sessions: ConversationSessionSummary[];
  selected?: boolean;
  hideIndicators?: boolean;
  nested?: boolean;
  mergedStatus?: ResolvedSessionTrailingStatus;
}) {
  const { locale, tr, formatDateTime } = useI18n();
  const status = sessionContinuationListState(session, locale);
  const delegation =
    session.orchestration && orchestrationLabel(session.orchestration, sessions, tr);
  const showOrchestrationMark =
    !!session.orchestration && !(nested && session.orchestration.role === "worker");
  const leadPaused =
    session.orchestration?.role === "lead" &&
    session.orchestration.paused &&
    !session.orchestration.recovering;
  const trailingShowsStatus =
    !!mergedStatus || session.readState?.status === "unread" || !!status?.dot;
  return (
    <>
      <AgentIcon agent={session.agent} compact />
      <span className="grid min-w-0 flex-1">
        <strong className={`truncate ${selected ? "font-[650]" : "font-[550]"}`}>
          {displaySessionTitle(session.title, tr)}
        </strong>
        {status?.inlineLabel && (
          <small className="whitespace-normal text-xs text-muted-foreground">
            {status.inlineLabel}
          </small>
        )}
      </span>
      {/* Whom a session works for is not a state. It stays next to the title, except when
          nested directly under its Lead's vertical tree line in the sidebar. */}
      {showOrchestrationMark && session.orchestration && (
        <span
          role="img"
          aria-label={delegation}
          title={delegation}
          data-orchestration={session.orchestration.role}
          data-paused={leadPaused ? "true" : undefined}
          className="inline-flex shrink-0 text-muted-foreground/75"
        >
          {/* The size class keeps the row button from enlarging the icon to its default. */}
          {session.orchestration.role === "lead" ? (
            <Network size={12} className="size-3" aria-hidden="true" />
          ) : (
            <CornerDownRight size={12} className="size-3" aria-hidden="true" />
          )}
        </span>
      )}
      {hideIndicators && session.worktree && trailingShowsStatus && (
        <span aria-hidden="true" className="inline-flex shrink-0 text-muted-foreground/80">
          <WorktreeMark
            label={worktreeLabel(session.worktree, tr)}
            deleted={session.worktree.status === "deleted"}
          />
        </span>
      )}
      <span className={hideIndicators ? "sr-only" : "contents"}>
        {mergedStatus ? (
          <SessionContinuationDot
            label={mergedStatus.label}
            active={mergedStatus.active}
            waiting={mergedStatus.waiting}
            error={mergedStatus.error}
            terminal={mergedStatus.terminal}
            unread={mergedStatus.unread}
          />
        ) : (
          <>
            {hideIndicators && session.readState?.status === "unread" && !status?.unread && (
              <span>
                {session.readState.latestResult
                  ? readStateCopy(locale).unread
                  : readStateCopy(locale).manualUnread}
              </span>
            )}
            {status?.dot && (
              <SessionContinuationDot
                label={status.label}
                active={status.active}
                waiting={status.waiting}
                terminal={status.terminal}
                unread={status.unread}
              />
            )}
          </>
        )}
        {status?.requiresRuntimeUpdate && (
          <span className="shrink-0 text-xs text-muted-foreground">{status.label}</span>
        )}
        {session.origin === "execution" && (
          <span
            role="img"
            aria-label={tr("sessions.executionSession")}
            title={tr("sessions.executionSession")}
            className="inline-flex shrink-0 text-muted-foreground"
          >
            <Bot size={12} aria-hidden="true" />
          </span>
        )}
        {session.worktree && (
          <WorktreeMark
            label={worktreeLabel(session.worktree, tr)}
            deleted={session.worktree.status === "deleted"}
          />
        )}
        {isInteractiveFork(session) && (
          <GitBranch
            size={12}
            aria-label={`${tr("conversations.forked")}: ${sessionSourceLabel(session, sessions, tr, formatDateTime)}`}
          />
        )}
      </span>
    </>
  );
}
