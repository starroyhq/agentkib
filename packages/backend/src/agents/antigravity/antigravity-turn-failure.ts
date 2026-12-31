export type AntigravityQuotaKind = "quota" | "credits";

export function antigravityPromptQuota(error: {
  code: bigint;
  message: string;
  data?: unknown;
}): AntigravityQuotaKind | undefined {
  // This version has evidence for this terminal envelope only. An opaque data
  // payload may contradict the message and requires its own verified adapter.
  if (error.code !== -32603n || error.data !== undefined) return;
  switch (error.message.trim().toLowerCase().replace(/\s+/g, " ")) {
    case "resource_exhausted: quota exceeded":
    case "quota exceeded":
      return "quota";
    case "out of credits":
      return "credits";
  }
}

export function antigravityTurnFailure(message: string): string {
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
