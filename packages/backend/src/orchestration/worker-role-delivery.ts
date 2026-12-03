import { createHash } from "node:crypto";
import type { WorkerRole } from "@agentkib/runtime-protocol";

const ROLE_REFRESH_MS = 24 * 60 * 60_000;
const ROLE_REFRESH_DISPATCHES = 20;

export type WorkerRoleDelivery = {
  digest: string;
  generation: string;
  anchor: string;
  requestId: string;
  fullAt: number;
  dispatches: number;
  confirmed?: true;
};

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

export function withCodexWorkerContext(
  live: Record<string, unknown>,
  runner?: { session: { connected: boolean }; retiring?: boolean },
) {
  if (live.executionMode !== "codex-managed" || !runner?.session.connected || runner.retiring)
    return live;
  return {
    ...live,
    connectionGeneration: String(workerRoleContentGenerations.get(runner.session)),
  };
}

export function workerRoleGeneration(agent: string, live: Record<string, unknown>): string | null {
  const { runtimeBootId, connectionGeneration, executionMode, executionLocation } = live;
  if (
    !["claude-code", "codex", "deepseek-harness"].includes(agent) ||
    typeof runtimeBootId !== "string" ||
    typeof connectionGeneration !== "string" ||
    connectionGeneration === runtimeBootId ||
    !executionLocation ||
    live.activity === "compacting"
  )
    return null;
  return JSON.stringify([agent, executionMode, runtimeBootId, connectionGeneration]);
}

export function workerRoleDelivery(
  previous: WorkerRoleDelivery | undefined,
  role: WorkerRole | undefined,
  generation: string | null,
  events: readonly Record<string, unknown>[],
  requestId: string,
  canOmit: boolean,
  now = Date.now(),
): { includeDescription: boolean; delivery?: WorkerRoleDelivery } {
  const anchor = events.at(-1)?.id;
  if (!role || !generation || typeof anchor !== "string") return { includeDescription: true };
  const digest = createHash("sha256")
    .update(JSON.stringify([role.label, role.description, role.updatedAt]))
    .digest("hex");
  const previousAnchor = events.findIndex(({ id }) => id === previous?.anchor);
  const includeDescription = !(
    canOmit &&
    previous?.confirmed === true &&
    previous.digest === digest &&
    previous.generation === generation &&
    now >= previous.fullAt &&
    now - previous.fullAt < ROLE_REFRESH_MS &&
    previous.dispatches + 1 < ROLE_REFRESH_DISPATCHES &&
    previousAnchor >= 0 &&
    events.slice(previousAnchor + 1).every(({ kind }) => kind !== "compaction-boundary")
  );
  return {
    includeDescription,
    delivery: {
      digest,
      generation,
      anchor,
      requestId,
      fullAt: includeDescription ? now : previous.fullAt,
      dispatches: includeDescription ? 0 : previous.dispatches + 1,
    },
  };
}
