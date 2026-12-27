export type AntigravitySessionLifecycle = Readonly<{
  source: "acp-session-response";
  kind: "new" | "resume" | "load";
  transport: "private" | "shared";
  nativeId: string;
  workspace: string;
  slotId?: string;
  leaseEpoch?: number;
}>;

export type AntigravitySessionObserver = (event: AntigravitySessionLifecycle) => void;

export function observeSessionSafely(
  observer: AntigravitySessionObserver | undefined,
  event: AntigravitySessionLifecycle,
): void {
  try {
    observer?.(event);
  } catch {
    // D4 is diagnostic only. A recorder failure never changes control behavior.
  }
}
