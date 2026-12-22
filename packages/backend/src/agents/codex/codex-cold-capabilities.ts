import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { managedSessionHasUnknownCommands } from "../../managed-ledger";
import type { BackendStore } from "../../store";
import { pathIdentity } from "../../paths";
import { managedRecordInWorkspace, type ManagedRecord } from "./managed-records";
import { ownerWaitBindingReason, type CodexOwnerWait } from "./owner-wait";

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

type QueueHost = { dataDir: string; store: BackendStore };

type QueueConnection = {
  session: { connected: boolean };
  retiring?: boolean;
  retirementFailed?: boolean;
};

const codexQueueBindingReasons = new Set<string>([
  "session-workspace-mismatch",
  REMOTE_ERROR_CODES.codexHomeChanged,
  REMOTE_ERROR_CODES.codexHomeUnavailable,
  REMOTE_ERROR_CODES.codexSessionDirectoryMissing,
  REMOTE_ERROR_CODES.codexSessionDirectoryNotDirectory,
  REMOTE_ERROR_CODES.codexSessionDirectoryUnsafe,
  REMOTE_ERROR_CODES.codexSessionDirectoryUnverified,
  "codex-session-directory-unavailable",
  REMOTE_ERROR_CODES.codexContextOutsideWorkspace,
]);

export function codexQueueDeliveryReason(
  host: QueueHost,
  source: ManagedRecord,
  checkedDirectory: (record: ManagedRecord) => string,
  observed: QueueConnection | undefined,
  current: QueueConnection | undefined,
): string | undefined {
  // Check the current binding after the asynchronous capability probes.
  const latest = managedRecordInWorkspace(host.dataDir, host.store, source.id);
  if (
    !latest ||
    !source.native_id ||
    latest.native_id !== source.native_id ||
    latest.workspace_id !== source.workspace_id
  )
    return "session-unavailable";
  if (latest.archived) return "session-archived";
  try {
    const cwd = checkedDirectory(latest);
    if (
      pathIdentity(latest.workspace) !== pathIdentity(source.workspace) ||
      ((latest.home !== source.home || latest.cwd !== source.cwd) &&
        pathIdentity(cwd) !== pathIdentity(checkedDirectory(source)))
    )
      return "session-unavailable";
  } catch (error) {
    // The directory check can also fail in the filesystem. Do not publish an OS error or path.
    if (error instanceof Error && codexQueueBindingReasons.has(error.message)) return error.message;
    return REMOTE_ERROR_CODES.sessionUnavailable;
  }
  if (current?.retiring)
    return current.retirementFailed
      ? REMOTE_ERROR_CODES.controlOutcomeUnconfirmed
      : REMOTE_ERROR_CODES.sessionRetiring;
  const superseded = observed && (observed !== current || !observed.session.connected);
  if ((latest.released || superseded) && managedSessionHasUnknownCommands(host.dataDir, source.id))
    return REMOTE_ERROR_CODES.controlOutcomeUnconfirmed;
  if (latest.released) return REMOTE_ERROR_CODES.sessionReleased;
  if (superseded) return REMOTE_ERROR_CODES.sessionUnavailable;
}

export function verifiedPersonalCodexWait(
  host: QueueHost,
  source: ManagedRecord,
  waiting: ReturnType<CodexOwnerWait["read"]>,
  persisted: boolean,
  assertHome: (record: ManagedRecord) => string,
): ReturnType<CodexOwnerWait["read"]> {
  if (!waiting || waiting.worker) return;
  const latest = managedRecordInWorkspace(host.dataDir, host.store, source.id);
  if (
    (!latest && persisted) ||
    ownerWaitBindingReason(waiting, source, assertHome) ||
    (latest && ownerWaitBindingReason(waiting, latest, assertHome))
  )
    return;
  return waiting;
}

export function restrictCodexQueueFeatures(
  features: Record<string, unknown>,
  reason: string,
): void {
  for (const operation of Object.keys(features))
    if (operation.startsWith("queue-")) features[operation] = { available: false, reason };
}

const unavailableFollowerOperations = [
  "answer",
  "resume",
  "steer",
  "queue-list",
  "queue-add",
  "queue-update",
  "queue-delete",
  "queue-reorder",
  "queue-start",
  "archive",
  "unarchive",
  "goal-set",
  "goal-pause",
  "goal-resume",
  "goal-clear",
  "worktree-create",
  "branch-switch",
  "terminals-clean",
  "compact",
];

export function followerUnavailableFeatures() {
  return unavailableFollowerOperations.map(
    (operation) =>
      [operation, { available: false, reason: "follower-operation-unverified" }] as const,
  );
}
