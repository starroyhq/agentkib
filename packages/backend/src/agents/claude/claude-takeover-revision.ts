import { object } from "./claude-managed-io";

type Live = Record<string, unknown>;
type Grant = {
  deviceId: string;
  from: number;
  revision: number;
  turnId: unknown;
  expiresAt: number;
};

const ttlMs = 15_000;
const maxGrants = 256;

// Trusted desktop IPC and its conversation HTTP adapter represent the same local person.
function deviceKey(deviceId: unknown) {
  return deviceId === "desktop-local" ? "agentkib-local-owner" : deviceId;
}

export function claudeTakeoverPending(live: Live): Live {
  return { ...live, status: "starting", sendEnabled: false };
}

export class ClaudeTakeoverRevision {
  // The host owns one instance per runtime generation.
  readonly #grants = new Map<string, Grant>();
  readonly #pending = new Map<string, number>();

  pending(sessionId: string, live: Live) {
    return (
      this.#pending.has(sessionId) &&
      live.executionLocation !== "agentkib" &&
      !(object(live.execution) && live.execution.owner === "agentkib") &&
      live.status === "idle" &&
      live.sendEnabled === true
    );
  }

  async track<T>(sessionId: string, take: () => Promise<T>): Promise<T> {
    this.#pending.set(sessionId, (this.#pending.get(sessionId) ?? 0) + 1);
    try {
      return await take();
    } finally {
      const remaining = this.#pending.get(sessionId)! - 1;
      if (remaining) this.#pending.set(sessionId, remaining);
      else this.#pending.delete(sessionId);
    }
  }

  remember(previous: Live, next: Live, deviceId: string, mode: unknown): void {
    const { sessionId, revision: from } = previous;
    const revision = next.revision;
    const previousMode = object(previous.permission) ? previous.permission.mode : undefined;
    if (
      typeof sessionId !== "string" ||
      sessionId !== next.sessionId ||
      typeof from !== "number" ||
      typeof revision !== "number" ||
      revision <= from ||
      next.status !== "idle" ||
      next.sendEnabled !== true ||
      (typeof previousMode === "string" && previousMode !== mode && mode !== "plan")
    )
      return;
    this.#grants.delete(sessionId);
    this.#grants.set(sessionId, {
      deviceId,
      from,
      revision,
      turnId: next.turnId,
      expiresAt: Date.now() + ttlMs,
    });
    if (this.#grants.size > maxGrants) this.#grants.delete(this.#grants.keys().next().value!);
  }

  consume(live: Live, request: Record<string, unknown>): boolean {
    const { sessionId } = live;
    if (
      typeof sessionId !== "string" ||
      (request.operation !== "send" && request.operation !== "queue-add") ||
      request.expectedQueueAppendScope !== undefined
    )
      return false;
    const grant = this.#grants.get(sessionId);
    if (
      !grant ||
      deviceKey(grant.deviceId) !== deviceKey(request.deviceId) ||
      !object(live.execution) ||
      live.execution.owner !== "agentkib" ||
      grant.from !== request.expectedRevision ||
      grant.expiresAt <= Date.now() ||
      grant.revision !== live.revision ||
      grant.turnId !== live.turnId ||
      live.status !== "idle" ||
      live.sendEnabled !== true ||
      live.activity === "compacting" ||
      live.ownershipReason !== null
    )
      return false;
    this.#grants.delete(sessionId);
    return true;
  }

  invalidate(sessionId?: string, deviceId?: string): void {
    for (const [id, grant] of this.#grants)
      if (
        (!sessionId || id === sessionId) &&
        (!deviceId || deviceKey(grant.deviceId) === deviceKey(deviceId))
      )
        this.#grants.delete(id);
  }
}
