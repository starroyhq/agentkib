export function antigravityTurnFailure(message: string): string {
  if (/quota|resource[ _-]?exhausted|rate[ _-]?limit|usage limit|out of credits/i.test(message))
    return "antigravity-usage-limited";
  if (/unauthenticated|not (signed|logged) in|sign[ -]?in|log[ -]?in|credential/i.test(message))
    return "antigravity-login-required";
  return "antigravity-run-failed";
}

/** A refused attach or create has not sent the user's input. Keep upstream details local. */
export function antigravityAttachFailure(method: string, code: bigint): string | undefined {
  const attaching = method === "session/resume" || method === "session/load";
  if (code === -32002n && attaching) return "session-unavailable";
  if (code === -32000n && (attaching || method === "session/new"))
    return "antigravity-login-required";
}
