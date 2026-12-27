export type AntigravityD4RootOperation = "create" | "send" | "attach";
export type AntigravityD4RootObservation = Readonly<{
  source: "antigravity-final-write-root";
  operation: AntigravityD4RootOperation;
  runtimeBootId: string;
  deviceId: string;
  workspaceId: string;
  executionMode: string;
  physicalLibraryIdentity: string;
  nativeId?: string;
  requestId?: string;
  sessionId?: string;
}>;
export type AntigravityD4RootObserver = (event: AntigravityD4RootObservation) => void;
export function observeD4Root(
  observer: AntigravityD4RootObserver | undefined,
  event: Omit<AntigravityD4RootObservation, "source">,
) {
  observeD4RootSafely(observer, { source: "antigravity-final-write-root", ...event });
}
export function observeD4RootWrite(
  observer: AntigravityD4RootObserver | undefined,
  operation: AntigravityD4RootOperation,
  runtimeBootId: string,
  deviceId: string,
  workspaceId: string,
  physicalLibraryIdentity: string,
  nativeId: string,
  requestId?: string,
  sessionId?: string,
) {
  observeD4Root(observer, {
    operation,
    runtimeBootId,
    deviceId,
    workspaceId,
    executionMode: "antigravity-acp-managed",
    physicalLibraryIdentity,
    nativeId,
    ...(requestId ? { requestId } : {}),
    ...(sessionId ? { sessionId } : {}),
  });
}
export function observeD4RootSafely(
  observer: AntigravityD4RootObserver | undefined,
  event: AntigravityD4RootObservation,
) {
  try {
    observer?.(event);
  } catch {
    // D4 is diagnostic only. A recorder failure never changes control behavior.
  }
}
