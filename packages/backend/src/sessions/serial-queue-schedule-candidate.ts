import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ClaudeHostState, ClaudeHostWork } from "../agents/claude/claude-host-state";
import type { SerialQueueScope } from "./serial-queue-requests";
import { structuredQueueOptions } from "./serial-queue-provider-state";
import { serialQueueItemAccess } from "./validate/serial-queue";

export type QueueWriteCheck = (database?: DatabaseSync) => void;

export type QueueWritePreparation = () => Promise<QueueWriteCheck | undefined>;

function rejectQueueWrite(error: unknown): QueueWriteCheck {
  return () => {
    throw error;
  };
}

// Capture synchronously. Defer failures to a new write so committed receipts can be replayed.
export function queueWriteOnCommit(capture: () => QueueWritePreparation | undefined) {
  try {
    const prepare = capture();
    return prepare && (async () => prepare().catch(rejectQueueWrite));
  } catch (error) {
    return async () => rejectQueueWrite(error);
  }
}

export function projectSerialScheduleCandidate(
  scope: SerialQueueScope,
  live: Record<string, unknown>,
  state: ClaudeHostState | null,
  available: ClaudeHostWork | null,
  bootId: string,
  codex: boolean,
  pending: boolean,
) {
  return {
    sessionId: scope.sessionId,
    agent: scope.agent,
    workspaceId: scope.workspaceId,
    runtimeBootId: scope.runtimeBootId ?? bootId,
    revision: live.revision,
    paused: state?.paused ?? false,
    pending,
    next: available
      ? {
          itemId: available.id,
          requestId: available.requestId,
          originRequestId: available.originRequestId,
          ...(structuredQueueOptions[scope.agent] && {
            retryVersion: createHash("sha256")
              .update(JSON.stringify(available.input))
              .digest("hex"),
          }),
          deviceId: available.deviceId,
          originDeviceId: available.originDeviceId,
          editedByDeviceId: available.editedByDeviceId,
          kind: "queue" as const,
          requiresAttachments: serialQueueItemAccess(
            available,
            codex || !!structuredQueueOptions[scope.agent],
            codex,
          ).hasAttachments,
        }
      : null,
  };
}
