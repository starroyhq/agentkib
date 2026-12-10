import type { ReactNode } from "react";
import { Bot, CircleAlert, GitBranch } from "lucide-react";
import {
  readStateCopy,
  sessionContinuationCopy,
  sessionContinuationListState,
  SessionContinuationDot,
} from "@agentkib/session-ui";
import type { ConversationSessionSummary } from "@/core/types";
import { useI18n } from "@/core/useI18n";
import { isInteractiveFork, sessionSourceLabel, worktreeLabel } from "./session-labels";
import { SessionRowMenu } from "./SessionRowMenu";
import { WorktreeMark } from "./WorktreeMark";
import type { WorkerTeamActivityCounts } from "./sidebar-worker-role";

export function SessionDirectoryTrailing({
  session,
  sessions,
  workerSessions,
  teamActivity,
  local,
  remoteReadStateMarkSupported,
  onChanged,
  onDeleted,
  onRemovedFromList,
  onConnectTerminal,
  onOpenIntegrations,
  onOpenWorkspaces,
  onOpenLeadPanel,
  onOpenWorkspace,
  onOpenFork,
}: {
  session: ConversationSessionSummary;
  sessions: ConversationSessionSummary[];
  workerSessions: ConversationSessionSummary[];
  teamActivity?: WorkerTeamActivityCounts;
  local: boolean;
  remoteReadStateMarkSupported?: boolean;
  onChanged: () => void;
  onDeleted: () => void;
  onRemovedFromList: () => void;
  onConnectTerminal: () => void;
  onOpenIntegrations?: () => void;
  onOpenWorkspaces?: () => void;
  onOpenLeadPanel?: (targetSessionId: string) => void;
  onOpenWorkspace?: () => Promise<void>;
  onOpenFork?: () => void;
}) {
  const { locale, tr, formatDateTime } = useI18n();
  const status = sessionContinuationListState(session, locale);
  const continuationCopy = sessionContinuationCopy(locale);
  const unreadCopy = readStateCopy(locale);
  const isUnread = session.readState?.status === "unread";
  const unreadLabel = session.readState?.latestResult ? unreadCopy.unread : unreadCopy.manualUnread;
  const leadPaused =
    session.orchestration?.role === "lead" &&
    session.orchestration.paused &&
    !session.orchestration.recovering;
  const hasWaiting = Boolean(status?.waiting) || leadPaused || (teamActivity?.waiting ?? 0) > 0;
  const hasErrorOrOffline =
    session.remote?.online === false ||
    (!session.archived &&
      (session.continuation?.status === "failed" || session.continuation?.status === "error"));
  const hasRunning = Boolean(status?.active) || (teamActivity?.running ?? 0) > 0;
  const hasTerminal = Boolean(status?.terminal);

  // Strict 6-tier mutually exclusive priority (sidebar-cleanup §1.1):
  // 1. Waiting / Paused (amber) > 2. Error / Offline (red) > 3. Single Running spinner
  // > 4. Unread (primary dot) > 5. Terminal attached (8px green ring) > 6. Idle (blank)
  let indicator: ReactNode = null;
  if (hasWaiting) {
    const labelParts = [
      status?.waiting
        ? status.label
        : leadPaused
          ? tr("sessions.projectAgentPaused")
          : continuationCopy.waiting,
      isUnread && !status?.unread ? unreadLabel : "",
    ].filter(Boolean);
    indicator = <SessionContinuationDot label={labelParts.join(" · ")} waiting unread={isUnread} />;
  } else if (hasErrorOrOffline) {
    const baseLabel =
      session.remote?.online === false ? tr("remote.state.offline") : tr("conversation.failed");
    const label = isUnread ? `${baseLabel} · ${unreadLabel}` : baseLabel;
    indicator = <SessionContinuationDot label={label} error unread={isUnread} />;
  } else if (hasRunning) {
    const label = status?.active
      ? status.label
      : isUnread
        ? `${continuationCopy.running} · ${unreadLabel}`
        : continuationCopy.running;
    indicator = <SessionContinuationDot label={label} active unread={isUnread} />;
  } else if (isUnread) {
    indicator = (
      <SessionContinuationDot
        label={status?.unread ? status.label : unreadLabel}
        terminal={hasTerminal}
        unread
      />
    );
  } else if (hasTerminal) {
    indicator = <SessionContinuationDot label={status!.label} terminal />;
  } else if (status?.dot) {
    indicator = <SessionContinuationDot label={status.label} />;
  } else if (session.worktree) {
    indicator = (
      <WorktreeMark
        label={worktreeLabel(session.worktree, tr)}
        deleted={session.worktree.status === "deleted"}
      />
    );
  } else if (isInteractiveFork(session)) {
    indicator = (
      <GitBranch
        size={12}
        aria-label={`${tr("conversations.forked")}: ${sessionSourceLabel(session, sessions, tr, formatDateTime)}`}
      />
    );
  } else if (session.origin === "execution") {
    indicator = <Bot size={12} aria-label={tr("sessions.executionSession")} />;
  } else if (status?.requiresRuntimeUpdate) {
    indicator = (
      <span title={status.label}>
        <CircleAlert size={12} aria-hidden="true" />
      </span>
    );
  }
  return (
    <div
      className="session-directory-trailing relative mr-1 grid size-6 shrink-0 place-items-center"
      data-has-menu="true"
      data-has-indicator={!!indicator || undefined}
    >
      {/* The selection button retains the full accessible status description. */}
      <span
        aria-hidden="true"
        className="session-directory-indicator pointer-events-none absolute inset-0 grid place-items-center text-muted-foreground transition-opacity duration-150 motion-reduce:transition-none"
      >
        {indicator}
      </span>
      <SessionRowMenu
        session={session}
        sessions={workerSessions}
        canPin={local && !session.remote}
        pinOnly={!local}
        remoteReadStateMarkSupported={remoteReadStateMarkSupported}
        sidebar={{
          local,
          isMacOS: document.documentElement.dataset.platform === "macos",
          onOpenWorkspace,
          onOpenFork,
        }}
        onChanged={onChanged}
        onDeleted={onDeleted}
        onRemovedFromList={onRemovedFromList}
        onConnectTerminal={onConnectTerminal}
        onOpenIntegrations={onOpenIntegrations}
        onOpenWorkspaces={onOpenWorkspaces}
        onOpenLeadPanel={onOpenLeadPanel}
      />
    </div>
  );
}
