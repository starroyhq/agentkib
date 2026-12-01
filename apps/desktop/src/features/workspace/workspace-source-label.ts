import { AGENT_LABELS as agentLabels } from "@/core/agents";
import type { WorkspaceSummary } from "@/core/types";

type Translate = (key: string) => string;

/** Where a workspace came from: its agents, else a scanned folder, else added by hand. */
export function workspaceSourceLabel(workspace: WorkspaceSummary, tr: Translate) {
  const agents = workspace.sources
    .flatMap((source) => (source.agent ? [agentLabels[source.agent]] : []))
    .filter((value, index, values) => values.indexOf(value) === index);
  if (agents.length) return agents.join(" · ");
  return tr(
    workspace.sources.some((source) => source.evidence === "scan-marker")
      ? "workspace.source.scan"
      : "workspace.source.manual",
  );
}
