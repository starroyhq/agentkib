import { randomUUID } from "node:crypto";
import { LeadCallerAbandonedError } from "../../orchestration/lead-caller-abandoned";
import { mapEffectRejection, type EffectSourceCheck } from "../../managed/effect-permission";
import { ClaudeUndispatchedError, ClaudeWorkerSourceRefused } from "./claude-runner-errors";
import { bindWorkerDispatchQueueItem } from "../../orchestration/worker-dispatch-ledger";
import { appendSessionQueueInput } from "../../sessions/queue-personal-send";
import { validHistoryControl } from "../../history-control-schema";
import {
  REMOTE_ERROR_CODES,
  claudeInputCommandRefusal,
  parseRemoteErrorCode,
  type ClaudeCommandEntry,
} from "@agentkib/runtime-protocol";
import type { DatabaseSync } from "node:sqlite";
import { validateClaudeContent } from "./claude-managed-io";
import { validClaudeDeviceId, type ClaudeHostState } from "./claude-host-state";
import { claudeManagedSessionIdPattern } from "./claude-managed-record";
import { uuidPattern } from "./claude-quit-evidence";
import {
  active,
  claudeWorkerQueueAdmission,
  type ClaudeSchedulePermit,
} from "./claude-schedule-recovery";
import {
  assertClaudeWorkerTaskWrite,
  registeredClaudeTaskAllowed,
} from "./claude-worker-delegation";
import { registeredClaudeReviewTask } from "./claude-review-delegation";

export const claudeNativeControlFields = new Set([
  "operation",
  "sessionId",
  "requestId",
  "deviceId",
  "runtimeBootId",
  "expectedRevision",
  "experimentalEnabled",
  "text",
  "input",
  "resourceRefs",
  "historyReferences",
  "historyInputHash",
  "turnId",
  "approvalId",
  "questionId",
  "answers",
  "answerNotes",
  "decision",
  "schedulePermitId",
  "sendAdmission",
  "publicInputHash",
]);

/**
 * Devices that act for the person at this computer, as the terminal does: the desktop app,
 * through its own Web view or the local bridge. Paired browsers are remote devices.
 */
export const CLAUDE_OWNER_DEVICES: ReadonlySet<string> = new Set([
  "desktop-local",
  "agentkib-local-owner",
]);

/** Throws why AgentKib does not send this input for the device (see claude-commands). */
export function assertClaudeCommandAllowed(
  input: unknown,
  deviceId: string,
  commands: readonly ClaudeCommandEntry[],
): void {
  const refusal = claudeInputCommandRefusal(input, {
    owner: CLAUDE_OWNER_DEVICES.has(deviceId),
    commands,
  });
  if (refusal) throw new Error(refusal);
}

/** The requested mutation is durably rejected before any external effect. */
export class ClaudeHostControlPreflightError extends Error {
  constructor(
    message: string,
    readonly result: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ClaudeHostControlPreflightError";
  }
}

export function assertClaudeHostControlInput(value: Record<string, unknown>, bootId: string) {
  const operation = value.operation as string;
  const allowed = new Set([
    "operation",
    "sessionId",
    "requestId",
    "deviceId",
    "runtimeBootId",
    "expectedRevision",
    "experimentalEnabled",
    "name",
    "model",
    "effort",
    "permissionMode",
    "resetDefaults",
    "goal",
    "text",
    "input",
    "resourceRefs",
    "historyReferences",
    "historyInputHash",
    "queuedSubmissionId",
    "queuedSubmissionIds",
    "expectedQueueAppendScope",
    "turnId",
    "publicInputHash",
  ]);
  if (
    !validClaudeDeviceId(value.deviceId) ||
    typeof value.requestId !== "string" ||
    !uuidPattern.test(value.requestId) ||
    value.runtimeBootId !== bootId ||
    value.experimentalEnabled !== true ||
    !Number.isSafeInteger(value.expectedRevision) ||
    Object.keys(value).some((key) => !allowed.has(key))
  )
    throw new Error("invalid-managed-control");
  if (!validHistoryControl({ ...value, operation })) throw new Error("invalid-history-reference");
  if (
    value.publicInputHash !== undefined &&
    (typeof value.publicInputHash !== "string" || !/^[a-f0-9]{64}$/.test(value.publicInputHash))
  )
    throw new Error("invalid-public-input-hash");
}

// Only in-process Project Agent calls can request delegated dispatch.
const workerControl = Symbol("claude-worker-control");
const workerDispatch = Symbol("claude-worker-dispatch");

export function claudeWorkerDispatchInput(
  value: Record<string, unknown>,
  beforeDispatch: EffectSourceCheck,
) {
  return {
    ...value,
    [workerDispatch]: mapEffectRejection(beforeDispatch, (error) => {
      const reason =
        error instanceof LeadCallerAbandonedError
          ? error.reason
          : parseRemoteErrorCode(error instanceof Error ? error.message : error);
      return reason ? new ClaudeWorkerSourceRefused(reason) : error;
    }),
  };
}

export function claudeWorkerDispatchCheck(
  value: Record<string, unknown>,
): EffectSourceCheck | undefined {
  return (value as { [workerDispatch]?: EffectSourceCheck })[workerDispatch];
}

export function claudeWorkerControlInput(value: Record<string, unknown>) {
  return ["send", "queue-add", "steer", "settings"].includes(String(value.operation))
    ? { ...value, [workerControl]: true }
    : value;
}

export function isClaudeWorkerControl(value: Record<string, unknown>): boolean {
  return Reflect.get(value, workerControl) === true;
}

export function claudeWorkerQueueBlocked(value: Record<string, unknown>, host: ClaudeHostState) {
  return (
    value.operation === "queue-add" &&
    isClaudeWorkerControl(value) &&
    claudeWorkerQueueAdmission(host)?.canQueue === false
  );
}

function claudeWorkerQueueProof(
  value: Record<string, unknown>,
  host: ClaudeHostState,
  database: DatabaseSync,
  sessionId: string,
) {
  if (!isClaudeWorkerControl(value)) return {};
  const registered = registeredClaudeTaskAllowed(
    database,
    sessionId,
    value.requestId,
    value.deviceId,
  );
  const workerReview = !registered
    ? registeredClaudeReviewTask(database, sessionId, value.requestId, value.deviceId)
    : undefined;
  const reason =
    !registered && !workerReview
      ? REMOTE_ERROR_CODES.delegationPaused
      : claudeWorkerQueueBlocked(value, host)
        ? REMOTE_ERROR_CODES.workerQueuePaused
        : null;
  if (reason)
    return {
      refusal: { accepted: false, completed: false, controlOutcome: "not-dispatched", reason },
    };
  return { workerReview };
}

/* write-port: claude-worker-queue-append */
export function appendClaudeQueuedInput(
  value: Record<string, unknown>,
  host: ClaudeHostState,
  database: DatabaseSync,
  sessionId: string,
  commands: readonly ClaudeCommandEntry[],
  readInput: () => unknown,
) {
  const { refusal, workerReview } = claudeWorkerQueueProof(value, host, database, sessionId);
  if (refusal) return refusal;
  if (host.work.filter(active).length >= 100) throw new Error("queue-limit");
  const input = readInput();
  validateClaudeContent(input);
  const deviceId = value.deviceId as string;
  assertClaudeCommandAllowed(input, deviceId, commands);
  const originRequestId = value.requestId as string;
  const queuedSubmission = appendSessionQueueInput(
    host,
    database,
    {
      sessionId,
      runtimeBootId: String(value.runtimeBootId),
      currentRuntimeBootId: host.bootId,
      expectedRevision: Number(value.expectedRevision),
    },
    {
      id: randomUUID(),
      originRequestId,
      ...(workerReview && { workerReview }),
      deviceId,
      input,
      requiresAttachments: Array.isArray(value.input),
    },
    { storageLimitReason: "queue-storage-limit", source: claudeWorkerDispatchCheck(value) },
  );
  if (
    isClaudeWorkerControl(value) &&
    !bindWorkerDispatchQueueItem(
      database,
      sessionId,
      deviceId,
      originRequestId,
      queuedSubmission.id,
    )
  )
    throw new Error(REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
  return { completed: false, queuedSubmission };
}

export function claudeNativeFailureReceipt(
  sessionId: string,
  requestId: string,
  runtimeBootId: string,
  value: Record<string, unknown>,
  error: unknown,
  state: { nativeAccepted: boolean; dispatched: boolean; runnerUnknown: boolean },
) {
  const reason = error instanceof Error ? error.message : String(error);
  const unknown =
    state.nativeAccepted ||
    reason === REMOTE_ERROR_CODES.controlOutcomeUnconfirmed ||
    (state.dispatched && !(error instanceof ClaudeWorkerSourceRefused)) ||
    (state.runnerUnknown && !(error instanceof ClaudeUndispatchedError));
  return {
    accepted: false,
    completed: false,
    requestId,
    sessionId,
    runtimeBootId,
    controlOutcome: unknown ? "unknown" : "not-dispatched",
    error:
      value.operation === "stop" && !state.dispatched && reason === "stale Claude turn"
        ? "stale-Claude-revision"
        : reason,
    ...(error instanceof ClaudeWorkerSourceRefused && { reason: error.reason }),
    ...(value.publicInputHash ? { publicInputHash: value.publicInputHash } : {}),
  };
}

export function claudeNativeDispatch(
  dataDir: string,
  sessionId: string,
  value: Record<string, unknown>,
  dispatch: (source?: EffectSourceCheck) => void,
) {
  const worker = isClaudeWorkerControl(value);
  const check = claudeWorkerDispatchCheck(value);
  const source = ["send", "steer", "stop", "approve", "answer"].includes(String(value.operation))
    ? check
    : undefined;
  if (!worker && !check) return () => dispatch();
  return () => {
    if (worker)
      assertClaudeWorkerTaskWrite(
        dataDir,
        sessionId,
        value.requestId,
        value.deviceId,
        value.operation === "send",
      );
    if (!source) check?.();
    dispatch(source);
  };
}

export function assertClaudeScheduleInput(value: Record<string, unknown>, bootId: string) {
  if (
    !validClaudeDeviceId(value.deviceId) ||
    typeof value.requestId !== "string" ||
    !uuidPattern.test(value.requestId) ||
    (value.operation === "schedule-recover"
      ? typeof value.runtimeBootId !== "string" ||
        !value.runtimeBootId ||
        value.runtimeBootId.length > 128
      : value.runtimeBootId !== bootId)
  )
    throw new Error("invalid-schedule-request");
}

export function assertClaudeScheduleDispatchPermit(
  permit: ClaudeSchedulePermit | undefined,
  id: string,
  value: Record<string, unknown>,
  generation: string,
): asserts permit is ClaudeSchedulePermit {
  if (
    !permit ||
    permit.sessionId !== id ||
    permit.generation !== generation ||
    permit.item.id !== value.itemId ||
    permit.item.requestId !== value.requestId ||
    permit.item.deviceId !== value.deviceId ||
    permit.expiresAt < Date.now() ||
    permit.revision !== value.expectedRevision
  )
    throw new Error("schedule-permit-unavailable");
}

export function readClaudeRemovalRequest(value: Record<string, unknown>, id: string) {
  const allowed = new Set([
    "operation",
    "sessionId",
    "requestId",
    "deviceId",
    "runtimeBootId",
    "expectedRevision",
    "experimentalEnabled",
    "publicInputHash",
  ]);
  const { requestId } = value;
  if (
    !claudeManagedSessionIdPattern.test(id) ||
    !validClaudeDeviceId(value.deviceId) ||
    typeof requestId !== "string" ||
    !uuidPattern.test(requestId) ||
    value.experimentalEnabled !== true ||
    !Number.isSafeInteger(value.expectedRevision) ||
    Number(value.expectedRevision) < 0 ||
    (value.publicInputHash !== undefined &&
      (typeof value.publicInputHash !== "string" ||
        !/^[a-f0-9]{64}$/.test(value.publicInputHash))) ||
    Object.keys(value).some((key) => !allowed.has(key))
  )
    throw new Error("invalid-managed-control");
  return requestId;
}

/** What every goal step sends: the objective, then how to report the step. */
export function goalStepInput(objective: string, stepId: string): string {
  return `${objective}\n\nContinue the authorized goal. Before finishing this step, call the AgentKib report_goal_step MCP tool for step ${stepId}. Report continue, complete, or blocked with evidence and remaining work. A normal text reply does not complete the goal.`;
}
