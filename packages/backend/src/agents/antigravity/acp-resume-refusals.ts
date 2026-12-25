import { AsyncLocalStorage } from "node:async_hooks";
import type { AcpSharedSessions } from "./acp-shared-sessions";
import { isRecord, type AcpId } from "./antigravity-frame-value";

type Route = {
  target: string;
  generation: number;
  closingGeneration?: number;
  settle: () => boolean;
};

/** Routes for management session/resume writes on one connection. */
export class AcpResumeRefusals {
  readonly #pending = new Map<AcpId, Route>();
  readonly #late = new Map<AcpId, Route>();

  remember(id: AcpId, target: string, generation: number, settle: () => boolean) {
    // The event pump can consume the reply in the context of a different session.
    const runInContext = AsyncLocalStorage.snapshot();
    this.#pending.set(id, { target, generation, settle: () => runInContext(settle) });
  }

  fenceTimeout(id: AcpId, generation: number, closingGeneration: number) {
    const route = this.#pending.get(id);
    this.#pending.delete(id);
    if (!route || route.generation !== generation) return;
    const oldest = this.#late.keys().next();
    if (this.#late.size >= 128 && !oldest.done) this.#late.delete(oldest.value);
    this.#late.set(id, { ...route, closingGeneration });
  }

  consume(
    id: AcpId,
    shared: AcpSharedSessions | undefined,
    error?: { code: bigint; data?: unknown },
  ) {
    const route = this.#pending.get(id) ?? this.#late.get(id);
    this.delete(id);
    if (!route || !shared) return;
    const { target, closingGeneration, generation } = route;
    const matches =
      shared.phase(target) === (closingGeneration === undefined ? "attaching" : "closing") &&
      shared.generation(target) === (closingGeneration ?? generation);
    const data = error?.data;
    const exactTarget =
      data === undefined ||
      (isRecord(data) && (!Object.hasOwn(data, "sessionId") || data.sessionId === target));
    const confirmed =
      matches &&
      exactTarget &&
      (error?.code === -32000n || error?.code === -32002n) &&
      route.settle();
    return { target, matches, confirmed };
  }

  delete(id: AcpId) {
    this.#pending.delete(id);
    this.#late.delete(id);
  }

  clear() {
    this.#pending.clear();
    this.#late.clear();
  }
}
