import { useRef, useState, type ComponentProps } from "react";
import { UserMinus, Users } from "lucide-react";
import {
  extractProjectAgentFailure,
  MenuCapabilitySkeleton,
  projectAgentCopy,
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
import { useLiquidGlass } from "@/core/liquid-glass";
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
import { desktopProjectAgentClient } from "./conversation/features/sessions/project-agent-adapter";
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
  const liquidGlass = useLiquidGlass();
  const copy = sessionCopy[locale];
  const dialogs = useAppDialogs();
  const windowConversation = useDesktopConversationWindow();
  const activeCapabilities = useConversationActiveCapabilities(
    session.remote ? undefined : session.id,
  );
  const [client] = useState(createDesktopConversationClient);
  const [assigningWorkers, setAssigningWorkers] = useState(false);
  const [releasingLead, setReleasingLead] = useState(false);
  const [releaseBusy, setReleaseBusy] = useState(false);
  const [releaseError, setReleaseError] = useState("");
  useKeepWindowedSessionRow(assigningWorkers || releasingLead);
  const assignment = workerAssignmentCopy[locale];
  const projectAgentText = projectAgentCopy(locale);
  const isExistingLead = session.orchestration?.role === "lead" && !session.remote;
  const rowProjectAgent =
    session.projectAgent ?? sessionProviderDeclaration(session.agent)?.projectAgent;
  const assignmentUnavailable =
    session.orchestration?.role === "worker" ||
    session.availability !== "readable" ||
    session.archived ||
    session.sidechain;
  const latestLeadGuardRef = useRef({
    sessionId: session.id,
    isExistingLead,
    assignmentUnavailable,
  });
  latestLeadGuardRef.current = {
    sessionId: session.id,
    isExistingLead,
    assignmentUnavailable,
  };
  const staleLeadNotice = {
    "zh-CN": "会话状态已更新，请重新打开菜单后再试",
    "zh-Hant": "對話狀態已更新，請重新開啟選單後再試",
    "en-US": "Session state changed while the menu was open; reopen the menu to try again",
    "ja-JP":
      "メニュー表示中にセッションの状態が更新されたため、もう一度メニューを開いて選択してください",
  }[locale];
  const confirmReleaseLead = async () => {
    if (releaseBusy) return;
    setReleaseBusy(true);
    setReleaseError("");
    try {
      await desktopProjectAgentClient.manageProjectAgent({
        sessionId: session.id,
        operation: "release",
      });
      setReleasingLead(false);
      onChanged?.();
    } catch (error) {
      setReleaseError(extractProjectAgentFailure(error, locale).phrase);
    } finally {
      setReleaseBusy(false);
    }
  };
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
          sidebar
            ? {
                isMacOS: document.documentElement.dataset.platform === "macos",
                ...sidebar,
                local: sidebar.local === true && !session.remote,
              }
            : undefined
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
        triggerClassName={
          sidebar?.workerMenu
            ? "worker-drawer-icon-btn inline-flex size-6 shrink-0 items-center justify-center rounded-md"
            : "session-row-menu size-8 shrink-0 rounded-lg p-0 text-muted-foreground opacity-0 transition-opacity group-hover/session:opacity-100 group-has-[:focus-visible]/session:opacity-100 hover:text-foreground data-[popup-open]:opacity-100 data-[retrying]:opacity-100 [@media(hover:none)]:opacity-100"
        }
        triggerSize="sm"
        iconSize={sidebar?.workerMenu ? 14 : 15}
        extraMenuItems={(features, capabilityState) => {
          const boundSessionId = session.id;
          const projectAgent = features?.projectAgent ?? rowProjectAgent;
          if (projectAgent?.lead === true) {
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
                data-capability-error={(needsCapabilities && capabilityState.failed) || undefined}
                closeOnClick={deferred ? false : undefined}
                onClick={() => {
                  if (disabled || deferred) return;
                  const latest = latestLeadGuardRef.current;
                  if (latest.sessionId !== boundSessionId || latest.assignmentUnavailable) {
                    void dialogs.notify({ title: assignment.menu, description: staleLeadNotice });
                    return;
                  }
                  setAssigningWorkers(true);
                }}
              >
                <Users aria-hidden="true" />
                {assignment.menu}
                {needsCapabilities && capabilityState.showSkeleton && <MenuCapabilitySkeleton />}
              </DropdownMenuItem>
            );
          }
          if (isExistingLead) {
            return (
              <DropdownMenuItem
                onClick={() => {
                  const latest = latestLeadGuardRef.current;
                  if (latest.sessionId !== boundSessionId || !latest.isExistingLead) {
                    void dialogs.notify({
                      title: projectAgentText.release,
                      description: staleLeadNotice,
                    });
                    return;
                  }
                  setReleaseError("");
                  setReleasingLead(true);
                }}
              >
                <UserMinus aria-hidden="true" />
                {projectAgentText.release}
              </DropdownMenuItem>
            );
          }
          return null;
        }}
        RenameDialog={RenameDialog}
        RenameFooter={DialogFooter}
        DeleteDialog={DeleteDialog}
        prewarmOnHover={liquidGlass.active}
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
      {releasingLead && (
        <AlertDialog
          open
          onOpenChange={(open) => {
            if (!open && !releaseBusy) setReleasingLead(false);
          }}
        >
          <AlertDialogContent className="w-[calc(100%-2rem)] rounded-2xl p-6 shadow-xl data-[size=default]:sm:max-w-lg">
            <AlertDialogHeader>
              <AlertDialogTitle className="text-lg font-semibold">
                {projectAgentText.release}
              </AlertDialogTitle>
              <AlertDialogDescription>{projectAgentText.releaseConfirm}</AlertDialogDescription>
            </AlertDialogHeader>
            {releaseError && (
              <p role="alert" className="text-sm text-destructive-text">
                {releaseError}
              </p>
            )}
            <AlertDialogFooter className="m-0 flex-row justify-end gap-2 border-0 bg-transparent p-0">
              <Button
                type="button"
                variant="outline"
                disabled={releaseBusy}
                onClick={() => setReleasingLead(false)}
              >
                {projectAgentText.cancel}
              </Button>
              <Button
                type="button"
                variant="destructive"
                disabled={releaseBusy}
                onClick={() => void confirmReleaseLead()}
              >
                {projectAgentText.release}
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </>
  );
}
