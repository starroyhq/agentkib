import type { ComponentProps } from "react";
import { displaySessionTitle } from "@agentkib/session-catalog";
import { sessionDeleteDetail, SessionManagementRowMenu } from "@agentkib/session-ui";
import type { ConversationSessionSummary, SessionManagementAction } from "@agentkib/web-client";
import { Dialog } from "../../components/dialog";
import { dictionaries } from "../../i18n";
import { webSessionPlatform } from "../../session-platform";
import { useSession } from "../../web-session-context";
import { sessionCopyForSurface, sessionReason } from "../../session-copy";

function DeleteDialog({ children, footer, ...props }: ComponentProps<typeof Dialog>) {
  return (
    <Dialog
      {...props}
      showCloseButton={false}
      className="sm:max-w-lg [&>p]:-mt-2 [&>p]:p-0 [&>p]:text-sm"
    >
      {children}
      <div className="flex flex-wrap justify-end gap-2 [&>button]:h-11">{footer}</div>
    </Dialog>
  );
}

export function SessionRowMenu({
  session,
  pinOnly = false,
  sidebar = false,
  onOpenFork,
  onRemovedFromList,
}: {
  session: ConversationSessionSummary;
  pinOnly?: boolean;
  sidebar?: boolean;
  onOpenFork?: () => void;
  onRemovedFromList?: (sessionId: string) => void;
}) {
  const {
    client,
    locale,
    selected,
    capabilities,
    refresh,
    dropDeletedSession,
    applySessionReadState,
    access,
    error,
  } = useSession();
  const copy = sessionCopyForSurface(locale, "web");
  const reason = (action: SessionManagementAction, code: string) => {
    if (sidebar && code === "follower-operation-unverified")
      return sessionReason(locale, "native-operation-not-integrated", "web").text;
    if (action === "delete" && code === "codex-owner-busy") return copy.deleteOwnerBusy;
    if (
      action === "delete" &&
      (code === "claude-owner-busy" || code === "claude-background-session-running")
    )
      return copy.deleteClaudeOwnerBusy;
    return sessionReason(locale, code, "web").text;
  };
  return (
    <SessionManagementRowMenu
      session={session}
      client={client}
      locale={locale}
      canPin={!error && access?.device?.organize === true}
      pinOnly={pinOnly}
      readStateMark={{
        supported: access?.status === "approved" && access.readStateMarkVersion === 1,
        available: !error,
        scopeKey: access ? `${access.bootId}:${access.device?.id ?? ""}` : undefined,
        onUpdated: (readState) => applySessionReadState?.(session.id, readState),
      }}
      sidebar={sidebar ? { onOpenFork } : undefined}
      canManage={!sidebar || (!error && access?.device?.organize === true)}
      copy={copy}
      components={webSessionPlatform.components}
      sessionTitle={displaySessionTitle(session.title, dictionaries[locale].untitled)}
      deleteDescription={sessionDeleteDetail(session.agent, locale)}
      currentCapabilities={
        selected === session.id && capabilities?.sessionId === session.id ? capabilities : undefined
      }
      capabilitiesCacheScope={access ? `${access.bootId}:${access.device?.id ?? ""}` : ""}
      triggerClassName="session-row-menu size-11 shrink-0 p-0 text-muted-foreground opacity-0 transition-opacity group-hover/session:opacity-100 group-has-[:focus-visible]/session:opacity-100 data-[popup-open]:opacity-100 [@media(hover:none)]:opacity-100"
      iconSize={16}
      DeleteDialog={DeleteDialog}
      errorMessage={reason}
      onChanged={() => void refresh(true)}
      onRemovedFromList={() => {
        onRemovedFromList?.(session.id);
        void refresh(true);
      }}
      onDeleted={() => {
        dropDeletedSession(session.id);
        void refresh(true);
      }}
    />
  );
}
