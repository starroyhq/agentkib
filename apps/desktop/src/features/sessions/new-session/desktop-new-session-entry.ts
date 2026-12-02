import {
  DEFAULT_NEW_SESSION_AGENT,
  newSessionAgentOf,
  NEW_SESSION_AGENTS,
} from "@agentkib/session-ui";
import { sessionCollection } from "@agentkib/runtime-protocol";
import { hasDesktopConversation } from "@/core/conversation-bridge";
import type { WorkspaceSummary } from "@/core/types";
import { useHomeInstallations } from "@/features/home/home-query";
import type { useSessionHub } from "../SessionHubContext";
import { useSessionViewStore } from "../session-view-store";

type Hub = ReturnType<typeof useSessionHub>;

export function isNewSessionWorkspace(workspace: WorkspaceSummary) {
  return !workspace.remote && !sessionCollection(workspace.id);
}

export function useDesktopNewSessionEntry(hub: Hub) {
  const desktop = hasDesktopConversation();
  const checkInstallations = desktop && hub.localEnabled && hub.enabled;
  const installations = useHomeInstallations(checkInstallations);
  const notInstalled = new Set(
    installations.data?.filter(({ installed }) => !installed).map(({ agent }) => agent),
  );
  const state =
    !hub.runtimeReady || hub.workspacesLoading
      ? "loading"
      : !hub.enabled
        ? "index-disabled"
        : !hub.localEnabled
          ? "remote-only"
          : hub.workspacesError && !hub.workspaces.some(isNewSessionWorkspace)
            ? "workspaces-unavailable"
            : !desktop || NEW_SESSION_AGENTS.every((agent) => notInstalled.has(agent))
              ? "no-agent"
              : checkInstallations && installations.isLoading
                ? "loading"
                : "ready";
  return { state, notInstalled };
}

export function startDesktopNewSession({ selected, select }: Pick<Hub, "selected" | "select">) {
  if (selected) {
    useSessionViewStore.getState().setCreatingConversation(true, {
      workspaceId: selected.workspace_id,
      agent: selected.agent,
      ...(selected.remote && { remote: true }),
    });
    select();
  }
  useSessionViewStore.setState(({ newSessionFocus }) => ({ newSessionFocus: newSessionFocus + 1 }));
}

export function availableNewSessionAgent(
  candidates: readonly unknown[],
  notInstalled?: ReadonlySet<string>,
) {
  return candidates.map(newSessionAgentOf).find((agent) => agent && !notInstalled?.has(agent));
}

export function defaultDesktopNewSessionAgent(
  candidates: readonly unknown[],
  notInstalled?: ReadonlySet<string>,
) {
  return (
    availableNewSessionAgent(
      [...candidates, DEFAULT_NEW_SESSION_AGENT, ...NEW_SESSION_AGENTS],
      notInstalled,
    ) ??
    candidates.map(newSessionAgentOf).find(Boolean) ??
    DEFAULT_NEW_SESSION_AGENT
  );
}

export function initialDesktopNewSessionTarget({
  from,
  filter,
  workspaces,
  notInstalled,
}: {
  from: ReturnType<typeof useSessionViewStore.getState>["creatingFrom"];
  filter: Pick<ReturnType<typeof useSessionViewStore.getState>, "host" | "agent">;
  workspaces: WorkspaceSummary[];
  notInstalled: ReadonlySet<string>;
}) {
  if (from?.remote) return {};
  const workspaceId = workspaces.some(({ id }) => id === from?.workspaceId)
    ? from?.workspaceId
    : undefined;
  const localFilter = filter.host === "all" || filter.host === "local";
  const candidates = localFilter ? [filter.agent, from?.agent] : [];
  const agent = availableNewSessionAgent(candidates, notInstalled);
  return { ...(workspaceId ? { workspaceId } : {}), ...(agent ? { agent } : {}) };
}
