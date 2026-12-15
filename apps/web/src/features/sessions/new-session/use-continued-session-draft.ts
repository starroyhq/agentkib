import { useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import {
  consumeSessionContinuation,
  openSessionContinuation,
  sessionDegradationAuthority,
  sessionDegradationEntry,
  sessionContinuationToken,
  type NewSessionDraftStore,
  type NewSessionTarget,
  type SessionDegradationDraft,
} from "@agentkib/session-ui";
import type { useSession } from "@/features/conversation/web-session-context";
import { canStartSessions } from "../home/session-home";

declare module "@tanstack/react-router" {
  interface HistoryState {
    continuedDraftId?: string;
  }
}

type ContinuedDraft = { sourceId: string; target: NewSessionTarget; store: NewSessionDraftStore };

type Session = ReturnType<typeof useSession>;

/** The history entry holds only a token. Draft contents stay in this paired browser visit. */
export function useContinuedSessionDraft(
  session: Session,
  continuedDraftId: string | undefined,
  current: Session["current"],
  newEntryDisabled: boolean,
) {
  const { access, leaveSession, sessions, workspaces } = session;
  const navigate = useNavigate();
  const [continuations, setContinuations] = useState<{
    scope: string;
    client: typeof session.client;
    drafts: ReadonlyMap<string, ContinuedDraft>;
  }>();
  const canCreate = canStartSessions(access);
  const continuingAgent = sessionDegradationEntry(current?.agent)?.agent;
  const continuationScope = canCreate ? sessionDegradationAuthority(access) : undefined;
  const scopedDrafts =
    continuations &&
    continuations.scope === continuationScope &&
    continuations.client === session.client
      ? continuations.drafts
      : undefined;
  function canKeep({ sourceId, target, store }: ContinuedDraft) {
    if (
      !store.read().draft.target ||
      access?.disabledSessionProviders?.[target.agent] ||
      session.excludedSessionIds.has(sourceId)
    )
      return false;
    const source = sessions.find(({ id }) => id === sourceId);
    return (
      (!source ||
        (source.workspace_id === target.workspaceId &&
          source.agent === target.agent &&
          !("remote" in source && source.remote))) &&
      (!workspaces ||
        workspaces.some(
          (workspace) =>
            workspace.id === target.workspaceId && !("remote" in workspace && workspace.remote),
        ))
    );
  }
  const routeDraft = continuedDraftId ? scopedDrafts?.get(continuedDraftId) : undefined;
  const activeContinuedDraft = routeDraft && canKeep(routeDraft) ? routeDraft : undefined;
  // Retire inaccessible drafts before an old navigation entry can show them again.
  if (continuations && !scopedDrafts) setContinuations(undefined);
  else if (continuations && scopedDrafts) {
    const retained = new Map([...scopedDrafts].filter(([, draft]) => canKeep(draft)));
    if (retained.size !== scopedDrafts.size)
      setContinuations({ ...continuations, drafts: retained });
  }
  const onContinueInNewSession =
    !newEntryDisabled &&
    continuationScope &&
    current &&
    continuingAgent &&
    !access?.disabledSessionProviders?.[continuingAgent] &&
    !("remote" in current && current.remote) &&
    workspaces?.some(
      (workspace) =>
        workspace.id === current.workspace_id && !("remote" in workspace && workspace.remote),
    )
      ? (draft: SessionDegradationDraft, rejectedRequestId?: string) => {
          const target = { agent: continuingAgent, workspaceId: current.workspace_id };
          const store = openSessionContinuation(
            session.client,
            current,
            access,
            draft,
            rejectedRequestId,
          );
          if (!store) return;
          const continuedDraftId = sessionContinuationToken(store);
          if (!scopedDrafts?.has(continuedDraftId)) {
            setContinuations((previous) => {
              const drafts = new Map(
                previous?.scope === continuationScope && previous.client === session.client
                  ? previous.drafts
                  : undefined,
              );
              drafts.set(continuedDraftId, { sourceId: current.id, target, store });
              return { scope: continuationScope, client: session.client, drafts };
            });
          }
          leaveSession();
          void navigate({ to: "/sessions/new", state: { continuedDraftId } });
        }
      : undefined;

  function onContinuedDraftConsumed() {
    if (!continuedDraftId || !activeContinuedDraft) return;
    consumeSessionContinuation(session.client, activeContinuedDraft.store);
    setContinuations((previous) => {
      if (previous?.drafts.get(continuedDraftId) !== activeContinuedDraft) return previous;
      const drafts = new Map(previous.drafts);
      drafts.delete(continuedDraftId);
      return { ...previous, drafts };
    });
  }
  return {
    initial: activeContinuedDraft?.target,
    continuedDraft: activeContinuedDraft?.store,
    expiredContinuation: !!continuedDraftId && !activeContinuedDraft,
    onContinuedDraftConsumed,
    onContinueInNewSession,
  };
}
