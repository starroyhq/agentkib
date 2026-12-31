import { HttpError } from "./http-error";
import { workspaceResumeIntent } from "./codex-workspace-resume";
import { RuntimeRequestError } from "../runtime-host";
import {
  carryClaudeSendAdmission,
  dispatchClaude,
  usesClaudeSendAdmission,
} from "./claude-dispatch";
import { continuationPreflightReason } from "./continuation-reason";
import { AttachmentStore } from "./attachments";
import { replayClaudeAttachments, settleClaudeAttachments } from "./claude-attachment-receipts";
import { historyInputHash } from "./history-references";
import { liveMessageLimitBytes } from "./conversation-transport";
import {
  interactionTarget,
  type InteractionDecisionEvidence,
} from "./interaction-decision-evidence";
import {
  PROJECT_AGENT_ASSIGN_BATCH_MAX,
  REMOTE_PROJECT_AGENT_RESUME_GUARD_CONTRACT as resume,
  REMOTE_WORKER_ROLE_CONTRACT,
  REMOTE_ERROR_CODES,
  projectAgentRoleReason,
  readProjectAgentResumeEvidence,
  sessionMessageFits,
  type HistoryReference,
} from "@agentkib/runtime-protocol";
import { assertAssignmentWorkers, workerAssignmentProject } from "./worker-assignment";
import { protectedProjectAgentResumeRefusal } from "./project-agent-response-error";

export const CLAUDE_LOCAL_OWNER = "agentkib-local-owner";
const OWNER = CLAUDE_LOCAL_OWNER;

export function isLocalProtectedLeadResume(operation: unknown) {
  return (
    operation === resume.resumeControlOperation || operation === resume.reauthorizeControlOperation
  );
}

const localClaudeReads = new Set([
  "lead-assignment-options",
  "lead-status",
  "lead-worker-recheck",
  "options",
  "dsh-bridge-status",
  "bridge-plugin-status",
  "bridge-status",
  "receipt",
  "catalog",
  "capabilities",
  "events",
  "live",
  "attachments",
]);

// The desktop uses this same entry point for reads and writes. Opt in only known reads.
export function isLocalClaudeRead({ operation, enabled }: Record<string, unknown>): boolean {
  if (operation === "usage-limit-auto-continue" || operation === "background-tasks")
    return typeof enabled !== "boolean";
  return typeof operation === "string" && localClaudeReads.has(operation);
}

export interface LocalClaudeDependencies {
  managed(params: unknown, semanticSend?: true): Promise<unknown>;
  runtime(params: unknown): Promise<unknown>;
  requireManagedStop?: boolean;
  receipt(params: { requestId: string; deviceId: string }): Promise<unknown>;
  sawDispatch?(requestId: string): boolean;
  prepareSendScope?(snapshot: unknown): Record<string, unknown>;
  approvalEvidence?(snapshot: unknown, params: Record<string, unknown>): Promise<void>;
  interactionDecisions?: InteractionDecisionEvidence;
  expiredApproval?(snapshot: unknown, params: Record<string, unknown>): void;
  attachments: AttachmentStore;
  history?: (body: Record<string, unknown>) => Promise<{
    text: string;
    references: HistoryReference[];
    inputHash: string;
    validate(): Promise<void>;
  }>;
}
const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("invalid_request");
  return value as Record<string, unknown>;
};
const field = (value: unknown, max = 256): string => {
  if (typeof value !== "string" || !value || value.length > max) throw new Error("invalid_field");
  return value;
};

async function assignLocalWorkers(deps: LocalClaudeDependencies, input: Record<string, unknown>) {
  const sessionId = field(input.sessionId);
  const workers = assignmentWorkers(input.workers);
  const project = workerAssignmentProject(await deps.runtime({ operation: "catalog" }), sessionId);
  assertAssignmentWorkers(project, workers);
  return deps.managed({ operation: "lead-assign-workers", sessionId, workers, deviceId: OWNER });
}

function assignmentCandidateIds(value: unknown): string[] {
  // Keep the request within the shared backend's candidate limit.
  if (!Array.isArray(value) || value.length > 20_000)
    throw new Error(REMOTE_ERROR_CODES.invalidLeadRequest);
  return [...new Set(Array.from(value, (id) => field(id)))];
}

function assignmentWorkers(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > PROJECT_AGENT_ASSIGN_BATCH_MAX)
    throw new Error(REMOTE_ERROR_CODES.invalidLeadRequest);
  return value.map((worker) => field(worker));
}

/** Trusted renderer only. Owner identity is assigned here, never accepted from IPC. */
export async function localClaudeRequest(
  deps: LocalClaudeDependencies,
  raw: unknown,
): Promise<unknown> {
  const input = record(raw);
  const mutation = ["create", "release", "reconcile", "send", "stop", "approve", "answer"].includes(
    String(input.operation),
  );
  let dispatched = false;
  let priorUncertain = false;
  const tracked = {
    ...deps,
    receipt: async (params: { requestId: string; deviceId: string }) => {
      const checkingOriginal = mutation && params.requestId === input.requestId;
      const alreadyUncertain = priorUncertain;
      if (checkingOriginal) priorUncertain = true;
      const result = await deps.receipt(params);
      if (
        checkingOriginal &&
        result &&
        typeof result === "object" &&
        "found" in result &&
        result.found === false &&
        "requestId" in result &&
        result.requestId === params.requestId
      )
        priorUncertain = alreadyUncertain;
      return result;
    },
    managed: (params: unknown, semanticSend?: true) => {
      if (mutation && record(params).operation === input.operation) dispatched = true;
      return mutation && record(params).operation === input.operation
        ? dispatchClaude(
            semanticSend ? (value) => deps.managed(value, true) : deps.managed,
            deps.receipt,
            record(params),
          )
        : deps.managed(params);
    },
    runtime: (params: unknown) => {
      if (mutation && record(params).operation === input.operation) dispatched = true;
      return mutation && record(params).operation === input.operation
        ? dispatchClaude(deps.runtime, deps.receipt, record(params))
        : deps.runtime(params);
    },
  };
  try {
    if (mutation) {
      const requestId = field(input.requestId);
      const original = await tracked.receipt({ requestId, deviceId: OWNER });
      if (deps.sawDispatch?.(requestId) && record(original).found !== true) {
        priorUncertain = true;
        throw new Error(REMOTE_ERROR_CODES.outcomeUnknown);
      }
    }
    return await localClaudeRequestInner(tracked, input);
  } catch (error) {
    if (isLocalProtectedLeadResume(input.operation)) {
      const refusal = protectedProjectAgentResumeRefusal(error);
      if (refusal) return { error: refusal.code };
    }
    if (String(input.operation).startsWith("lead-") && error instanceof RuntimeRequestError) {
      const reason =
        error.data && typeof error.data === "object" && "reason" in error.data
          ? projectAgentRoleReason(error.data.reason)
          : undefined;
      if (reason) throw new Error(`${error.message} [reason=${reason}]`);
    }
    if (!mutation || dispatched) throw error;
    return {
      accepted: false,
      completed: false,
      // Rejecting this replay does not prove the original request never ran.
      controlOutcome: priorUncertain ? "unknown" : "not-dispatched",
      requestId: input.requestId,
      error: error instanceof Error ? error.message : "invalid_request",
      ...(error instanceof HttpError && error.reason && { reason: error.reason }),
    };
  }
}
async function localClaudeRequestInner(
  deps: LocalClaudeDependencies,
  raw: unknown,
): Promise<unknown> {
  const input = record(raw);
  const operation = field(input.operation, 32);
  if (isLocalProtectedLeadResume(operation)) {
    const evidence = readProjectAgentResumeEvidence(input);
    if (!evidence) throw new Error(REMOTE_ERROR_CODES.invalidInput);
    return deps.managed({
      operation,
      sessionId: field(input.sessionId),
      ...evidence,
      deviceId: OWNER,
    });
  }
  if (operation === "lead-assignment-options")
    return deps.managed({
      operation,
      sessionId: field(input.sessionId),
      candidateIds: assignmentCandidateIds(input.candidateIds),
      deviceId: OWNER,
    });
  if (operation === "codex-workspace-resume-preview") {
    const intent = record(input.intent);
    const sessionId = field(input.sessionId);
    if (
      intent.sessionId !== sessionId &&
      !(
        intent.operation === "lead-assign-workers" &&
        assignmentWorkers(intent.workers).includes(sessionId)
      )
    )
      throw new Error("invalid_request");
    return deps.managed({
      operation,
      sessionId,
      deviceId: OWNER,
      intent: workspaceResumeIntent(intent),
    });
  }
  if (operation === "lead-assign-workers") return assignLocalWorkers(deps, input);
  if (operation === "options") return deps.managed({ operation });
  // The DeepSeek Harness connection status is per computer.
  if (operation === "dsh-bridge-status") return deps.managed({ operation, deviceId: OWNER });
  if (operation === "bridge-plugin-status") return deps.managed({ operation, deviceId: OWNER });
  if (operation === "bridge-plugin-auto-update") {
    if (typeof input.enabled !== "boolean") throw new Error("invalid_request");
    return deps.managed({ operation, deviceId: OWNER, enabled: input.enabled });
  }
  // Whether sessions continue after a usage limit resets, for this computer; a read without
  // `enabled`.
  if (operation === "usage-limit-auto-continue")
    return deps.managed({
      operation,
      ...(typeof input.enabled === "boolean" ? { enabled: input.enabled } : {}),
      deviceId: OWNER,
    });
  // Whether managed Claude Code sessions keep background tasks; a read without `enabled`.
  if (operation === "background-tasks")
    return deps.managed({
      operation,
      ...(typeof input.enabled === "boolean" ? { enabled: input.enabled } : {}),
      deviceId: OWNER,
    });
  if (operation === REMOTE_WORKER_ROLE_CONTRACT.controlOperation)
    return deps.managed({
      operation,
      sessionId: field(input.sessionId),
      worker: field(input.worker),
      role: input.role,
      deviceId: OWNER,
    });
  if (operation === "lead-worker-recheck")
    return deps.managed({
      operation,
      sessionId: field(input.sessionId),
      worker: field(input.worker),
      deviceId: OWNER,
    });
  if (operation === "lead-worker-continue")
    return deps.managed({
      operation,
      sessionId: field(input.sessionId),
      worker: field(input.worker),
      requestId: field(input.requestId),
      turnId: field(input.turnId),
      runtimeBootId: field(input.runtimeBootId),
      locale: typeof input.locale === "string" ? field(input.locale, 24) : undefined,
      deviceId: OWNER,
    });
  // Whether a session directs lanes, and making it do so, on behalf of this computer's owner.
  if (
    [
      "lead-status",
      "lead-designate",
      "lead-update",
      "lead-release",
      "lead-pause",
      "lead-resume",
      "lead-worker-remove",
      "lead-worker-stop",
    ].includes(operation)
  )
    return deps.managed({
      operation,
      sessionId: field(input.sessionId),
      ...((operation === "lead-designate" || operation === "lead-update") &&
      input.scope &&
      typeof input.scope === "object"
        ? {
            scope:
              operation === "lead-update" && !Array.isArray(input.scope)
                ? Object.fromEntries(
                    Object.entries(input.scope).filter(([key]) =>
                      [
                        "workspaceIds",
                        "policies",
                        "maxLanes",
                        "maxAutoTurns",
                        "stallMinutes",
                        "approvals",
                        "answers",
                      ].includes(key),
                    ),
                  )
                : input.scope,
          }
        : {}),
      // The worker, by its session, that the person lets go or stops.
      ...(operation === "lead-worker-remove" || operation === "lead-worker-stop"
        ? { worker: field(input.worker) }
        : {}),
      ...(operation === "lead-pause" &&
        input.resumeOnMessage === true && { resumeOnMessage: true }),
      ...(operation === "lead-pause" &&
        input.terminalReportPauseVersion === 1 && { terminalReportPauseVersion: 1 }),
      deviceId: OWNER,
    });
  if (operation === "receipt")
    return deps.receipt({ requestId: field(input.requestId), deviceId: OWNER });
  if (operation === "catalog") {
    const catalog = record(await deps.runtime({ operation: "catalog" }));
    return {
      ...catalog,
      sessions: Array.isArray(catalog.sessions)
        ? catalog.sessions.filter((value) => record(value).agent === "claude-code")
        : [],
    };
  }
  if (operation === "create")
    return deps.managed({
      operation,
      workspaceId: field(input.workspaceId),
      requestId: field(input.requestId),
      deviceId: OWNER,
    });
  const sessionId = field(input.sessionId);
  // Revocation must remain possible after a source disappears from the catalog.
  if (operation === "bridge-disconnect")
    return deps.managed({ operation, sessionId, deviceId: OWNER });
  if (["release", "reconcile"].includes(operation)) {
    const params: Record<string, unknown> = {
      operation,
      sessionId,
      requestId: field(input.requestId),
      deviceId: OWNER,
    };
    if (operation === "release" || input.endOwnedProcess === true) {
      if (!Number.isSafeInteger(input.expectedRevision) || Number(input.expectedRevision) < 0)
        throw new Error("invalid_revision");
      const live = record(
        await deps.managed({ operation: "live", sessionId, experimentalEnabled: true }),
      );
      params.runtimeBootId = field(live.runtimeBootId);
      params.expectedRevision = input.expectedRevision;
      if (operation === "reconcile") params.endOwnedProcess = true;
    }
    return deps.managed(params);
  }
  const catalog = record(await deps.runtime({ operation: "catalog" }));
  if (
    !Array.isArray(catalog.sessions) ||
    !catalog.sessions.some((value) => {
      const row = record(value);
      return row.id === sessionId && row.agent === "claude-code";
    })
  )
    throw new Error("claude_session_unavailable");
  if (
    [
      "bridge-status",
      "bridge-challenge",
      "bridge-disconnect",
      "bridge-plugin-retry",
      "bridge-plugin-reload",
    ].includes(operation)
  )
    return deps.managed({ operation, sessionId, deviceId: OWNER });
  if (operation === "bridge-auto-connect") {
    if (typeof input.enabled !== "boolean") throw new Error("invalid_request");
    return deps.managed({ operation, sessionId, deviceId: OWNER, enabled: input.enabled });
  }
  if (["inspect", "capabilities"].includes(operation))
    return deps.managed({ operation, sessionId, experimentalEnabled: true });
  if (operation === "events")
    return deps.managed({
      operation,
      sessionId,
      limit: 50,
      ...(input.cursor ? { cursor: field(input.cursor, 4096) } : {}),
    });
  if (operation === "live") {
    const live = await deps.managed({ operation, sessionId, experimentalEnabled: true });
    await settleClaudeAttachments(deps.attachments, deps.receipt, sessionId);
    return live;
  }
  if (operation === "attachments")
    return { attachments: await deps.attachments.list(OWNER, sessionId) };
  if (operation === "upload") {
    if (!(input.bytes instanceof Uint8Array) || input.bytes.byteLength > 25 * 1024 * 1024)
      throw new Error("invalid_upload");
    const caps = record(
      await deps.managed({ operation: "capabilities", sessionId, experimentalEnabled: true }),
    );
    if (record(record(caps.features).attachments).available !== true)
      throw new Error("attachments_unavailable");
    const bytes = input.bytes;
    return deps.attachments.upload(
      (async function* () {
        yield bytes;
      })(),
      { deviceId: OWNER, sessionId },
      field(input.name, 255),
      field(input.mime),
      () => undefined,
    );
  }
  if (operation === "remove-attachment") {
    await deps.attachments.remove(
      OWNER,
      sessionId,
      field(input.attachmentId),
      field(input.version),
    );
    return { ok: true };
  }
  if (!["send", "stop", "approve", "answer"].includes(operation))
    throw new Error("unsupported_operation");
  if (!Number.isSafeInteger(input.expectedRevision) || Number(input.expectedRevision) < 0)
    throw new Error("invalid_revision");
  const requestId = field(input.requestId);
  const receipt = record(await deps.receipt({ requestId, deviceId: OWNER }));
  if (
    receipt.found === true &&
    (input.historyReferences !== undefined || receipt.historyInputHash)
  ) {
    if (
      receipt.sessionId !== sessionId ||
      receipt.operation !== operation ||
      receipt.historyInputHash !== historyInputHash(input, operation)
    )
      throw new Error("request_id_conflict");
    if (receipt.status === "accepted" && receipt.ack) return receipt.ack;
    throw new Error(
      receipt.status === "not-dispatched" ? "control_preflight_rejected" : "outcome_unknown",
    );
  }
  if (input.historyReferences !== undefined && operation !== "send")
    throw new Error("history_references_not_supported");
  const live = record(
    await deps.managed({ operation: "live", sessionId, experimentalEnabled: true }),
  );
  const scopeParams = operation === "send" ? deps.prepareSendScope?.(live) : undefined;
  if (deps.requireManagedStop && live.executionMode !== "claude-managed")
    throw new Error(REMOTE_ERROR_CODES.operationBusy);
  const replay = receipt.found === true && receipt.sessionId === sessionId;
  const olderManagedStop =
    operation === "stop" &&
    live.executionMode === "claude-managed" &&
    Number(input.expectedRevision) < Number(live.revision);
  const semanticSend = usesClaudeSendAdmission(operation, live);
  if (!replay && !semanticSend && !olderManagedStop && live.revision !== input.expectedRevision) {
    deps.expiredApproval?.(live, input);
    throw new Error("stale_state");
  }
  const params: Record<string, unknown> = {
    operation,
    sessionId,
    requestId,
    deviceId: OWNER,
    runtimeBootId: field(live.runtimeBootId),
    expectedRevision: input.expectedRevision,
    experimentalEnabled: true,
    ...scopeParams,
  };
  let validateHistory: (() => Promise<void>) | undefined;
  if (operation === "send") {
    if (input.resourceIds !== undefined) throw new Error("context_unavailable");
    if (!replay && !semanticSend && live.sendEnabled !== true)
      throw new Error(
        continuationPreflightReason(live.ownershipReason ?? live.reason, "control_unavailable"),
      );
    let text = typeof input.text === "string" ? input.text : "";
    if (input.text !== undefined && typeof input.text !== "string") throw new Error("invalid_text");
    const limitBytes = liveMessageLimitBytes(live);
    if (!sessionMessageFits(text, limitBytes)) throw new Error("invalid_text");
    if (input.historyReferences !== undefined) {
      if (!deps.history) throw new Error("capability_unavailable");
      const history = await deps.history(input);
      if (!sessionMessageFits(history.text, limitBytes)) throw new Error("invalid_text");
      text = history.text;
      params.historyReferences = history.references;
      params.historyInputHash = history.inputHash;
      validateHistory = history.validate;
    }
    if (Array.isArray(input.attachmentIds) && input.attachmentIds.length) {
      const previous = await replayClaudeAttachments(deps.attachments, receipt, {
        deviceId: OWNER,
        sessionId,
        requestId,
        expectedRevision: input.expectedRevision,
        attachmentIds: input.attachmentIds,
        text,
      });
      if (previous) return previous;
      params.input = await deps.attachments.inputForAgent(
        OWNER,
        sessionId,
        input.attachmentIds,
        text,
        "claude",
        requestId,
        limitBytes,
      );
    } else {
      if (!text.trim()) throw new Error("empty_input");
      params.text = text;
    }
  } else {
    params.turnId = field(input.turnId);
    if (!replay && params.turnId !== live.turnId) {
      deps.expiredApproval?.(live, input);
      throw new Error("stale_turn");
    }
    if (operation === "approve") {
      params.approvalId = input.approvalId;
      if (!["allow", "deny"].includes(String(input.decision))) throw new Error("invalid_decision");
      params.decision = input.decision;
    }
    if (operation === "answer") {
      if (!input.answers || JSON.stringify(input.answers).length > 16384)
        throw new Error("invalid_answers");
      params.questionId = input.questionId;
      params.answers = record(input.answers);
      if (input.answerNotes !== undefined) params.answerNotes = input.answerNotes;
    }
  }
  if (!replay && (operation === "approve" || operation === "answer"))
    await deps.approvalEvidence?.(live, params);
  await validateHistory?.();
  carryClaudeSendAdmission(params, live);
  const result = record(await (semanticSend ? deps.managed(params, true) : deps.managed(params)));
  if (receipt.found === false && receipt.requestId === requestId)
    deps.interactionDecisions?.recordAccepted(
      interactionTarget(operation, sessionId, params),
      live,
      requestId,
      result,
    );
  if (result.requestId === requestId && result.controlOutcome === "not-dispatched")
    await deps.attachments.settle(OWNER, sessionId, requestId);
  return result;
}
