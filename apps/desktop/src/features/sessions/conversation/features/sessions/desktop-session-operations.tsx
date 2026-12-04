import {
  SessionTools as SharedSessionTools,
  SessionOperations,
  type SessionToolsProps,
  type NewTeamWorkerComposerProps,
} from "@agentkib/session-ui";
import { agentName } from "@agentkib/agent-identity";
import { useOptionalAppNavigationContext } from "@/features/app/AppNavigationContext";
import { useSession } from "../../desktop-session-context";
import { useSessionNavigate } from "../../desktop-session-navigation";
import { NewSessionComposer } from "../../../new-session/NewSessionComposer";
import { desktopProjectAgentClient } from "./project-agent-adapter";

export function DesktopSessionOperations({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (value: boolean) => void;
}) {
  const session = useSession();
  const navigate = useSessionNavigate();
  const appNav = useOptionalAppNavigationContext();
  return (
    <SessionOperations
      open={open}
      onOpenChange={onOpenChange}
      session={session}
      projectAgentClient={desktopProjectAgentClient}
      agentName={agentName}
      renderNewTeamWorker={NewDesktopTeamWorker}
      onOpenProjectAgentSession={(sessionId) =>
        navigate({ to: "/sessions/$sessionId", params: { sessionId } })
      }
      ExecutionControls={SessionTools}
      onOpenIntegrations={
        appNav
          ? () => {
              onOpenChange(false);
              appNav.app.openSettings("integrations");
            }
          : undefined
      }
      onOpenWorkspaces={
        appNav
          ? () => {
              onOpenChange(false);
              appNav.app.navigateGlobal("workspaces");
            }
          : undefined
      }
    />
  );
}

function NewDesktopTeamWorker({
  target,
  draftStore,
  model,
  effort,
  onCreated,
}: NewTeamWorkerComposerProps) {
  const { workspaces } = useSession();
  const appNav = useOptionalAppNavigationContext();
  return (
    <NewSessionComposer
      initial={target}
      draftStore={draftStore}
      initialModel={{ ...target, model, effort }}
      onCreated={onCreated}
      workspaces={(workspaces ?? []).filter(({ id }) => id === target.workspaceId)}
      onOpenSettings={() => appNav?.app.openSettings("integrations")}
    />
  );
}

export function SessionTools(props: SessionToolsProps) {
  const session = useSession();
  const navigate = useSessionNavigate();
  return (
    <SharedSessionTools
      {...props}
      session={session}
      onNavigate={(sessionId) => {
        void (sessionId
          ? navigate({ to: "/sessions/$sessionId", params: { sessionId } })
          : navigate({ to: "/sessions" }));
      }}
    />
  );
}
