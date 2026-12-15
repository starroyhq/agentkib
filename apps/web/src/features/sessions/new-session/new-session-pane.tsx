import { createContext, use, useEffect } from "react";
import {
  catalogCopy,
  newSessionCopy,
  NEW_SESSION_AGENTS,
  type SessionDegradationDraft,
  type NewSessionDraftStore,
  type NewSessionTarget,
} from "@agentkib/session-ui";
import { useSession } from "@/features/conversation/web-session-context";
import { canStartSessions } from "../home/session-home";
import { NewSessionComposer } from "./new-session-composer";
import { useOpenWhenListed } from "./use-open-when-listed";

export const NewSessionEntryContext = createContext<{
  initial?: Partial<NewSessionTarget>;
  continuedDraft?: NewSessionDraftStore;
  expiredContinuation?: boolean;
  onContinuedDraftConsumed?: () => void;
  onContinueInNewSession?: (draft: SessionDegradationDraft) => void;
}>({});

export function newSessionEntryStatus({
  access,
  indexEnabled,
  locale,
  t,
  catalogStatus,
  workspaces,
}: ReturnType<typeof useSession>) {
  if (!indexEnabled) return t.indexDisabled;
  if (!canStartSessions(access)) return t.unavailable;
  if (NEW_SESSION_AGENTS.every((agent) => !!access?.disabledSessionProviders?.[agent]))
    return newSessionCopy(locale).noInstalledAgent;
  if (catalogStatus === "error" && !workspaces?.length)
    return catalogCopy[locale].catalogNotUpdated;
}

export function NewSessionPane() {
  const session = useSession();
  const { selected, error, leaveSession } = session;
  const { initial, continuedDraft, expiredContinuation, onContinuedDraftConsumed } =
    use(NewSessionEntryContext);
  const openWhenListed = useOpenWhenListed();
  useEffect(() => {
    if (selected) leaveSession();
  }, [selected, leaveSession]);
  const status = expiredContinuation ? session.t.unavailable : newSessionEntryStatus(session);

  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-4 py-5 md:px-6 md:pt-8 md:pb-[max(2rem,8vh)] [@media(max-height:519px)]:justify-start">
      {status ? (
        <p role="status" className="text-base font-semibold">
          {status}
        </p>
      ) : (
        <div className="w-full max-w-3xl">
          <NewSessionComposer
            initial={initial}
            continuedDraft={continuedDraft}
            onContinuedDraftConsumed={onContinuedDraftConsumed}
            autoFocus
            disabled={!!error}
            onCreated={openWhenListed}
          />
        </div>
      )}
    </div>
  );
}
