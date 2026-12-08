import { useMemo } from "react";
import { displaySessionTitle } from "@agentkib/session-catalog";
import { SessionTranscript, WorkerDisplayNameProvider } from "@agentkib/session-ui";
import type { ConversationEvent, ConversationSessionSummary } from "@/core/types";
import { useI18n } from "@/core/useI18n";

export interface ConversationTranscriptProps {
  events: ConversationEvent[];
  sessionKey: string;
  selected?: ConversationSessionSummary;
  sessions?: readonly ConversationSessionSummary[];
  incomplete?: boolean;
  hasEarlier?: boolean;
  historyDetailTurnId?: string;
  loadingEarlier?: boolean;
  loadEarlier?: (turnId?: string) => void;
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
  loadEarlier,
}: ConversationTranscriptProps) {
  const { tr, locale } = useI18n();
  const displaySessions = useMemo(() => {
    if (!sessions) return undefined;
    const remoteHostId = selected?.remote?.host_id;
    if (remoteHostId) {
      return sessions
        .filter((candidate) => candidate.remote?.host_id === remoteHostId)
        .map((candidate) => ({
          ...candidate,
          id: candidate.remote!.original_id,
          remote: undefined,
        }));
    }
    return sessions.filter((candidate) => !candidate.remote);
  }, [selected?.remote?.host_id, sessions]);
  const transcript = (
    <SessionTranscript
      key={sessionKey}
      events={events}
      locale={locale}
      incomplete={incomplete}
      hasEarlier={hasEarlier}
      historyDetailTurnId={historyDetailTurnId}
      loadingEarlier={loadingEarlier}
      earlierLabel={tr("sessions.loadEarlier")}
      onLoadEarlier={loadEarlier}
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
  if (!displaySessions) return transcript;
  return (
    <WorkerDisplayNameProvider
      sessions={displaySessions}
      leadId={selected?.remote?.original_id ?? selected?.id}
      untitled={tr("conversations.untitled")}
      displayTitle={displaySessionTitle}
    >
      {transcript}
    </WorkerDisplayNameProvider>
  );
}
