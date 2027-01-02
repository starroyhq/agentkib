import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ClaudeHostState, ClaudeHostWork } from "../agents/claude/claude-host-state";
import type { SerialQueueScope } from "./serial-queue-requests";
import { structuredQueueOptions } from "./serial-queue-provider-state";
import { serialQueueItemAccess } from "./validate/serial-queue";

export type QueueWriteCheck = (database?: DatabaseSync) => void;

// A replay can return its committed receipt even when a new write would be refused.
export function queueWriteOnCommit(evidence: Promise<QueueWriteCheck | undefined>) {
  return evidence.catch((error: unknown) => () => {
    throw error;
  });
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
