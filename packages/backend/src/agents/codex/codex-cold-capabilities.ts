import { REMOTE_CAPABILITIES, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { captureReadDeliverySource } from "../../sessions/read-delivery-observation";
import { managedSessionHasUnknownCommands } from "../../managed-ledger";
import type { BackendStore } from "../../store";
import {
  codexPhysicalHome,
  codexQueueHome,
  codexQueueLocation,
  indexedCodexQueueSource,
  type QueueDirectoryChecks,
} from "./codex-queue-read-binding";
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

function observeCodexQueueLocation(
  host: QueueHost,
  source: ManagedRecord,
  checks: QueueDirectoryChecks,
) {
  try {
    return { location: codexQueueLocation(host, source, checks) };
  } catch (error) {
    const reason =
      error instanceof Error && codexQueueBindingReasons.has(error.message)
        ? error.message
        : REMOTE_ERROR_CODES.sessionUnavailable;
    return { reason };
  }
}

type CodexQueueObservation = ReturnType<typeof observeCodexQueueLocation>;

function queueLocationChange(
  host: QueueHost,
  source: ManagedRecord,
  checks: QueueDirectoryChecks,
  before: CodexQueueObservation,
): string | undefined {
  if (!before.location) return before.reason;
  const after = observeCodexQueueLocation(host, source, checks);
  if (!after.location) return after.reason;
  try {
    if (
      before.location.homeIdentity !== after.location.homeIdentity ||
      codexPhysicalHome(before.location.homeEntry) !== before.location.homeIdentity
    )
      return REMOTE_ERROR_CODES.codexHomeChanged;
  } catch {
    return REMOTE_ERROR_CODES.codexHomeUnavailable;
  }
  if (before.location.key !== after.location.key) return REMOTE_ERROR_CODES.sessionUnavailable;
}

function codexQueueDeliveryReason(
  host: QueueHost,
  source: ManagedRecord,
  checks: QueueDirectoryChecks,
  before: CodexQueueObservation,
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
  const changed = queueLocationChange(host, latest, checks, before);
  if (changed) return changed;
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

export function captureIndexedCodexWait(
  waiting: ReturnType<CodexOwnerWait["read"]>,
  checks: QueueDirectoryChecks,
) {
  if (waiting && !waiting.worker) {
    try {
      const source = codexQueueHome(waiting, checks);
      captureReadDeliverySource(source);
      return { requestId: waiting.request.requestId, ...source };
    } catch {
      // Without the original HOME identity, the indexed wait cannot be advertised.
    }
  }
}

function verifiedPersonalCodexWait(
  host: QueueHost,
  source: ManagedRecord,
  waiting: ReturnType<CodexOwnerWait["read"]>,
  persisted: boolean,
  checks: QueueDirectoryChecks,
  before: CodexQueueObservation,
  indexedWait: ReturnType<typeof captureIndexedCodexWait>,
): ReturnType<CodexOwnerWait["read"]> {
  if (!waiting || waiting.worker) return;
  const latest = managedRecordInWorkspace(host.dataDir, host.store, source.id);
  if (
    (persisted
      ? !latest
      : latest !== null ||
        !indexedCodexQueueSource(host.store, source.id) ||
        !indexedWait ||
        indexedWait.requestId !== waiting.request.requestId ||
        indexedWait.homeIdentity !== before.location?.homeIdentity) ||
    ownerWaitBindingReason(waiting, source, checks.assertHome) ||
    (latest && ownerWaitBindingReason(waiting, latest, checks.assertHome)) ||
    queueLocationChange(host, latest ?? source, checks, before)
  )
    return;
  return waiting;
}

export function captureCodexQueueCapabilities(
  host: QueueHost,
  source: ManagedRecord,
  checks: QueueDirectoryChecks,
  indexedWait?: ReturnType<typeof captureIndexedCodexWait>,
) {
  const before = observeCodexQueueLocation(host, source, checks);
  if (before.location) captureReadDeliverySource(before.location);
  return {
    ownerWait: (waiting: ReturnType<CodexOwnerWait["read"]>, persisted: boolean) =>
      verifiedPersonalCodexWait(host, source, waiting, persisted, checks, before, indexedWait),
    deliveryReason: (current: QueueConnection | undefined, observed?: QueueConnection) =>
      codexQueueDeliveryReason(host, source, checks, before, observed, current),
  };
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

export function revokeCodexQueueCapabilities<T extends { features: Record<string, unknown> }>(
  result: T & { ownerWaitQueue?: boolean },
): T {
  const ownerWaitQueue = result.ownerWaitQueue;
  delete result.ownerWaitQueue;
  for (const [name, feature] of Object.entries(result.features))
    if (
      (name === "queue" ||
        name.startsWith("queue-") ||
        name === REMOTE_CAPABILITIES.session.stopPausesQueue) &&
      typeof feature === "object" &&
      feature !== null &&
      "available" in feature &&
      feature.available === true
    )
      result.features[name] = { available: false, reason: REMOTE_ERROR_CODES.sessionUnavailable };
  if (ownerWaitQueue)
    result.features.send = { available: false, reason: REMOTE_ERROR_CODES.sessionUnavailable };
  return result;
}
