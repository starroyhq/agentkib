import {
  useCallback,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import type {
  Access,
  ConversationSessionSummary,
  ResolvedHistoryReference,
  WebClient,
} from "@agentkib/web-client";
import {
  sessionDegradationScope,
  type SessionDegradationDraft,
} from "../../agents/session-degradation";
import { updateRejectedSessionDraft } from "../../session-continuation-drafts";
import { sessionDegradationMemory, type SessionControlNotice } from "./session-control-notice";
import { isDraftBoundControl } from "./use-retryable-session-action";

export function useSessionInputDraft({
  client,
  selection,
  accessRef,
  catalogSessions,
  retention,
  canRetainPage,
  retryAction,
  setConnectionNotice,
}: {
  client: WebClient;
  selection: RefObject<string>;
  accessRef: RefObject<Access | undefined>;
  catalogSessions: RefObject<ConversationSessionSummary[]>;
  retention?: { setDraft(id: string, text: string): void };
  canRetainPage(): boolean;
  retryAction: { clear(): void };
  setConnectionNotice: Dispatch<SetStateAction<SessionControlNotice>>;
}) {
  const [message, publishMessage] = useState("");
  const messageValue = useRef(message);
  messageValue.current = message;
  const movedText = useRef(new Map<string, string>());
  const [historySearchOpen, setHistorySearchOpen] = useState(false);
  const [historyReferences, publishHistoryReferences] = useState<ResolvedHistoryReference[]>([]);
  const historyReferencesValue = useRef<ResolvedHistoryReference[]>([]);
  const updateSourceDraft = useCallback(
    (draft: Partial<SessionDegradationDraft>, edit: boolean) => {
      const record = catalogSessions.current.find((item) => item.id === selection.current);
      if (edit) sessionDegradationMemory(client).editInput(record, accessRef.current, draft);
      updateRejectedSessionDraft(client, record, accessRef.current, draft);
    },
    [client, catalogSessions, accessRef, selection],
  );
  const setHistoryReferences = useCallback(
    (references: ResolvedHistoryReference[], edit = true) => {
      historyReferencesValue.current = references;
      publishHistoryReferences(references);
      updateSourceDraft({ references }, edit);
    },
    [updateSourceDraft],
  );
  const setMessage = useCallback(
    (text: string, edit = true) => {
      const id = selection.current;
      if (id && canRetainPage()) retention?.setDraft(id, text);
      if (movedText.current.has(id)) movedText.current.set(id, text);
      publishMessage(text);
      updateSourceDraft({ text }, edit);
      if (edit)
        setConnectionNotice((previous) => {
          if (previous.notice !== "notDispatched" || !isDraftBoundControl(previous.source))
            return previous;
          retryAction.clear();
          return { online: previous.online };
        });
    },
    [selection, canRetainPage, retention, updateSourceDraft, setConnectionNotice, retryAction],
  );
  const restoreRefusedDraft = useCallback(
    ({ text, references }: SessionDegradationDraft, scope: string) => {
      const record = catalogSessions.current.find(({ id }) => id === selection.current);
      if (sessionDegradationScope(record, accessRef.current) !== scope) return;
      setMessage(text, false);
      setHistoryReferences([...references], false);
    },
    [catalogSessions, selection, accessRef, setMessage, setHistoryReferences],
  );
  return {
    message,
    messageValue,
    movedText,
    setMessage,
    historySearchOpen,
    setHistorySearchOpen,
    historyReferences,
    historyReferencesValue,
    setHistoryReferences,
    restoreRefusedDraft,
  };
}
