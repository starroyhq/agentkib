import type { ReactNode } from "react";
import { Bot, CircleAlert, GitBranch } from "lucide-react";
import {
  readStateCopy,
  sessionContinuationCopy,
  sessionContinuationListState,
  SessionContinuationDot,
} from "@agentkib/session-ui";
import type { ConversationSessionSummary, SupportedLocale } from "@/core/types";
import { useI18n } from "@/core/useI18n";
import { isInteractiveFork, sessionSourceLabel, worktreeLabel } from "./session-labels";
import { SessionRowMenu } from "./SessionRowMenu";
import { WorktreeMark } from "./WorktreeMark";
import type { WorkerTeamActivityCounts } from "./sidebar-worker-role";
import { workerDrawerCopy } from "./worker-drawer-copy";

export type ResolvedSessionTrailingStatus = {
  tone: "waiting" | "error" | "running" | "unread" | "terminal" | "muted";
  label: string;
  unread: boolean;
  waiting?: boolean;
  error?: boolean;
  active?: boolean;
  terminal?: boolean;
};

/**
 * Single 6-tier mutually exclusive status resolver shared by the visual trailing slot
 * and the row selection button's accessible name (sidebar-cleanup §1.1):
 * 1. Waiting / Paused (amber) > 2. Error / Offline (red) > 3. Single Running spinner
 * > 4. Unread (primary dot) > 5. Terminal attached (8px green ring) > 6. Idle (undefined)
 */
export function resolveSessionTrailingStatus({
  session,
  locale,
  tr,
  teamActivity,
}: {
  session: ConversationSessionSummary;
  locale: SupportedLocale;
  tr: (key: string) => string;
  teamActivity?: WorkerTeamActivityCounts;
}): ResolvedSessionTrailingStatus | undefined {
  const status = sessionContinuationListState(session, locale);
  const continuationCopy = sessionContinuationCopy(locale);
  const drawerCopy = workerDrawerCopy[locale];
  const unreadCopy = readStateCopy(locale);
  const isUnread = session.readState?.status === "unread";
  const unreadLabel = session.readState?.latestResult ? unreadCopy.unread : unreadCopy.manualUnread;
  const leadPaused =
    session.orchestration?.role === "lead" &&
    session.orchestration.paused &&
    !session.orchestration.recovering;
  const teamWaiting = teamActivity?.waiting ?? 0;
  const teamRunning = teamActivity?.running ?? 0;
  const hasWaiting = Boolean(status?.waiting) || leadPaused || teamWaiting > 0;
  const hasErrorOrOffline =
    session.remote?.online === false ||
    (!session.archived &&
      (session.continuation?.status === "failed" || session.continuation?.status === "error"));
  const hasRunning = Boolean(status?.active) || teamRunning > 0;
  const hasTerminal = Boolean(status?.terminal);

  if (hasWaiting) {
    const labelParts = [
      status?.waiting
        ? status.label
        : leadPaused
          ? tr("sessions.projectAgentPaused")
          : teamWaiting > 0
            ? drawerCopy.summaryWaiting(teamWaiting)
            : continuationCopy.waiting,
      isUnread && !status?.waiting ? unreadLabel : "",
    ].filter(Boolean);
    return {
      tone: "waiting",
      label: labelParts.join(" · "),
      waiting: true,
      unread: isUnread,
    };
  }
  if (hasErrorOrOffline) {
    const baseLabel =
      session.remote?.online === false ? tr("remote.state.offline") : tr("conversation.failed");
    return {
      tone: "error",
      label: isUnread ? `${baseLabel} · ${unreadLabel}` : baseLabel,
      error: true,
      unread: isUnread,
    };
  }
  if (hasRunning) {
    const label = status?.active
      ? status.label
      : teamRunning > 0
        ? isUnread
          ? `${drawerCopy.summaryRunning(teamRunning)} · ${unreadLabel}`
          : drawerCopy.summaryRunning(teamRunning)
        : isUnread
          ? `${continuationCopy.running} · ${unreadLabel}`
          : continuationCopy.running;
    return {
      tone: "running",
      label,
      active: true,
      unread: isUnread,
    };
  }
  if (isUnread) {
    return {
      tone: "unread",
      label: status?.unread ? status.label : unreadLabel,
      terminal: hasTerminal,
      unread: true,
    };
  }
  if (hasTerminal) {
    return {
      tone: "terminal",
      label: status!.label,
      terminal: true,
      unread: false,
    };
  }
  if (status?.dot) {
    return {
      tone: "muted",
      label: status.label,
      unread: false,
    };
  }
  return undefined;
}

export function SessionDirectoryTrailing({
  session,
  sessions,
  workerSessions,
  teamActivity,
  resolvedStatus,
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
  resolvedStatus?: ResolvedSessionTrailingStatus;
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
  const trailingStatus =
    resolvedStatus !== undefined
      ? resolvedStatus
      : resolveSessionTrailingStatus({ session, locale, tr, teamActivity });

  let indicator: ReactNode = null;
  if (trailingStatus) {
    indicator = (
      <SessionContinuationDot
        label={trailingStatus.label}
        waiting={trailingStatus.waiting}
        error={trailingStatus.error}
        active={trailingStatus.active}
        terminal={trailingStatus.terminal}
        unread={trailingStatus.unread}
      />
    );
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
      {/* The selection button retains the full accessible status description from the same resolver. */}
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
