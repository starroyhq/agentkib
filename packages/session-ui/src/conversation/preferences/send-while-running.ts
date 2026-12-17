import type { SendWhileRunning } from "@agentkib/web-client";

/** The operation Send performs while the agent is running. */
export const runningSendAction = (mode: SendWhileRunning) =>
  mode === "steer" ? ("steer" as const) : ("queue-add" as const);

function usesCommandKey(): boolean {
  return typeof navigator !== "undefined" && /Mac|iPad|iPhone|iPod/.test(navigator.platform);
}

export function alternateFollowUpShortcut(isMacOS = usesCommandKey()): string {
  return isMacOS ? "⌘Enter" : "Ctrl+Enter";
}

export function matchesAlternateFollowUpShortcut(
  event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">,
): boolean {
  return (
    event.key === "Enter" && !event.shiftKey && !event.altKey && (event.metaKey || event.ctrlKey)
  );
}
