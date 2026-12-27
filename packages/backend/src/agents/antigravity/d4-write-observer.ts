export type AntigravityD4WritePhase = "before-dispatch" | "permit-consumed" | "native-frame";
export type AntigravityD4WriteEvent = Readonly<{
  phase: AntigravityD4WritePhase;
  method: string;
  sessionId?: string;
}>;
export type AntigravityD4WriteObserver = (event: AntigravityD4WriteEvent) => void;

export function observeD4Write(
  observer: AntigravityD4WriteObserver | undefined,
  phase: AntigravityD4WritePhase,
  value: unknown,
): void {
  const record =
    value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
  const params =
    record?.params && typeof record.params === "object"
      ? (record.params as Record<string, unknown>)
      : undefined;
  observeD4WriteSafely(observer, {
    phase,
    method: typeof record?.method === "string" ? record.method : "unknown",
    ...(typeof params?.sessionId === "string" ? { sessionId: params.sessionId } : {}),
  });
}

export function observeD4WriteSafely(
  observer: AntigravityD4WriteObserver | undefined,
  event: AntigravityD4WriteEvent,
): void {
  try {
    observer?.(event);
  } catch {
    // Diagnostic writes never change control behavior.
  }
}
