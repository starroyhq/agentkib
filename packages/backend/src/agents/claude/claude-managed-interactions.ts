import { z } from "zod";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { combineEffectSources, type EffectSourceCheck } from "../../managed/effect-permission";
import { ClaudeWorkerSourceRefused } from "./claude-runner-errors";
import { PERMISSION_KEYS } from "./claude-frame-policy";
import { claudeManagedQuestionAnswer } from "./claude-managed-questions";
import type { JsonObject } from "./claude-managed-io";
import type { ClaudeRunnerState } from "./claude-managed-runner";

type InteractionState = Pick<
  ClaudeRunnerState,
  "revision" | "turnId" | "status" | "approvals" | "questions" | "subagentObservation"
>;

/** The source and the pending native interaction must still refer to the prepared frame. */
export function claudeInteractionWriteSource(
  state: Pick<InteractionState, "revision" | "turnId">,
  source: EffectSourceCheck,
): EffectSourceCheck {
  const { revision, turnId } = state;
  return combineEffectSources(source, () => {
    if (revision !== state.revision || turnId !== state.turnId)
      throw new ClaudeWorkerSourceRefused(REMOTE_ERROR_CODES.staleClaudeRevision);
  })!;
}

// Retain the request before the renderer's bounded context projection.
const nativeClaudeApprovals = new WeakMap<JsonObject, JsonObject>();
export function nativeClaudeApproval(approval: JsonObject): JsonObject | undefined {
  return nativeClaudeApprovals.get(approval);
}

const nonEmptyText = z.string().refine((value) => value.trim().length > 0 && !value.includes("\0"));
const count = z.number().int().nonnegative();
const builtinInputs = {
  Bash: z.strictObject({
    command: nonEmptyText,
    description: z.string().optional(),
    timeout: count.optional(),
    run_in_background: z.boolean().optional(),
    dangerouslyDisableSandbox: z.literal(false).optional(),
  }),
  Edit: z.strictObject({
    file_path: nonEmptyText,
    old_string: z.string(),
    new_string: z.string(),
    replace_all: z.boolean().optional(),
  }),
  Read: z.strictObject({
    file_path: nonEmptyText,
    offset: count.optional(),
    limit: count.optional(),
    pages: z.string().optional(),
    allow_large: z.boolean().optional(),
  }),
  Write: z.strictObject({ file_path: nonEmptyText, content: z.string() }),
  NotebookEdit: z.strictObject({
    notebook_path: nonEmptyText,
    cell_id: nonEmptyText.optional(),
    new_source: z.string(),
    cell_type: z.enum(["code", "markdown"]).optional(),
    edit_mode: z.enum(["replace", "insert", "delete"]).optional(),
  }),
};

export function bindClaudeApproval(approval: JsonObject, request: JsonObject): void {
  const toolName = String(request.tool_name);
  const input = request.input as JsonObject;
  const envelopeKnown = Object.keys(request).every(
    (key) => PERMISSION_KEYS.has(key) || key === "mcp_server",
  );
  const schema = Object.hasOwn(builtinInputs, toolName)
    ? builtinInputs[toolName as keyof typeof builtinInputs]
    : undefined;
  const inputKnown = !schema || schema.safeParse(input).success;
  const rawEvidenceLimit = 256 * 1024;
  const retainWholeRequest = Buffer.byteLength(JSON.stringify(request)) <= rawEvidenceLimit;
  if (retainWholeRequest) nativeClaudeApprovals.set(approval, request);
  else if (
    envelopeKnown &&
    inputKnown &&
    Buffer.byteLength(JSON.stringify(input)) <= rawEvidenceLimit
  ) {
    // The pending interaction already owns this bounded input. Large annotations
    // need not survive alongside it to authorize a response echoing just the input.
    nativeClaudeApprovals.set(approval, { input });
  }
  if (!envelopeKnown || !inputKnown || !nativeClaudeApprovals.has(approval))
    approval.availableDecisions = ["deny"];
  if (schema && !inputKnown)
    approval.input = Object.fromEntries(
      Object.entries(schema.shape).flatMap(([key, field]: [string, z.ZodType]) =>
        Object.hasOwn(input, key) && field.safeParse(input[key]).success ? [[key, input[key]]] : [],
      ),
    );
}

export function claudeApprovalResponse(
  state: InteractionState,
  requestId: unknown,
  turnId: string,
  decision: string,
  revision: number,
  deferCommit?: (commit: () => void) => void,
): JsonObject {
  if (revision !== state.revision) throw new Error("stale Claude revision");
  if (turnId !== state.turnId || !["waiting-approval", "waiting-input"].includes(state.status))
    throw new Error("stale Claude turn");
  if (decision !== "allow" && decision !== "deny")
    throw new Error("unsupported Claude approval decision");
  const index = state.approvals.findIndex((item) => item.requestId === requestId);
  if (index < 0) throw new Error("unknown or already answered Claude approval");
  const approval = state.approvals[index]!;
  const native = nativeClaudeApproval(approval);
  if (
    (decision === "allow" && !native) ||
    !Array.isArray(approval.availableDecisions) ||
    !approval.availableDecisions.includes(decision)
  )
    throw new Error("unsupported Claude approval decision");
  settleInteraction(state, state.approvals, index, requestId, deferCommit);
  return {
    type: "control_response",
    response: {
      subtype: "success",
      request_id: requestId,
      response:
        decision === "allow"
          ? { behavior: "allow", updatedInput: native!.input }
          : { behavior: "deny", message: "Denied by the user" },
    },
  };
}

export function claudeAnswerResponse(
  state: InteractionState,
  requestId: unknown,
  turnId: string,
  answers: unknown,
  revision: number,
  answerNotes?: unknown,
  deferCommit?: (commit: () => void) => void,
): JsonObject {
  if (revision !== state.revision || turnId !== state.turnId)
    throw new Error("stale Claude question");
  const index = state.questions.findIndex((item) => item.requestId === requestId);
  if (index < 0) throw new Error("question no longer pending");
  const pending = state.questions[index]!;
  const input = claudeManagedQuestionAnswer(pending.input, pending.questions, answers, answerNotes);
  settleInteraction(state, state.questions, index, requestId, deferCommit);
  return {
    type: "control_response",
    response: {
      subtype: "success",
      request_id: requestId,
      response: { behavior: "allow", updatedInput: input },
    },
  };
}

function settleInteraction(
  state: InteractionState,
  items: unknown[],
  index: number,
  requestId: unknown,
  deferCommit?: (commit: () => void) => void,
): void {
  const commit = () => {
    items.splice(index, 1);
    state.subagentObservation.resolve(requestId);
    state.revision++;
    state.status = state.questions.length
      ? "waiting-input"
      : state.approvals.length
        ? "waiting-approval"
        : "running";
  };
  if (deferCommit) deferCommit(commit);
  else commit();
}
