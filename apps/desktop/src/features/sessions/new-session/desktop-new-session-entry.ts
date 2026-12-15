import {
  DEFAULT_NEW_SESSION_AGENT,
  isAntigravityDegradationAgent,
  newSessionAgentOf,
  NEW_SESSION_AGENTS,
} from "@agentkib/session-ui";
import { sessionCollection } from "@agentkib/runtime-protocol";
import type { Access } from "@agentkib/web-client";
import { hasDesktopConversation } from "@/core/conversation-bridge";
import type { WorkspaceSummary } from "@/core/types";
import { useHomeInstallations } from "@/features/home/home-query";
import type { useSessionHub } from "../SessionHubContext";
import { useSessionViewStore } from "../session-view-store";
import { useDesktopNewSessionAccess } from "./desktop-new-session-access";

type Hub = ReturnType<typeof useSessionHub>;

export function isNewSessionWorkspace(workspace: WorkspaceSummary) {
  return !workspace.remote && !sessionCollection(workspace.id);
}

export function useDesktopNewSessionEntry(hub: Hub) {
  const desktop = hasDesktopConversation();
  const checkInstallations = desktop && hub.localEnabled && hub.enabled;
  const installations = useHomeInstallations(checkInstallations);
  const { access, client } = useDesktopNewSessionAccess(checkInstallations);
  const disabled = access?.disabledSessionProviders;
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
            : !desktop ||
                NEW_SESSION_AGENTS.every((agent) => notInstalled.has(agent) || disabled?.[agent])
              ? "no-agent"
              : checkInstallations && installations.isLoading
                ? "loading"
                : "ready";
  const antigravityInstalled = installations.data?.some(
    ({ agent, installed }) => isAntigravityDegradationAgent(agent) && installed,
  );
  return { state, notInstalled, disabled, access, client, antigravityInstalled };
}

export function startDesktopNewSession({
  selected,
  select,
  workspaceId,
  guard,
}: Pick<Hub, "selected" | "select"> & {
  workspaceId?: string;
  guard?: (next: () => void) => unknown;
}) {
  const commit = () => {
    const store = useSessionViewStore.getState();
    const alreadyCreating = store.creatingConversation && !selected && !workspaceId;
    if (!alreadyCreating) {
      const from = workspaceId
        ? { workspaceId }
        : selected
          ? {
              workspaceId: selected.workspace_id,
              agent: selected.agent,
              ...(selected.remote && { remote: true as const }),
            }
          : undefined;
      store.setCreatingConversation(true, from);
      select();
    }
    useSessionViewStore.setState(({ newSessionFocus }) => ({
      newSessionFocus: newSessionFocus + 1,
    }));
  };
  if (guard) {
    void guard(commit);
    return;
  }
  commit();
}

export function availableNewSessionAgent(
  candidates: readonly unknown[],
  notInstalled?: ReadonlySet<string>,
  disabled?: Access["disabledSessionProviders"],
) {
  return candidates
    .map(newSessionAgentOf)
    .find((agent) => agent && !notInstalled?.has(agent) && !disabled?.[agent]);
}

export function defaultDesktopNewSessionAgent(
  candidates: readonly unknown[],
  notInstalled?: ReadonlySet<string>,
  disabled?: Access["disabledSessionProviders"],
) {
  return (
    availableNewSessionAgent(
      [...candidates, DEFAULT_NEW_SESSION_AGENT, ...NEW_SESSION_AGENTS],
      notInstalled,
      disabled,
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
  disabled,
}: {
  from: ReturnType<typeof useSessionViewStore.getState>["creatingFrom"];
  filter: Pick<ReturnType<typeof useSessionViewStore.getState>, "host" | "agent">;
  workspaces: WorkspaceSummary[];
  notInstalled: ReadonlySet<string>;
  disabled?: Access["disabledSessionProviders"];
}) {
  if (from?.remote) return {};
  const workspaceId = workspaces.some(({ id }) => id === from?.workspaceId)
    ? from?.workspaceId
    : undefined;
  const localFilter = filter.host === "all" || filter.host === "local";
  const candidates = localFilter ? [filter.agent, from?.agent] : [];
  const agent = availableNewSessionAgent(candidates, notInstalled, disabled);
  return { ...(workspaceId ? { workspaceId } : {}), ...(agent ? { agent } : {}) };
}
