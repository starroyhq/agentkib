import { claudeManagedQuestionAnswer } from "./claude-managed-questions";
import type { JsonObject } from "./claude-managed-io";
import type { ClaudeRunnerState } from "./claude-managed-runner";

export const CLAUDE_PERMISSION_REQUEST_KEYS: ReadonlySet<string> = new Set([
  "subtype",
  "tool_name",
  "input",
  "tool_use_id",
  "permission_suggestions",
  "blocked_path",
  "decision_reason",
  "agent_id",
  "title",
  "display_name",
  "description",
  "decision_reason_type",
  "matched_ask_rule",
  "classifier_approvable",
  "suppress_always_allow_rule",
  "default_to_no",
  "requires_user_interaction",
]);

type InteractionState = Pick<
  ClaudeRunnerState,
  "revision" | "turnId" | "status" | "approvals" | "questions" | "subagentObservation"
>;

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
  settleInteraction(state, state.approvals, index, requestId, deferCommit);
  return {
    type: "control_response",
    response: {
      subtype: "success",
      request_id: requestId,
      response:
        decision === "allow"
          ? { behavior: "allow", updatedInput: approval.input }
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
