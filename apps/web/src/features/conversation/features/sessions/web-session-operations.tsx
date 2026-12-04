import { agentName } from "@agentkib/agent-identity";
import { useMemo } from "react";
import {
  readProjectAgentTeam,
  saveProjectAgentTeam,
  setProjectAgentTeamCover,
} from "@agentkib/web-client";
import type { NewTeamWorkerComposerProps, ProjectAgentPanelClient } from "@agentkib/session-ui";
import { SessionTools as SharedSessionTools, type SessionToolsProps } from "@agentkib/session-ui";
import { useSessionNavigate } from "../../web-session-navigation";
import { SessionOperations } from "@agentkib/session-ui";

import { NewSessionComposer } from "@/features/sessions/new-session/new-session-composer";
import { useSession } from "../../web-session-context";

export function WebSessionOperations({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (value: boolean) => void;
}) {
  const session = useSession();
  const navigate = useSessionNavigate();
  const client = useMemo<ProjectAgentPanelClient>(
    () => ({
      projectAgent: (id) => session.client.projectAgent(id),
      manageProjectAgent: (command) => session.client.manageProjectAgent(command),
      team: {
        read: readProjectAgentTeam.bind(undefined, session.client),
        save: saveProjectAgentTeam.bind(undefined, session.client),
        cover: setProjectAgentTeamCover.bind(undefined, session.client),
        candidates: (id, signal) => session.client.projectAgentAssignmentOptions(id, signal),
        assign: (input) => session.client.assignProjectAgentWorkers(input),
      },
    }),
    [session.client],
  );
  return (
    <SessionOperations
      open={open}
      onOpenChange={onOpenChange}
      session={session}
      projectAgentClient={client}
      agentName={agentName}
      renderNewTeamWorker={NewWebTeamWorker}
      onOpenProjectAgentSession={(sessionId) =>
        navigate({ to: "/sessions/$sessionId", params: { sessionId } })
      }
      ExecutionControls={SessionTools}
    />
  );
}

function NewWebTeamWorker({
  target,
  draftStore,
  model,
  effort,
  onCreated,
}: NewTeamWorkerComposerProps) {
  return (
    <NewSessionComposer
      initial={target}
      draftStore={draftStore}
      initialModel={{ ...target, model, effort }}
      onCreated={onCreated}
      autoFocus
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
