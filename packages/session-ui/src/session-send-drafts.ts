import { useCallback, useRef, useState, type RefObject } from "react";
import type {
  ConversationSessionSummary,
  Live,
  ResolvedHistoryReference,
  SessionResource,
  WebClient,
} from "@agentkib/web-client";
import type { PendingSendPreview } from "./session-control";
import type { RetainedAttachment } from "./use-composer-attachments";

export type SendDraftContext = {
  attachments?: readonly RetainedAttachment[];
  attachmentNames: string[];
  attachmentFiles: File[];
  resources: SessionResource[];
  restore?: () => boolean;
};
type ComposerSendDraft = {
  hasContext: boolean;
  peekFiles?: () => File[];
  snapshot?: () => SendDraftContext;
  invalidateUploads?: (ids: readonly string[]) => void;
  take: () => SendDraftContext;
  restore: (context: SendDraftContext) => void;
  focus: () => void;
};

export function useSendDraftRegistration() {
  const sendDraftVersion = useRef<{ draft?: ComposerSendDraft }>(undefined);
  const registerSendDraft = useCallback((draft?: ComposerSendDraft) => {
    const version = { draft };
    sendDraftVersion.current = version;
    return () => {
      if (sendDraftVersion.current === version) sendDraftVersion.current = undefined;
    };
  }, []);
  return { sendDraftVersion, registerSendDraft };
}

type RefusedDraftState = {
  sessions: ConversationSessionSummary[];
  live: Live | undefined;
  selection: RefObject<string>;
  excludedIds: RefObject<ReadonlySet<string>>;
  catalogSessions: RefObject<ConversationSessionSummary[]>;
  liveValue: RefObject<Live | undefined>;
  durableScope: RefObject<string | undefined>;
  messageValue: RefObject<string>;
  historyReferencesValue: RefObject<ResolvedHistoryReference[]>;
  sendDraftVersion: ReturnType<typeof useSendDraftRegistration>["sendDraftVersion"];
  setMessage: (message: string) => void;
  setHistoryReferences: (references: ResolvedHistoryReference[]) => void;
  setNotice: (notice: "notDispatched", reason: undefined, source: "send") => void;
};

export function useRefusedSends(
  client: WebClient,
  selected: string,
  scope: string | undefined,
  {
    sessions,
    live,
    selection,
    excludedIds,
    catalogSessions,
    liveValue,
    durableScope,
    messageValue,
    historyReferencesValue,
    sendDraftVersion,
    setMessage,
    setHistoryReferences,
    setNotice,
  }: RefusedDraftState,
) {
  const selectedWorkspaceId = sessions.find(
    (row) => row.id === selected && row.availability === "readable",
  )?.workspace_id;
  const selectedLiveWorkspaceId = live?.sessionId === selected ? live.workspaceId : undefined;
  const [entries, setEntries] = useState<
    {
      client: WebClient;
      sessionId: string;
      scope: string;
      workspaceId?: string;
      stillAuthorized?: () => boolean;
      preview: PendingSendPreview;
    }[]
  >([]);
  const matchesWorkspace = (sessionId: string, workspaceId: string | undefined) => {
    if (workspaceId === undefined) return true;
    const current = liveValue.current;
    return (
      catalogSessions.current.some(
        (row) =>
          row.id === sessionId &&
          row.workspace_id === workspaceId &&
          row.availability === "readable",
      ) &&
      (current?.sessionId !== sessionId ||
        current.workspaceId === undefined ||
        current.workspaceId === workspaceId)
    );
  };
  const remove = (requestId: string) =>
    setEntries((current) => current.filter(({ preview }) => preview.requestId !== requestId));
  const keep = (
    sessionId: string,
    preview: PendingSendPreview,
    references: ResolvedHistoryReference[],
    context?: SendDraftContext,
    workspaceId?: string,
    stillAuthorized?: () => boolean,
  ) => {
    if (
      !scope ||
      (durableScope.current && durableScope.current !== scope) ||
      stillAuthorized?.() === false
    )
      return;
    const restore = (focus: boolean) => {
      if (
        selection.current !== sessionId ||
        excludedIds.current.has(sessionId) ||
        durableScope.current !== scope ||
        !matchesWorkspace(sessionId, workspaceId) ||
        stillAuthorized?.() === false
      )
        return false;
      const composer = sendDraftVersion.current?.draft;
      if (
        messageValue.current ||
        historyReferencesValue.current.length ||
        composer?.hasContext ||
        (context && !composer)
      ) {
        if (focus) composer?.focus();
        return false;
      }
      if (context) composer?.restore(context);
      setHistoryReferences(references);
      messageValue.current = preview.text;
      setMessage(preview.text);
      if (focus) composer?.focus();
      setNotice("notDispatched", undefined, "send");
      return true;
    };
    if (restore(false)) return;
    setEntries((current) =>
      current.some((entry) => entry.preview.requestId === preview.requestId)
        ? current
        : [
            ...current,
            {
              client,
              sessionId,
              scope,
              workspaceId,
              stillAuthorized,
              preview: {
                ...preview,
                attachmentNames: context?.attachmentNames,
                attachmentFiles: context?.attachmentFiles,
                recover: () => {
                  if (restore(true)) remove(preview.requestId);
                },
              },
            },
          ],
    );
  };
  const reset = useCallback(() => setEntries([]), []);
  const previews = entries.flatMap((entry) =>
    entry.client === client &&
    entry.sessionId === selected &&
    entry.scope === scope &&
    entry.stillAuthorized?.() !== false &&
    (entry.workspaceId === undefined ||
      (selectedWorkspaceId === entry.workspaceId &&
        (selectedLiveWorkspaceId === undefined || selectedLiveWorkspaceId === entry.workspaceId)))
      ? [entry.preview]
      : [],
  );
  return { keep, reset, previews };
}
