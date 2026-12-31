import { LeadCallerAbandonedError } from "../orchestration/lead-caller-abandoned";
import { createHash } from "node:crypto";
import { z } from "zod";
import { REMOTE_CONTROL_OUTCOMES, type RemoteErrorCode } from "@agentkib/runtime-protocol";
import { validClaudeDeviceId } from "./managed-control-device";

export const serialQueuePrefix = "serial-session-queue:";

export const serialQueueExecutionModes = {
  codex: "codex-managed",
  devin: "devin-print",
  antigravity: "antigravity-acp-managed",
  "deepseek-harness": "dsh-follower",
} as const;

export type SerialQueueTarget = {
  agent: keyof typeof serialQueueExecutionModes;
  workspaceId: string;
  nativeId: string;
  runtimeBootId?: string;
};

export type SerialQueueScope = SerialQueueTarget & { sessionId: string; key: string };

/** Apply the requested host suffix to movable positions, keeping all other positions fixed. */
export function serialQueueReorder<T extends { id: string; status: string }>(
  work: readonly T[],
  requested: readonly string[],
  nativePrefix: readonly string[] | null | undefined,
  held: (item: T) => boolean,
) {
  if (
    nativePrefix === null ||
    nativePrefix?.some((id, index) => requested[index] !== id) ||
    new Set(requested).size !== requested.length
  )
    return;
  const order = requested.slice(nativePrefix?.length ?? 0);
  const pending = work.filter((item) => item.status === "pending" && !held(item));
  const byId = new Map(pending.map((item) => [item.id, item]));
  if (order.length !== pending.length || !order.every((id) => byId.has(id))) return;
  let index = 0;
  return {
    order,
    pending,
    work: work.map((item) => (byId.has(item.id) ? byId.get(order[index++]!)! : item)),
  };
}

const operations = [
  "queue-add",
  "queue-update",
  "queue-delete",
  "queue-reorder",
  "queue-pause",
  "queue-resume",
] as const;

export function isSerialQueueControl(operation: unknown): boolean {
  return operations.some((candidate) => candidate === operation);
}

export function serialQueueCallerRefusal(assertEnqueue?: () => void) {
  try {
    assertEnqueue?.();
  } catch (error) {
    if (!(error instanceof LeadCallerAbandonedError)) throw error;
    return refusal(error.reason);
  }
}

export function refusal(reason: RemoteErrorCode | "schedule-permit-unavailable") {
  return {
    accepted: false,
    completed: false,
    controlOutcome: REMOTE_CONTROL_OUTCOMES.notDispatched,
    reason,
  };
}

export const identifiers = {
  sessionId: z.string().min(1).max(256),
  requestId: z.uuid(),
  deviceId: z.string().refine(validClaudeDeviceId),
  runtimeBootId: z.string(),
};
export const controlRequest = z
  .strictObject({
    ...identifiers,
    operation: z.enum(operations),
    expectedRevision: z.number().int().nonnegative(),
    experimentalEnabled: z.literal(true),
    text: z
      .string()
      .max(64 * 1024)
      .optional(),
    input: z.array(z.unknown()).min(1).max(32).optional(),
    historyInputHash: z.string().max(256).optional(),
    historyReferences: z.array(z.unknown()).max(32).optional(),
    queuedSubmissionId: z.uuid().optional(),
    // A mixed reorder includes already-visible native IDs, which are opaque strings.
    queuedSubmissionIds: z.array(z.string().min(1).max(256)).max(100).optional(),
    publicInputHash: z.string().max(256).optional(),
  })
  .refine(
    ({ operation, queuedSubmissionIds }) =>
      (operation === "queue-reorder") === (queuedSubmissionIds !== undefined),
  );

export function serialQueueKey(
  sessionId: string,
  { agent, workspaceId, nativeId }: { agent: string; workspaceId: string; nativeId: string },
) {
  const identity = createHash("sha256").update(JSON.stringify([agent, workspaceId, nativeId]));
  return `${serialQueuePrefix}${sessionId}:${identity.digest("hex")}`;
}

const scheduleTarget = {
  ...identifiers,
  expectedRevision: z.number().int().nonnegative(),
  itemId: z.uuid(),
};
export type SerialQueuePreparation = z.infer<z.ZodObject<typeof scheduleTarget>>;

export const scheduleRequest = z.discriminatedUnion("operation", [
  z.strictObject({ ...scheduleTarget, operation: z.literal("schedule-prepare") }),
  z.strictObject({
    ...scheduleTarget,
    operation: z.literal("schedule-dispatch"),
    permitId: z.uuid(),
    restrictNativePolicy: z.boolean().optional(),
  }),
  z.strictObject({
    ...identifiers,
    operation: z.literal("schedule-pause"),
    reason: z.string().max(256).optional(),
    itemId: z.uuid().optional(),
    scheduledRequestId: z.uuid().optional(),
  }),
]);
