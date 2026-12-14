import { performance } from "node:perf_hooks";

import { ANTIGRAVITY_SHARED_TURN_CAPACITY, AntigravityCreationCapacity } from "./creation-capacity";
export const ACP_SESSION_QUEUE_LIMIT = 32;
const MAX_SESSION_GENERATIONS = 4096;
const MAX_TOOL_IDS = 4096;

type SessionPhase = "detached" | "attaching" | "attached" | "closing" | "closed";
type SessionState = {
  generation: number;
  phase: SessionPhase;
  tools: Set<string>;
  currentTools: Set<string>;
};
type PromptWaiter = {
  sessionId: string;
  deadline: number;
  generation: number;
  run(): void;
  reject(error: Error): void;
};

export class AcpSharedSessions {
  readonly #sessions = new Map<string, SessionState>();
  readonly #prompts = new Map<string, bigint | null>();
  readonly #waiting = new Set<PromptWaiter>();
  #nextGeneration = 1;
  #needsIdleRecycle = false;
  readonly unconfirmedCloses = new Map<string, bigint | string>();

  readonly creation = new AntigravityCreationCapacity({
    activeCount: () => this.#prompts.size,
    activeSession: (id) => this.#prompts.has(id),
    generation: (id) => (this.phase(id) === "attached" ? this.generation(id) : undefined),
    drain: () => this.drain(),
    refused: (reason) => this.refused(reason),
  });

  constructor(private readonly refused: (reason: string) => Error) {}

  get busy() {
    return (
      this.#prompts.size > 0 ||
      this.#waiting.size > 0 ||
      this.creation.size > 0 ||
      this.unconfirmedCloses.size > 0
    );
  }

  get needsIdleRecycle() {
    return this.#needsIdleRecycle;
  }

  generation(id: string) {
    return this.#sessions.get(id)?.generation ?? 0;
  }

  phase(id: string): SessionPhase {
    return this.#sessions.get(id)?.phase ?? "detached";
  }

  assertCapacity(canReclaim: (id: string) => boolean, required = 1) {
    if (this.#sessions.size + required <= MAX_SESSION_GENERATIONS) return;
    let hasToolHistory = false;
    for (const [id, session] of this.#sessions) {
      if (session.phase !== "closed") continue;
      // Known tool IDs must keep rejecting replays even after the same session resumes.
      if (session.tools.size) {
        hasToolHistory = true;
        continue;
      }
      if (this.#prompts.has(id) || this.queuedPrompts(id) || !canReclaim(id)) continue;
      this.#sessions.delete(id);
      if (this.#sessions.size + required <= MAX_SESSION_GENERATIONS) return;
    }
    this.#needsIdleRecycle ||= hasToolHistory;
    throw this.refused("session-unavailable");
  }

  setPhase(id: string, phase: SessionPhase) {
    let session = this.#sessions.get(id);
    if (!session) {
      if (this.#sessions.size >= MAX_SESSION_GENERATIONS) throw this.refused("session-unavailable");
      session = {
        generation: this.#nextGeneration++,
        phase,
        tools: new Set(),
        currentTools: new Set(),
      };
      this.#sessions.set(id, session);
    }
    session.phase = phase;
    return session;
  }

  close(id: string) {
    const session = this.setPhase(id, "closing");
    session.generation = this.#nextGeneration++;
    session.currentTools.clear();
    for (const waiter of this.#waiting)
      if (waiter.sessionId === id) waiter.reject(this.refused("session-unavailable"));
  }

  isCurrentTool(id: string, tool: string) {
    return this.#sessions.get(id)?.currentTools.has(tool) === true;
  }

  observeTool(id: string, tool: string) {
    const session = this.#sessions.get(id);
    if (!session) return false;
    if (session.tools.has(tool)) return session.currentTools.has(tool);
    if (session.tools.size >= MAX_TOOL_IDS) return false;
    session.tools.add(tool);
    session.currentTools.add(tool);
    return true;
  }

  observeHistoricalTool(id: string, tool: string) {
    const session = this.#sessions.get(id);
    if (session && session.tools.size < MAX_TOOL_IDS) session.tools.add(tool);
  }

  hasPromptWork(id: string) {
    if (this.#prompts.has(id) || this.creation.hasNative(id)) return true;
    const now = performance.now();
    const generation = this.generation(id);
    for (const waiter of this.#waiting)
      if (waiter.sessionId === id && waiter.deadline > now && waiter.generation === generation)
        return true;
    return false;
  }

  queuedPrompts(id: string) {
    let count = 0;
    for (const waiter of this.#waiting) if (waiter.sessionId === id) count++;
    return count;
  }

  prompt(
    id: string,
    deadline: number,
    write: () => Promise<bigint | string>,
    queuedCount: number,
  ): Promise<bigint | string> {
    if (queuedCount + this.queuedPrompts(id) >= ACP_SESSION_QUEUE_LIMIT)
      return Promise.reject(this.refused("operation-busy"));
    return new Promise((resolve, reject) => {
      const remove = () => {
        this.#waiting.delete(waiter);
        clearTimeout(timer);
      };
      const waiter: PromptWaiter = {
        sessionId: id,
        deadline,
        generation: this.generation(id),
        run: () => {
          remove();
          this.#prompts.set(id, null);
          void write().then(resolve, (error: unknown) => {
            if (this.#prompts.get(id) === null) this.#prompts.delete(id);
            this.drain();
            reject(error);
          });
        },
        reject: (error) => {
          remove();
          reject(error);
        },
      };
      const timer = setTimeout(
        () => waiter.reject(this.refused("operation-busy")),
        Math.max(0, deadline - performance.now()),
      );
      this.#waiting.add(waiter);
      this.drain();
    });
  }

  startingReservedPrompt(id: string) {
    this.#prompts.set(id, null);
  }

  startedPrompt(id: string, request: bigint) {
    this.#sessions.get(id)?.currentTools.clear();
    this.#prompts.set(id, request);
  }

  settledPrompt(id: string, request: bigint) {
    if (this.#prompts.get(id) !== request) return;
    this.#prompts.delete(id);
    this.drain();
  }

  confirmedClose(id: string) {
    this.unconfirmedCloses.delete(id);
    this.setPhase(id, "closed");
    this.#prompts.delete(id);
    this.drain();
  }

  drain() {
    for (const waiter of this.#waiting) {
      const { sessionId, generation, deadline } = waiter;
      // A stalled event loop can reach a seat reservation before the timeout callback.
      if (deadline <= performance.now()) waiter.reject(this.refused("operation-busy"));
      else if (this.phase(sessionId) !== "attached" || this.generation(sessionId) !== generation)
        waiter.reject(this.refused("session-unavailable"));
      else if (
        !this.#prompts.has(sessionId) &&
        this.#prompts.size + this.creation.size < ANTIGRAVITY_SHARED_TURN_CAPACITY &&
        !this.creation.hasNative(sessionId)
      )
        waiter.run();
    }
  }

  shutdown() {
    for (const waiter of this.#waiting) waiter.reject(this.refused("session-unavailable"));
    this.unconfirmedCloses.clear();
    this.creation.close();
    this.#prompts.clear();
  }
}

type Command = {
  scope: string | null;
  run(): Promise<void>;
  reject(error: Error): void;
};

/** One wire writer, with independently expiring session queues. */
export class AcpSessionCommandQueue {
  readonly #queue = new Set<Command>();
  #writing = false;

  constructor(private readonly refused: (reason: string) => Error) {}

  count(scope: string | null) {
    let count = 0;
    for (const command of this.#queue) if (command.scope === scope) count++;
    return count;
  }

  run<T>(
    scope: string | null,
    deadline: number,
    operation: () => T | Promise<T>,
    { event, reserved }: { event: boolean; reserved: number },
  ): Promise<T> {
    if (!event && this.count(scope) + reserved >= ACP_SESSION_QUEUE_LIMIT)
      return Promise.reject(this.refused("operation-busy"));
    return new Promise((resolve, reject) => {
      const remove = () => {
        this.#queue.delete(command);
        if (timer) clearTimeout(timer);
      };
      const command: Command = {
        scope,
        run: async () => {
          remove();
          try {
            // The timeout callback can itself be late after an event-loop stall.
            if (performance.now() >= deadline) throw this.refused("operation-busy");
            resolve(await operation());
          } catch (error) {
            reject(error);
          }
        },
        reject: (error) => {
          remove();
          reject(error);
        },
      };
      const timer = Number.isFinite(deadline)
        ? setTimeout(
            () => command.reject(this.refused("operation-busy")),
            Math.max(0, deadline - performance.now()),
          )
        : undefined;
      this.#queue.add(command);
      this.#drain();
    });
  }

  #drain() {
    const next = this.#queue.values().next().value;
    if (this.#writing || !next) return;
    this.#writing = true;
    void next.run().finally(() => {
      this.#writing = false;
      this.#drain();
    });
  }

  shutdown() {
    for (const command of this.#queue) command.reject(this.refused("session-unavailable"));
  }
}
