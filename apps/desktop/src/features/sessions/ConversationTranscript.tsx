import { useMemo } from "react";
import { displaySessionTitle } from "@agentkib/session-catalog";
import {
  SessionTranscript,
  WorkerDisplayNameProvider,
  type WorkerDisplaySession,
} from "@agentkib/session-ui";
import type { ConversationEvent, ConversationSessionSummary } from "@/core/types";
import { useI18n } from "@/core/useI18n";
import { unwrapRemoteRecordId } from "@/features/remote/remote-record-id";

export interface ConversationTranscriptProps {
  events: ConversationEvent[];
  sessionKey: string;
  selected?: ConversationSessionSummary;
  sessions?: readonly ConversationSessionSummary[];
  incomplete?: boolean;
  hasEarlier?: boolean;
  historyDetailTurnId?: string;
  loadingEarlier?: boolean;
  earlierError?: string;
  earlierRetryLabel?: string;
  loadEarlier?: (turnId?: string) => void | Promise<void>;
  onRetryEarlier?: () => void | Promise<void>;
}

export function scopeTranscriptWorkerDisplay(
  sessions: readonly ConversationSessionSummary[],
  selected?: ConversationSessionSummary,
): {
  sessions: WorkerDisplaySession[];
  leadId?: string;
  normalizeId?: (id: string) => string;
} {
  const remoteHostId = selected?.remote?.host_id;
  if (!remoteHostId) {
    return {
      sessions: sessions.filter((candidate) => !candidate.remote),
      leadId: selected?.id,
    };
  }
  const normalizeId = (id: string) => unwrapRemoteRecordId(remoteHostId, id);
  return {
    sessions: sessions
      .filter((candidate) => candidate.remote?.host_id === remoteHostId)
      .map((candidate) => ({
        ...candidate,
        id: candidate.remote!.original_id,
        remote: undefined,
      })),
    leadId: selected.remote?.original_id ?? selected.id,
    normalizeId,
  };
}

export function ConversationTranscript({
  events,
  sessionKey,
  selected,
  sessions,
  incomplete,
  hasEarlier,
  historyDetailTurnId,
  loadingEarlier,
  earlierError,
  earlierRetryLabel,
  loadEarlier,
  onRetryEarlier,
}: ConversationTranscriptProps) {
  const { tr, locale } = useI18n();
  const displayScope = useMemo(
    () => (sessions ? scopeTranscriptWorkerDisplay(sessions, selected) : undefined),
    [selected, sessions],
  );
  const transcript = (
    <SessionTranscript
      key={sessionKey}
      events={events}
      locale={locale}
      incomplete={incomplete}
      hasEarlier={hasEarlier}
      historyDetailTurnId={historyDetailTurnId}
      loadingEarlier={loadingEarlier}
      earlierError={earlierError}
      earlierRetryLabel={earlierRetryLabel}
      earlierLabel={tr("sessions.loadEarlier")}
      onLoadEarlier={loadEarlier}
      onRetryEarlier={onRetryEarlier}
      labels={{
        process: tr("sessions.process"),
        tools: tr("conversation.tools"),
        failed: tr("conversation.failed"),
        attachments: tr("conversation.attachments"),
        truncated: tr("conversations.contentTruncated"),
        unknownTool: tr("conversations.tool"),
        partialTurn: tr("sessions.partialTurn"),
        timestamp: tr("sessions.recordTime"),
      }}
    />
  );
  if (!displayScope) return transcript;
  return (
    <WorkerDisplayNameProvider
      sessions={displayScope.sessions}
      leadId={displayScope.leadId}
      normalizeId={displayScope.normalizeId}
      untitled={tr("conversations.untitled")}
      displayTitle={displaySessionTitle}
    >
      {transcript}
    </WorkerDisplayNameProvider>
  );
}
