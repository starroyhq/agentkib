import { PERMISSION_KEYS } from "./claude-frame-policy";
import { claudeManagedQuestionAnswer } from "./claude-managed-questions";
import type { JsonObject } from "./claude-managed-io";
import type { ClaudeRunnerState } from "./claude-managed-runner";

type InteractionState = Pick<
  ClaudeRunnerState,
  "revision" | "turnId" | "status" | "approvals" | "questions" | "subagentObservation"
>;

// Retain the request before the renderer's bounded context projection.
const nativeClaudeApprovals = new WeakMap<JsonObject, JsonObject>();
export function nativeClaudeApproval(approval: JsonObject): JsonObject | undefined {
  return nativeClaudeApprovals.get(approval);
}

const builtinInputs: ReadonlyMap<string, readonly string[]> = new Map([
  ["Bash", ["command", "description", "timeout", "run_in_background"]],
  ["Edit", ["file_path", "old_string", "new_string", "replace_all"]],
  ["Read", ["file_path", "offset", "limit", "pages"]],
  ["Write", ["file_path", "content"]],
]);

export function bindClaudeApproval(approval: JsonObject, request: JsonObject): void {
  const retained = Buffer.byteLength(JSON.stringify(request)) <= 256 * 1024;
  if (retained) nativeClaudeApprovals.set(approval, request);
  // mcp_server is a display label. Other unclassified envelope fields may affect the operation.
  if (
    !retained ||
    Object.keys(request).some((key) => !PERMISSION_KEYS.has(key) && key !== "mcp_server")
  )
    approval.availableDecisions = ["deny"];
  const known = builtinInputs.get(String(request.tool_name));
  // Built-in inputs are returned to the CLI verbatim. Do not approve an unexplained addition.
  if (known && Object.keys(request.input as JsonObject).some((key) => !known.includes(key))) {
    approval.input = Object.fromEntries(
      Object.entries(request.input as JsonObject).filter(([key]) => known.includes(key)),
    );
    approval.availableDecisions = ["deny"];
  }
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
