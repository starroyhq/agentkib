import type { DshBridge } from "./dsh-bridge";
import type { SubagentCatalog } from "@agentkib/runtime-protocol";
import { activityEvidence, activityTitle } from "../../session-activity-evidence";
import { nextCatalogActivityVersion } from "../../session-catalog-stream";

export function dshActivityCatalog(
  sessionId: string,
  agents: SubagentCatalog["agents"],
  truncated: boolean,
): SubagentCatalog {
  const catalog: SubagentCatalog = { version: 1, sessionId, agents, truncated };
  // The plugin's createdAt also supplies updatedAt on its existing directory response.
  activityEvidence.set(catalog, {
    children: new Map(
      agents.map(({ id, name, updatedAt }) => [
        id,
        { title: activityTitle(name), startedAt: updatedAt },
      ]),
    ),
  });
  return catalog;
}

/** The older child reader expects the provider label when no native label is available. */
export function dshSubagentCatalog(catalog: SubagentCatalog): SubagentCatalog {
  return {
    ...catalog,
    agents: catalog.agents.map((child) =>
      child.name ? child : { ...child, name: "DeepSeek Harness" },
    ),
  };
}

export function projectDshCatalogRow(
  bridge: DshBridge | undefined,
  id: string,
  row: Record<string, unknown>,
) {
  if (bridge?.handles(id)) {
    try {
      const { status, executionLocation, ownershipReason, reason } = bridge.live(id, false);
      return {
        ...row,
        continuation: { status, executionLocation, ownershipReason, reason },
        activityVersion: nextCatalogActivityVersion(),
      };
    } catch {
      // Keep the indexed row readable while the bridge is unavailable.
    }
  }
  return row;
}
