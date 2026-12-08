import {
  resolveSessionProvider,
  SessionTools as SharedSessionTools,
  SessionOperations,
  type SessionToolsProps,
} from "@agentkib/session-ui";
import { useOptionalAppNavigationContext } from "@/features/app/AppNavigationContext";
import { useSessionViewStore } from "../../../session-view-store";
import type { HostSessionProjectAgent } from "../../../worker-drawer-dnd";
import { useSession } from "../../desktop-session-context";
import type { SessionController } from "../../desktop-session-controller";
import { useSessionNavigate } from "../../desktop-session-navigation";
import { desktopProjectAgentClient } from "./project-agent-adapter";

function readRowProjectAgentLead(row: unknown): boolean | undefined {
  if (!row || typeof row !== "object" || !("projectAgent" in row)) return undefined;
  const projectAgent = (row as { projectAgent?: { lead?: boolean } }).projectAgent;
  if (!projectAgent || typeof projectAgent !== "object") return undefined;
  return projectAgent.lead === true;
}

function isWorkerDrawerVisibleForSession({
  selected,
  current,
  capabilities,
  activeSessionProjectAgent,
  workerDrawerAvailability,
}: {
  selected: string | undefined;
  current: SessionController["current"];
  capabilities: SessionController["capabilities"];
  activeSessionProjectAgent: HostSessionProjectAgent | undefined;
  workerDrawerAvailability: { sessionId: string; visible: boolean } | undefined;
}): boolean {
  if (!selected) return false;
  if (workerDrawerAvailability?.sessionId === selected) {
    return workerDrawerAvailability.visible;
  }
  const row = current?.id === selected ? current : undefined;
  const rowLead = readRowProjectAgentLead(row);
  if (rowLead !== undefined) return rowLead;
  if (capabilities?.sessionId === selected && capabilities.provider?.projectAgent !== undefined) {
    return capabilities.provider.projectAgent.lead === true;
  }
  if (
    activeSessionProjectAgent?.sessionId === selected &&
    activeSessionProjectAgent.lead !== undefined
  ) {
    return activeSessionProjectAgent.lead === true;
  }
  return resolveSessionProvider(row, capabilities)?.projectAgent?.lead === true;
}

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
  const workerDrawerAvailability = useSessionViewStore((state) => state.workerDrawerAvailability);
  const activeSessionProjectAgent = useSessionViewStore((state) => state.activeSessionProjectAgent);
  const drawerVisible = isWorkerDrawerVisibleForSession({
    selected: session.selected,
    current: session.current,
    capabilities: session.capabilities,
    activeSessionProjectAgent,
    workerDrawerAvailability,
  });
  return (
    <SessionOperations
      open={open}
      onOpenChange={onOpenChange}
      session={session}
      projectAgentClient={desktopProjectAgentClient}
      compactDrawerMode={drawerVisible}
      onOpenWorkerDrawer={
        drawerVisible
          ? () => {
              onOpenChange(false);
              useSessionViewStore.getState().openWorkerDrawer({ focus: true });
            }
          : undefined
      }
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
