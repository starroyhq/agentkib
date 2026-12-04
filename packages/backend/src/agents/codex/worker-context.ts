class WorkerRoleContentGenerations {
  readonly #ids = new WeakMap<object, number>();
  #next = 0;

  get(connection: object): number {
    const existing = this.#ids.get(connection);
    if (existing !== undefined) return existing;
    const generation = ++this.#next;
    this.#ids.set(connection, generation);
    return generation;
  }
}

const workerRoleContentGenerations = new WorkerRoleContentGenerations();

/** Use only an attached follower or the resident managed connection as role evidence. */
export function withCodexWorkerContext(
  live: Record<string, unknown>,
  runner?: { session: { connected: boolean }; retiring?: boolean },
): Record<string, unknown> {
  const managed =
    live.executionMode === "codex-managed" && runner?.session.connected && !runner.retiring
      ? String(workerRoleContentGenerations.get(runner.session))
      : undefined;
  const workerRoleContextGeneration =
    live.executionMode === "codex-follower" ? live.connectionGeneration : managed;
  return {
    ...live,
    ...(managed && { connectionGeneration: managed }),
    workerRoleContextGeneration,
    workerContinuationSupported: true,
  };
}
