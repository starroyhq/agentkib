import { z } from "zod";
import { RUNTIME_METHODS } from "@agentkib/runtime-protocol";
import {
  BACKEND_PREFILL_EXPLICIT_WORKSPACES,
  BACKEND_REMOVE_SIDEBAR_WORKSPACE,
  BACKEND_SIDEBAR_WORKSPACES,
  BACKEND_SUGGESTED_WORKSPACES,
} from "../migration";
import { nativeContext } from "../native-context";
import { invalidParams, objectParams, parameters, stringField } from "../rpc";
import type { BackendStore } from "../store";
import {
  refreshReceipt,
  type DiscoveryPlan,
  type DiscoverySnapshot,
  type InspectedWorkspace,
  type NativeContext,
} from "../workspaces";
import { workspaceRelations } from "./explicit-workspace-relations";

export const explicitWorkspaceRuntimeMethods = new Set<string>([
  BACKEND_PREFILL_EXPLICIT_WORKSPACES,
  BACKEND_REMOVE_SIDEBAR_WORKSPACE,
  BACKEND_SIDEBAR_WORKSPACES,
  BACKEND_SUGGESTED_WORKSPACES,
  RUNTIME_METHODS.refreshDiscovery,
]);

export function explicitWorkspaceRuntimeRequest(
  method: string,
  input: Record<string, unknown>,
  store: BackendStore,
  dataDir: string,
  environment: NodeJS.ProcessEnv,
  changed: () => void,
) {
  switch (method) {
    case BACKEND_PREFILL_EXPLICIT_WORKSPACES: {
      const { authorizedWorkspaceIds } = parameters(
        z.object({ authorizedWorkspaceIds: z.array(z.string().min(1)).max(20_000) }).strict(),
        input,
      );
      if (store.workspaces.explicitCatalog()) return { completed: true };
      const { pinned, todoIds, unresolved } = workspaceRelations(dataDir, store);
      if (unresolved) throw new Error("Cannot confirm the active workspace bindings");
      const context = nativeContext(environment);
      const mode =
        store.workspaceIds().length || store.workspaces.discoveryReport() ? "upgrade" : "fresh";
      const completed = store.workspaces.prefillExplicitCatalog({
        mode,
        now: new Date(),
        authorizedWorkspaceIds,
        restrictedWorkspaceIds: authorizedWorkspaceIds,
        todoWorkspaceIds: todoIds,
        activeWorkspaceIds: [...pinned.values()],
        nonWorkspacePaths: [
          ...context.agent_homes,
          context.agentkib_home,
          context.user_home,
        ].filter((entry): entry is string => typeof entry === "string"),
      });
      if (completed) changed();
      return { completed };
    }
    case BACKEND_SIDEBAR_WORKSPACES: {
      const visible = store.workspaces.catalogWorkspaceIds();
      const { pinned, unresolved } = workspaceRelations(dataDir, store);
      const removable = unresolved
        ? new Set<string>()
        : store.workspaces.removableSidebarWorkspaces(new Set(pinned.values()));
      return {
        workspaces: (store.listWorkspaces() as Record<string, unknown>[])
          .filter(({ id }) => typeof id === "string" && visible.has(id))
          .map((row) => ({ ...row, removeAvailable: removable.has(String(row.id)) })),
      };
    }
    case BACKEND_REMOVE_SIDEBAR_WORKSPACE: {
      const { id } = parameters(z.object({ id: z.string().min(1) }).strict(), input);
      store.workspaces.removeFromSidebar(id, () => {
        const { pinned, unresolved } = workspaceRelations(dataDir, store);
        return !unresolved && ![...pinned.values()].includes(id);
      });
      changed();
      return null;
    }
    case BACKEND_SUGGESTED_WORKSPACES:
      return store.workspaces.suggestedWorkspaces(
        objectParams(input.snapshot) as unknown as DiscoverySnapshot,
        objectParams(input.context) as unknown as NativeContext,
      );
    case RUNTIME_METHODS.refreshDiscovery: {
      const plan = objectParams(input._plan) as unknown as DiscoveryPlan;
      const snapshot = objectParams(input._snapshot) as unknown as DiscoverySnapshot;
      if (!Array.isArray(input._inspections)) invalidParams("Missing workspace inspections");
      const queued = stringField(input, "_queuedAt");
      const started = stringField(input, "_startedAt");
      store.workspaces.syncDiscovery(
        plan,
        snapshot,
        input._inspections as InspectedWorkspace[],
        started,
      );
      changed();
      return refreshReceipt(queued, started);
    }
  }
}
