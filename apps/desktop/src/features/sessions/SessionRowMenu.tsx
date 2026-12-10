import { useState, type ComponentProps } from "react";
import { Users } from "lucide-react";
import {
  MenuCapabilitySkeleton,
  sessionDeleteDetail,
  SessionManagementRowMenu,
  useKeepWindowedSessionRow,
  type SessionManagementRowMenuProps,
} from "@agentkib/session-ui";
import {
  sessionProviderDeclaration,
  type ConversationReadState,
  type ConversationReadStateMark,
} from "@agentkib/web-client";
import { useAppDialogs } from "@/components/AppDialogProvider";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@agentkib/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@agentkib/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@agentkib/ui/dropdown-menu";
import { Input } from "@agentkib/ui/input";
import { createDesktopConversationClient } from "@/core/conversation-bridge";
import type { ConversationSessionSummary } from "@/core/types";
import { useI18n } from "@/core/useI18n";
import { displaySessionTitle } from "@/features/workspace/session-title";
import {
  applyRemoteReadState,
  refreshRemoteCatalog,
  useRemoteCatalogStore,
} from "@/features/remote/remote-catalog-store";
import { remoteReadStateClient } from "@/features/remote/remote-read-state";
import { applyDesktopReadState } from "./conversation-catalog";
import {
  useConversationActiveCapabilities,
  useDesktopConversationWindow,
} from "./DesktopConversationWindow";
import { desktopReadScope, useDesktopReadScope } from "./read-state-scope";
import { Dialog as SessionDialog } from "./conversation/components/dialog";
import { sessionCopy, sessionReason } from "./conversation/session-copy";
import { SessionWorkerAssignmentDialog } from "./SessionWorkerAssignmentDialog";
import { workerAssignmentCopy } from "./worker-assignment-copy";

const components: SessionManagementRowMenuProps["components"] = {
  Button,
  Input,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  SessionDialog,
};

function RenameDialog({ title, onClose, children }: ComponentProps<typeof SessionDialog>) {
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        {children}
      </DialogContent>
    </Dialog>
  );
}

function DeleteDialog({
  title,
  description,
  onClose,
  children,
  footer,
}: ComponentProps<typeof SessionDialog>) {
  return (
    <AlertDialog open onOpenChange={(open) => !open && onClose()}>
      <AlertDialogContent className="w-[calc(100%-2rem)] rounded-2xl p-6 shadow-xl data-[size=default]:sm:max-w-lg">
        <AlertDialogHeader>
          <AlertDialogTitle className="text-lg font-semibold">{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        {children}
        <AlertDialogFooter className="m-0 flex-row justify-end border-0 bg-transparent p-0">
          {footer}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function SessionRowMenu({
  session,
  sessions = [],
  canPin = !session.remote,
  pinOnly = false,
  remoteReadStateMarkSupported,
  sidebar,
  onChanged,
  onDeleted,
  onRemovedFromList,
  onConnectTerminal,
  onOpenIntegrations,
  onOpenWorkspaces,
  onOpenLeadPanel,
}: {
  session: ConversationSessionSummary;
  sessions?: ConversationSessionSummary[];
  canPin?: boolean;
  pinOnly?: boolean;
  remoteReadStateMarkSupported?: boolean;
  sidebar?: SessionManagementRowMenuProps["sidebar"];
  onChanged?: () => void;
  onDeleted?: () => void;
  onRemovedFromList?: () => void;
  onConnectTerminal?: () => void;
  onOpenIntegrations?: () => void;
  onOpenWorkspaces?: () => void;
  onOpenLeadPanel?: (targetSessionId: string) => void;
}) {
  const { locale, tr } = useI18n();
  const copy = sessionCopy[locale];
  const dialogs = useAppDialogs();
  const windowConversation = useDesktopConversationWindow();
  const activeCapabilities = useConversationActiveCapabilities(
    session.remote ? undefined : session.id,
  );
  const [client] = useState(createDesktopConversationClient);
  const [assigningWorkers, setAssigningWorkers] = useState(false);
  useKeepWindowedSessionRow(assigningWorkers);
  const assignment = workerAssignmentCopy[locale];
  const offersAssignment = sessionProviderDeclaration(session.agent)?.projectAgent?.lead === true;
  const assignmentUnavailable =
    session.orchestration?.role === "worker" ||
    session.availability !== "readable" ||
    session.archived ||
    session.sidechain;
  const currentScope = useDesktopReadScope();
  const remoteHostEpoch = useRemoteCatalogStore((state) =>
    session.remote ? (state.hostEpochs[session.remote.host_id] ?? 0) : 0,
  );
  const readStateMark: SessionManagementRowMenuProps["readStateMark"] = session.remote
    ? {
        supported: remoteReadStateMarkSupported === true,
        available: session.remote.online === true,
        scopeKey: `remote:${session.remote.host_id}`,
        submit: (
          expectedVersion: string,
          seenResultId: string | null,
          mark: ConversationReadStateMark,
        ) =>
          remoteReadStateClient(session.remote!.host_id, session.remote!.original_id).markReadState(
            session.remote!.original_id,
            expectedVersion,
            seenResultId,
            mark,
          ),
        onUpdated: (readState: ConversationReadState, dispatch) => {
          applyRemoteReadState(
            session.remote!.host_id,
            session.remote!.original_id,
            readState,
            dispatch.version,
            dispatch.manualVersion,
          );
          void refreshRemoteCatalog(session.remote!.host_id, true);
        },
      }
    : {
        available: currentScope.ready,
        scopeKey: currentScope.ready ? currentScope.key : undefined,
        getScopeKey: () => {
          const scope = desktopReadScope();
          return scope.ready ? scope.key : undefined;
        },
        cacheHost: window.desktopConversation ?? client,
        onUpdated: (readState: ConversationReadState, dispatch) => {
          if (!dispatch.scopeKey) return;
          const scope = desktopReadScope();
          if (scope.ready && scope.key === dispatch.scopeKey) {
            applyDesktopReadState(
              dispatch.scopeKey,
              session.id,
              readState,
              dispatch.version,
              dispatch.manualVersion,
            );
          }
        },
      };
  return (
    <>
      <SessionManagementRowMenu
        session={session}
        client={client}
        locale={locale}
        canPin={canPin}
        pinOnly={pinOnly}
        readStateMark={readStateMark}
        sidebar={
          sidebar ? { ...sidebar, local: sidebar.local === true && !session.remote } : undefined
        }
        copy={copy}
        components={components}
        sessionTitle={displaySessionTitle(session.title ?? undefined, tr)}
        deleteDescription={sessionDeleteDetail(session.agent, locale)}
        currentCapabilities={!session.remote ? activeCapabilities : undefined}
        capabilitiesCache={windowConversation?.menuCapabilitiesCache}
        capabilitiesCacheScope={
          session.remote
            ? `remote:${session.remote.host_id}:${remoteHostEpoch}`
            : currentScope.ready
              ? currentScope.key
              : ""
        }
        triggerClassName="session-row-menu size-6 shrink-0 rounded-md p-0 text-muted-foreground opacity-0 transition-opacity motion-reduce:transition-none group-hover/session:opacity-100 group-has-[:focus-visible]/session:opacity-100 hover:text-foreground data-[popup-open]:opacity-100 [@media(hover:none)]:opacity-100"
        triggerSize="sm"
        iconSize={15}
        extraMenuItems={
          offersAssignment
            ? (features, capabilityState) => {
                const needsCapabilities = session.agent === "antigravity" && !assignmentUnavailable;
                const deferred = needsCapabilities && !features;
                const providerDisabled =
                  needsCapabilities &&
                  features !== undefined &&
                  features.sessionReason === "antigravity-acp-disabled";
                const disabled = assignmentUnavailable || providerDisabled;
                return (
                  <DropdownMenuItem
                    disabled={disabled}
                    aria-busy={(needsCapabilities && capabilityState.loading) || undefined}
                    data-capability-error={
                      (needsCapabilities && capabilityState.failed) || undefined
                    }
                    closeOnClick={deferred ? false : undefined}
                    onClick={() => !disabled && !deferred && setAssigningWorkers(true)}
                  >
                    <Users aria-hidden="true" />
                    {assignment.menu}
                    {needsCapabilities && capabilityState.showSkeleton && (
                      <MenuCapabilitySkeleton />
                    )}
                  </DropdownMenuItem>
                );
              }
            : undefined
        }
        RenameDialog={RenameDialog}
        RenameFooter={DialogFooter}
        DeleteDialog={DeleteDialog}
        errorMessage={(_, code) => sessionReason(locale, code).text}
        onArchiveError={(description) => dialogs.notify({ description })}
        onChanged={onChanged}
        onDeleted={onDeleted}
        onRemovedFromList={onRemovedFromList}
      />
      {assigningWorkers && (
        <SessionWorkerAssignmentDialog
          session={session}
          sessions={sessions}
          onClose={() => setAssigningWorkers(false)}
          onChanged={onChanged}
          onConnectTerminal={onConnectTerminal}
          onOpenIntegrations={onOpenIntegrations}
          onOpenWorkspaces={onOpenWorkspaces}
          onOpenLeadPanel={onOpenLeadPanel}
        />
      )}
    </>
  );
}
