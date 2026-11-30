/** Counts a native command's observed start and completion once, even between supervision polls. */
export function recordWorkerCommand(
  commands: Map<string, number | null | undefined> | undefined,
  id: string,
  completed: boolean,
): boolean {
  if (!commands) return false;
  const prior = commands.get(id);
  if (prior === null || (!completed && prior !== undefined)) return false;
  commands.set(id, completed ? null : Date.now());
  return true;
}

function commandObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function codexUserTaskRequestId(value: unknown): string | null {
  const item = commandObject(value);
  return item?.type === "userMessage" && typeof item.clientId === "string" ? item.clientId : null;
}

/** The request ID echoed by the engine on the user input that actually started. */
export function codexStartedTask(value: unknown, threadId: string | null): string | null {
  const event = commandObject(value);
  if (event?.method !== "item/started" || !threadId) return null;
  const params = commandObject(event.params);
  return params?.threadId === threadId ? codexUserTaskRequestId(params.item) : null;
}
