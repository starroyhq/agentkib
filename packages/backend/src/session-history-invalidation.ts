import type { SessionStreamEvent } from "@agentkib/runtime-protocol";

export function invalidatesContent(type: SessionStreamEvent["type"], domains: unknown): boolean {
  return (
    type === "invalidate" &&
    !(
      Array.isArray(domains) &&
      domains.length > 0 &&
      domains.every((domain) => ["capabilities", "receipts", "ownership"].includes(domain))
    )
  );
}

export function endedSessionState(
  type: SessionStreamEvent["type"],
  state: Record<string, unknown>,
  observationOnly: boolean,
): boolean {
  return (
    !observationOnly &&
    type === "state" &&
    ["idle", "completed", "failed", "cancelled"].includes(String(state.status))
  );
}
