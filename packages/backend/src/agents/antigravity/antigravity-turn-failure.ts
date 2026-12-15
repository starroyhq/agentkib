export type AntigravityLimitKind = "quota" | "credits";

type PromptFailure = { reason: string; limit?: { kind: AntigravityLimitKind } };

export function antigravityPromptFailure(message: string): PromptFailure {
  if (/unauthenticated|not (signed|logged) in|sign[ -]?in|log[ -]?in|credential/i.test(message))
    return { reason: "antigravity-login-required" };
  const reason = "antigravity-usage-limited";
  if (
    /\b(?:out of credits|insufficient (?:credits|balance)|credit balance (?:is )?(?:exhausted|depleted))\b/i.test(
      message,
    )
  )
    return { reason, limit: { kind: "credits" } };
  if (
    /\b(?:quota|usage limit)\b[\s\S]{0,45}\b(?:exceeded|exhausted|reached|depleted)\b|\b(?:exceeded|exhausted|reached)\b[\s\S]{0,45}\b(?:quota|usage limit)\b/i.test(
      message,
    )
  )
    return { reason, limit: { kind: "quota" } };
  if (/rate[ _-]?limit|resource[ _-]?exhausted|\bquota\b|\busage limit\b/i.test(message))
    return { reason };
  return { reason: "antigravity-run-failed" };
}

export function antigravityTurnFailure(message: string): string {
  return antigravityPromptFailure(message).reason;
}

/** A refused attach or create has not sent the user's input. Keep upstream details local. */
export function antigravityAttachFailure(method: string, code: bigint): string | undefined {
  const attaching = method === "session/resume" || method === "session/load";
  if (code === -32002n && attaching) return "session-unavailable";
  if (code === -32000n && (attaching || method === "session/new"))
    return "antigravity-login-required";
}
