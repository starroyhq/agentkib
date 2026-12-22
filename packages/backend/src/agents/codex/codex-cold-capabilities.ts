import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { managedSessionHasUnknownCommands } from "../../managed-ledger";
import type { BackendStore } from "../../store";
import { managedRecordInWorkspace, type ManagedRecord } from "./managed-records";

const coldOperations = [
  "send",
  "stop",
  "approve",
  "answer",
  "resume",
  "steer",
  "queue-list",
  "queue-add",
  "queue-update",
  "queue-delete",
  "queue-reorder",
  "queue-start",
  "rename",
  "archive",
  "unarchive",
  "fork",
  "settings",
  "settings-state",
  "goal",
  "goal-set",
  "goal-pause",
  "goal-resume",
  "goal-clear",
  "usage-limit-cancel",
  "usage-limit-continue",
  "resources",
  "attachments",
  "worktree-create",
  "branch-switch",
  "usage",
  "terminals-clean",
];

type Features = Record<string, { available: boolean; reason?: string }>;

export function coldCodexFeatures(reason: string): Features {
  return Object.fromEntries(
    coldOperations.map((operation) => [operation, { available: false, reason }]),
  );
}

export function projectReleasedCodexQueue(
  host: { dataDir: string; store: BackendStore },
  source: ManagedRecord,
  features: Features,
): void {
  if (features["queue-list"]?.available !== false || !source.native_id) return;
  // Capability reads can await probes. Check the stored binding again before reporting release.
  const current = managedRecordInWorkspace(host.dataDir, host.store, source.id);
  if (
    current?.released &&
    !current.archived &&
    current.native_id === source.native_id &&
    current.workspace_id === source.workspace_id &&
    current.workspace === source.workspace &&
    current.home === source.home &&
    current.cwd === source.cwd &&
    !managedSessionHasUnknownCommands(host.dataDir, source.id)
  )
    features["queue-list"] = { available: false, reason: REMOTE_ERROR_CODES.sessionReleased };
}
