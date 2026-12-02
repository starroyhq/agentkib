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

/** Settings-related receipts refresh the composer without reloading the transcript. */
export function isSessionSettingsAction(kind: string): kind is "settings" | "open-model-picker" {
  return kind === "settings" || kind === "open-model-picker";
}
