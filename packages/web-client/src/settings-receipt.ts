import type { SessionActionResult } from "./index";

export function matchesSettingsAck(
  result: SessionActionResult | null | undefined,
  requestId: string,
  sessionId: string,
  runtimeBootId?: string,
): result is SessionActionResult & { accepted: true; requestId: string; sessionId: string } {
  return (
    result?.accepted === true &&
    result.requestId === requestId &&
    result.sessionId === sessionId &&
    (!runtimeBootId || result.runtimeBootId === runtimeBootId)
  );
}
