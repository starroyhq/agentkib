import type {
  ConversationSessionSummary,
  ConversationWorkspaceSummary,
  WebClient,
} from "@agentkib/web-client";
import {
  useEffect,
  useState,
  type ComponentProps,
  type ComponentType,
  type ReactNode,
} from "react";
import {
  connectionManagementUnavailableReason,
  sessionConnectionPanels,
  type SessionTerminalPanelProps,
} from "../../agents/session-connection-panels";
import type { catalogCopy } from "../../catalog-copy";
import { SessionDetailOperations } from "../../session-detail-operations";
import { useSessionPlatform } from "../../session-platform";
import { resolveSessionProvider, sessionProviderControlsDisabled } from "../../session-provider";
import { SessionInfoGroup } from "../catalog/session-details-dialog";
import { ProjectAgentPanel, type ProjectAgentPanelClient } from "./project-agent-panel";
import {
  SessionReceiptRecovery,
  type SessionReceiptRecoveryProps,
} from "./session-receipt-recovery";
import { useSessionPanels } from "./session-panels";
import { webLayoutCopy } from "./web-layout-copy";

export function SessionOperations({
  open,
  onOpenChange,
  session,
  projectAgentClient,
  compactDrawerMode = false,
  onOpenWorkerDrawer,
  onOpenProjectAgentSession,
  ExecutionControls,
  onOpenIntegrations,
  onOpenWorkspaces,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  session: SessionReceiptRecoveryProps["session"] &
    SessionTerminalPanelProps["session"] &
    Pick<ComponentProps<typeof ProjectAgentPanel>, "choose" | "formatCatalogTime"> & {
      t: ComponentProps<typeof SessionDetailOperations>["labels"] &
        Readonly<
          Partial<
            Record<"agent" | "workspaceId" | "sessionId" | "status" | "unknown" | "scope", string>
          >
        >;
      c?: (typeof catalogCopy)[keyof typeof catalogCopy];
      embedded?: boolean;
      current?: ConversationSessionSummary;
      currentWorkspace?: ConversationWorkspaceSummary;
      workspaces?: readonly ConversationWorkspaceSummary[];
      sessions?: readonly ConversationSessionSummary[];
      sourceTitle?: (id: string) => string | undefined;
      liveText?: string;
      client?: Pick<WebClient, "claudeResumeCommand" | "managedAction" | "receipt" | "request">;
      setModal: ComponentProps<typeof SessionDetailOperations>["onShowModal"];
    };
  projectAgentClient: ProjectAgentPanelClient;
  compactDrawerMode?: boolean;
  onOpenWorkerDrawer?: () => void;
  onOpenProjectAgentSession?: (sessionId: string) => Promise<void> | void;
  ExecutionControls: ComponentType<{
    open: boolean;
    onOpenChange: (open: boolean) => void;
    showTrigger: boolean;
    shortcuts: ReactNode;
    ownership: ReactNode;
    sessionInfo?: ReactNode;
  }>;
  onOpenIntegrations?: () => void;
  onOpenWorkspaces?: () => void;
}) {
  const platform = useSessionPlatform();
  const { kind, components } = platform;
  const { t, locale, current, selected, access, capabilities, live, setModal, embedded } = session;
  const provider = resolveSessionProvider(
    current?.id === selected ? current : undefined,
    capabilities,
  );
  const existingLead = current?.id === selected && current.orchestration?.role === "lead";
  // Desktop exposes the single release-only entry in the sidebar row menu; paired Web keeps it here.
  const releaseOnlyLead = kind === "web" && existingLead && provider?.projectAgent?.lead !== true;
  const hasExecutionControls = provider?.operations.execution === true;
  const providerDisabled = sessionProviderControlsDisabled(
    access,
    current?.id === selected ? current.agent : undefined,
    capabilities?.sessionId === selected ? capabilities.reason : undefined,
  );
  const connection = sessionConnectionPanels(provider?.connection?.kind, platform);
  const Settings = connection?.Settings;
  const Terminal = connection?.terminal?.Panel;
  const managementUnavailable = connectionManagementUnavailableReason(access, locale);
  const currentLive = live?.sessionId === selected ? live : undefined;
  const panels = useSessionPanels();
  const [localTerminalOpen, setLocalTerminalOpen] = useState(false);
  const terminalOpen = panels?.terminalOpen ?? localTerminalOpen;
  const setTerminalOpen = panels?.setTerminalOpen ?? setLocalTerminalOpen;
  const canOpenTerminal = !!Terminal && !managementUnavailable;
  useEffect(() => {
    setTerminalOpen(false);
  }, [selected, canOpenTerminal, setTerminalOpen]);

  const sessionInfo = (
    <SessionInfoGroup
      active={open}
      session={{
        locale,
        t,
        c: session.c,
        current: current?.id === selected ? current : undefined,
        currentWorkspace: session.currentWorkspace,
        formatCatalogTime: (value) => (value ? session.formatCatalogTime(value) : ""),
        sourceTitle: session.sourceTitle,
        online: session.online,
        liveText: session.liveText,
        live,
        client: session.client,
        access,
      }}
    />
  );

  return (
    <>
      <SessionDetailOperations
        open={open}
        title={webLayoutCopy[locale].actions}
        labels={t}
        embedded={embedded}
        onOpenChange={onOpenChange}
        onShowModal={setModal}
        sessionInfo={sessionInfo}
        extra={
          <>
            {Settings && (
              <Settings
                key={`${managementUnavailable ? "read-only" : "owner"}:${open ? "open" : "closed"}`}
                locale={locale}
                unavailableReason={managementUnavailable}
                live={currentLive}
              />
            )}
            {(provider?.projectAgent?.lead || releaseOnlyLead) &&
              (kind === "web" || access?.device?.manage) && (
                <ProjectAgentPanel
                  key={selected}
                  locale={locale}
                  selected={selected}
                  choose={(sessionId) => {
                    onOpenChange(false);
                    return (onOpenProjectAgentSession ?? session.choose)(sessionId);
                  }}
                  formatCatalogTime={session.formatCatalogTime}
                  client={projectAgentClient}
                  allowWorkerRecheck={
                    kind === "desktop" &&
                    access?.status === "approved" &&
                    !!current &&
                    current.id === selected &&
                    !("remote" in current && current.remote)
                  }
                  workerRecheckAccess={access ?? undefined}
                  device={access?.device}
                  resumeGuardVersion={access?.projectAgentResumeGuardVersion}
                  providerDisabled={providerDisabled}
                  releaseOnly={releaseOnlyLead}
                  sessions={session.sessions}
                  workspaces={session.workspaces}
                  compactDrawerMode={compactDrawerMode && provider?.projectAgent?.lead === true}
                  onOpenWorkerDrawer={
                    compactDrawerMode && provider?.projectAgent?.lead === true
                      ? onOpenWorkerDrawer
                      : undefined
                  }
                  onBeforeOpenTodos={() => onOpenChange(false)}
                  todoSource={
                    current?.id === selected &&
                    !(kind === "desktop" && "remote" in current && current.remote)
                      ? current
                      : undefined
                  }
                  onConnectTerminal={canOpenTerminal ? () => setTerminalOpen(true) : undefined}
                  onOpenIntegrations={onOpenIntegrations}
                  onOpenWorkspaces={onOpenWorkspaces}
                />
              )}
          </>
        }
        controls={
          hasExecutionControls
            ? (shortcuts, info) => (
                <SessionReceiptRecovery
                  session={session}
                  renderContent={(ownership) => (
                    <ExecutionControls
                      open={open}
                      onOpenChange={onOpenChange}
                      showTrigger={false}
                      shortcuts={shortcuts}
                      ownership={ownership}
                      sessionInfo={info}
                    />
                  )}
                />
              )
            : undefined
        }
        buttonClassName={components.touchTargetClassName}
        Button={components.Button}
        Dialog={components.SessionDialog}
      />
      {Terminal && canOpenTerminal && terminalOpen && (
        <Terminal session={session} active onClose={() => setTerminalOpen(false)} />
      )}
    </>
  );
}
