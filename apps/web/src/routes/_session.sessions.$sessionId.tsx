import { use, useEffect, useRef } from "react";
import { MetadataOnlySessionHistory, hasMetadataOnlySessionHistory } from "@agentkib/session-ui";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { SessionReader } from "@/features/conversation/features/sessions/web-session-reader";
import { buttonVariants } from "@agentkib/ui/button";
import { cn } from "@/features/conversation/lib/utils";
import { useSession } from "@/features/conversation/web-session-context";
import { NewSessionEntryContext } from "@/features/sessions/new-session/new-session-pane";
export const Route = createFileRoute("/_session/sessions/$sessionId")({ component: Session });
function Session() {
  const { sessionId } = Route.useParams();
  const {
    access,
    client,
    choose,
    leaveSession,
    locale,
    sessions,
    selected,
    workspaces,
    t,
    indexEnabled,
    excludedSessionIds,
  } = useSession();
  const { onContinueInNewSession } = use(NewSessionEntryContext);
  const navigate = useNavigate();
  const excluded = excludedSessionIds.has(sessionId);
  const record = sessions.find((session) => session.id === sessionId);
  const readable = record?.availability === "readable";
  const metadataOnly =
    record && hasMetadataOnlySessionHistory(record) && !("remote" in record && record.remote);
  const opened = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (excluded) {
      void choose(sessionId);
      void navigate({ to: "/sessions", replace: true });
      return;
    }
    if (indexEnabled && metadataOnly) {
      opened.current = undefined;
      if (selected) leaveSession();
      return;
    }
    if (readable && opened.current !== sessionId) {
      opened.current = sessionId;
      void choose(sessionId);
    }
  }, [
    sessionId,
    readable,
    choose,
    excluded,
    indexEnabled,
    leaveSession,
    metadataOnly,
    navigate,
    selected,
  ]);
  if (excluded) return null;
  if (!workspaces && indexEnabled)
    return (
      <p role="status" className="p-8 text-sm text-muted-foreground">
        {t.loading}
      </p>
    );
  if (indexEnabled && metadataOnly && record)
    return (
      <MetadataOnlySessionHistory
        agent={record.agent}
        locale={locale}
        onNewSession={
          onContinueInNewSession &&
          (() => onContinueInNewSession({ text: "", files: [], references: [] }))
        }
        source={
          onContinueInNewSession && {
            client,
            current: record,
            access,
            continueDraft: onContinueInNewSession,
          }
        }
      />
    );
  if (!indexEnabled || !readable)
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-4 p-8 text-center">
        <p className="text-sm text-muted-foreground">{t.unavailable}</p>
        <Link className={cn(buttonVariants({ variant: "outline", surface: "web" }))} to="/sessions">
          {t.back}
        </Link>
      </div>
    );
  return selected === sessionId ? (
    <SessionReader />
  ) : (
    <p role="status" className="p-8 text-sm text-muted-foreground">
      {t.loading}
    </p>
  );
}
