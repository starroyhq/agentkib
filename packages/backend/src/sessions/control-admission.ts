import { z } from "zod";
import {
  isAntigravityPermissionMode,
  REMOTE_ERROR_CODES,
  SESSION_MESSAGE_LIMITS,
  sessionMessageFits,
} from "@agentkib/runtime-protocol";
import { DEVIN_PERMISSION_MODES } from "../agents/devin/devin-managed-runner";
import { historyReferenceSchema, validHistoryControl } from "../history-control-schema";
import type { LeadReportDispatch } from "../message-lead-reports";
import { withPersonStopEffect } from "./person-stop";
import type { SerialSessionQueue } from "./serial-session-queue";
import { admitControlReceipt, stableJson } from "./control-receipts";

export { stableJson };

const managedControlFields = z
  .object({
    operation: z.enum([
      "send",
      "stop",
      "approve",
      "answer",
      "steer",
      "queue-add",
      "queue-update",
      "queue-delete",
      "queue-reorder",
      "rename",
      "archive",
      "settings",
      "goal-set",
      "goal-pause",
      "goal-resume",
      "goal-clear",
      "fork",
      "compact",
      "terminals-clean",
      "usage-limit-cancel",
      "usage-limit-continue",
    ]),
    sessionId: z.string().min(1).max(256),
    requestId: z.string().uuid(),
    deviceId: z
      .string()
      .min(1)
      .max(256)
      .regex(/^[A-Za-z0-9_:-]+$/)
      .optional(),
    runtimeBootId: z.string().min(1).max(256),
    expectedRevision: z.number().int().nonnegative(),
    experimentalEnabled: z.boolean(),
    turnId: z.string().min(1).max(256).optional(),
    text: z
      .string()
      .refine((text) => sessionMessageFits(text, SESSION_MESSAGE_LIMITS.bytes))
      .optional(),
    input: z.array(z.unknown()).max(11).optional(),
    historyReferences: z.array(historyReferenceSchema).max(5).optional(),
    historyInputHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    resourceRefs: z
      .array(
        z
          .object({
            kind: z.string(),
            id: z.string().optional(),
            relativePath: z.string().optional(),
          })
          .strict(),
      )
      .max(32)
      .optional(),
    approvalId: z.union([z.string().min(1).max(256), z.number().safe().nonnegative()]).optional(),
    questionId: z.union([z.string().min(1).max(256), z.number().safe().nonnegative()]).optional(),
    decision: z.string().max(256).optional(),
    nativeDecision: z.unknown().optional(),
    answers: z.record(z.string(), z.array(z.string().max(8192))).optional(),
    name: z.string().max(256).optional(),
    queuedSubmissionId: z.string().min(1).max(256).optional(),
    queuedSubmissionIds: z.array(z.string().min(1).max(256)).max(100).optional(),
    ownerWaitOnly: z.literal(true).optional(),
    allowOwnerWait: z.literal(true).optional(),
    model: z.string().min(1).max(256).optional(),
    effort: z.string().min(1).max(64).nullable().optional(),
    serviceTier: z.string().min(1).max(128).nullable().optional(),
    mode: z.string().min(1).max(128).nullable().optional(),
    policyId: z
      .enum(["workspace-write-on-request", "full-access-on-request", "workspace-write-auto-review"])
      .optional(),
    resetDefaults: z.boolean().optional(),
    expectedSettingsScope: z.string().uuid().optional(),
    goal: z.unknown().optional(),
  })
  .strict();

function controlSchemaFor<Mode extends string>(permissionMode: z.ZodType<Mode>) {
  return managedControlFields
    .extend({ permissionMode: permissionMode.optional() })
    .refine(validHistoryControl)
    .refine((request) => !request.ownerWaitOnly || request.operation === "queue-delete")
    .refine((request) => !request.allowOwnerWait || request.operation === "send")
    .refine(
      (request) => request.operation === "settings" || request.expectedSettingsScope === undefined,
    )
    .refine(
      (request) =>
        request.operation === "settings" ||
        (request.effort !== null && request.serviceTier !== null),
    );
}

export const managedControlSchema = controlSchemaFor(z.enum(DEVIN_PERMISSION_MODES));
export const antigravityManagedControlSchema = controlSchemaFor(
  z.string().refine(isAntigravityPermissionMode),
);

export type ManagedControlRequest = z.infer<typeof managedControlFields>;

export type ApplyManagedControl<Request = z.infer<typeof managedControlSchema>> = (
  request: Request,
  fingerprint: string,
) => Promise<unknown>;

export type ManagedControlOptions = {
  delegated?: boolean;
  beforeWorkerDispatch?: () => void;
  beforePersonSend?: () => void;
  report?: LeadReportDispatch;
};

export function managedControlEffects(
  value: Record<string, unknown>,
  sessionId: string,
  queue: SerialSessionQueue,
  stop: (id: string) => void,
) {
  return {
    withQueueStop: <T>(run: () => T) => withPersonStopEffect(value, run, stop),
    observeSettings: (reply: Promise<unknown>) =>
      value.operation === "settings" ? queue.observeSettings(sessionId, reply) : reply,
  };
}

/** The scheduler uses its own permit. New ACP sends recheck the queue at the native write. */
export function admitAcpSend(
  value: Record<string, unknown>,
  sessionId: string,
  queue: SerialSessionQueue,
  personal: boolean,
  beforeDispatch: (() => void) | undefined,
  blocksQueueAdd: ((sessionId: string) => boolean) | undefined,
  admit: (
    direct: Record<string, unknown>,
    execute: ApplyManagedControl<ManagedControlRequest>,
  ) => Promise<unknown>,
  send: (direct: Record<string, unknown>, guard?: () => void) => Promise<unknown>,
) {
  const guard = () => {
    beforeDispatch?.();
    const admission = queue.acpWorkerAdmission(sessionId);
    if (!admission) throw new Error("session-unavailable");
    if (admission.workerQueue || admission.workerQueueBacklog)
      throw new Error(REMOTE_ERROR_CODES.sessionBusy);
  };
  if (!personal) return send(value, guard);
  if (value.allowQueue !== true) return send(value, beforeDispatch);
  const { allowQueue: _allowQueue, ...direct } = value;
  return admit(
    direct,
    async (request, fingerprint) =>
      (await queue.tryQueueAcpSend(request, fingerprint, blocksQueueAdd, beforeDispatch)) ??
      send(direct, guard),
  );
}

type ControlAdmissionContext = {
  dataDir: string;
  controlSessions: Map<string, { count: number; observed: boolean }>;
  isSessionObserved(sessionId: string): boolean | undefined;
  runnerForSession(sessionId: string): { observed: boolean } | undefined;
  publishPresence?: PublishControlPresence;
};

type PublishControlPresence = (id: string, update: () => void) => Promise<void> | undefined;

export function enterControlPresence(
  sessions: ControlAdmissionContext["controlSessions"],
  id: string,
  observed: boolean,
  publish?: PublishControlPresence,
) {
  const enter = () => {
    const admission = sessions.get(id) ?? { count: 0, observed: false };
    admission.count += 1;
    admission.observed ||= observed;
    sessions.set(id, admission);
  };
  return publish ? publish(id, enter) : enter();
}

export function leaveControlPresence(
  sessions: ControlAdmissionContext["controlSessions"],
  id: string,
  publish?: PublishControlPresence,
) {
  const leave = () => {
    const admission = sessions.get(id);
    if (admission && --admission.count === 0) sessions.delete(id);
  };
  return publish ? publish(id, leave) : leave();
}

export async function admitManagedControl<Request extends ManagedControlRequest>(
  context: ControlAdmissionContext,
  value: unknown,
  schema: { parse(value: unknown): Request },
  execute: ApplyManagedControl<Request>,
): Promise<unknown> {
  const request = schema.parse(value);
  const id = request.sessionId;
  const entered = enterControlPresence(
    context.controlSessions,
    id,
    context.isSessionObserved(id) === true,
    context.publishPresence,
  );
  if (entered) await entered;
  const admission = context.controlSessions.get(id);
  if (!admission) throw new Error("session-unavailable");
  const runner = context.runnerForSession(id);
  if (runner && admission.observed) runner.observed = true;
  try {
    const { previous, fingerprint } = admitControlReceipt(
      context.dataDir,
      request.requestId,
      stableJson(value),
    );
    return previous ?? (await execute(request, fingerprint));
  } finally {
    const current = context.runnerForSession(id);
    if (current && admission.observed) current.observed = true;
    const left = leaveControlPresence(context.controlSessions, id, context.publishPresence);
    if (left) await left;
  }
}
