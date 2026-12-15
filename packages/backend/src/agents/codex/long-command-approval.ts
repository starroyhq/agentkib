import { isDeepStrictEqual } from "node:util";

export const CODEX_RULE_ARGUMENT_LIMIT = 4096;

const commandFields = new Set([
  "threadId",
  "turnId",
  "itemId",
  "approvalId",
  "command",
  "cwd",
  "reason",
  "commandActions",
  "kind",
  "startedAtMs",
  "environmentId",
  "availableDecisions",
  "proposedExecpolicyAmendment",
  "additionalPermissions",
  "networkApprovalContext",
  "proposedNetworkPolicyAmendments",
  "grantRoot",
]);
const actionFields = new Set(["type", "command", "name", "path", "query"]);
const actionTypes = new Set(["read", "listFiles", "search", "unknown"]);

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function bounded(value: unknown, maximum: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maximum &&
    !value.includes("\0")
  );
}

/** Only the optional policy can be removed. The original request must prove the other choices. */
export function longCommandDecisions(
  details: Record<string, unknown>,
  exceedsRuleArgumentLimit = (argument: string) => argument.length > CODEX_RULE_ARGUMENT_LIMIT,
): string[] | undefined {
  const {
    command,
    cwd,
    availableDecisions: offered,
    proposedExecpolicyAmendment: proposal,
  } = details;
  if (
    !Array.isArray(proposal) ||
    !proposal.some((arg) => typeof arg === "string" && exceedsRuleArgumentLimit(arg))
  )
    return;
  if (
    proposal.length > 100 ||
    !proposal.every((arg) => typeof arg === "string" && arg.length > 0 && !arg.includes("\0")) ||
    !bounded(command, 16_384) ||
    !command.trim() ||
    !bounded(cwd, 4096) ||
    !cwd.startsWith("/") ||
    !bounded(details.threadId, 256) ||
    !bounded(details.turnId, 256) ||
    !bounded(details.itemId, 256) ||
    (details.approvalId != null && !bounded(details.approvalId, 256)) ||
    (details.kind != null && details.kind !== "command") ||
    (details.startedAtMs != null &&
      (!Number.isSafeInteger(details.startedAtMs) || Number(details.startedAtMs) < 0)) ||
    (details.environmentId != null && details.environmentId !== "local") ||
    (details.reason != null && !bounded(details.reason, 16_384)) ||
    Object.keys(details).some((key) => !commandFields.has(key)) ||
    [
      "additionalPermissions",
      "networkApprovalContext",
      "proposedNetworkPolicyAmendments",
      "grantRoot",
    ].some((key) => details[key] != null) ||
    !Array.isArray(offered) ||
    offered.length > 32 ||
    Buffer.byteLength(JSON.stringify(details), "utf8") > 1024 * 1024
  )
    return;
  const actions = details.commandActions;
  if (
    actions != null &&
    (!Array.isArray(actions) ||
      actions.some(
        (action) =>
          !record(action) ||
          typeof action.type !== "string" ||
          !actionTypes.has(action.type) ||
          Object.entries(action).some(
            ([key, value]) =>
              !actionFields.has(key) || (value != null && typeof value !== "string"),
          ),
      ))
  )
    return;

  const decisions = new Set<string>();
  let matched = false;
  for (const decision of offered) {
    if (decision === "accept" || decision === "decline" || decision === "cancel") {
      if (decisions.has(decision)) return;
      decisions.add(decision);
      continue;
    }
    if (!record(decision) || Object.keys(decision).length !== 1 || matched) return;
    const amendment = decision.acceptWithExecpolicyAmendment;
    if (
      !record(amendment) ||
      Object.keys(amendment).length !== 1 ||
      !isDeepStrictEqual(amendment.execpolicy_amendment, proposal)
    )
      return;
    matched = true;
  }
  if (matched && decisions.size > 0) return [...decisions];
}
