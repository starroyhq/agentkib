import { randomUUID } from "node:crypto";
import type { LeadTurnOrigin } from "../../lead-turn-origin";
import type { LeadRegistry } from "../../orchestration-registry";
import type { OrchestrationService } from "../../orchestration-service";
import { preserveWorkerOutcome } from "../../orchestration-tool-results";
import { nativeEndClock, terminalOwnerKey, type TerminalClock } from "../../sessions/event-clock";
import type { DshBridge } from "./dsh-bridge";

/**
 * DeepSeek Harness sessions as a Project Agent's workers (docs/agents/project-agent.md): how one
 * starts, and how its turns are reported. Everything goes through AgentKib's DSH bridge, which
 * talks to the AgentKib plugin inside the DSH that has the session.
 */

/** What a worker needs of the DSH bridge (`DshBridge`). */
export type DshLaneBridge = {
  create(value: Record<string, unknown>): Promise<Record<string, unknown>>;
  request(value: Record<string, unknown>): Promise<unknown>;
  live(id: string, controls: boolean): Record<string, unknown>;
};

export type DshEndedTurn = {
  turnId: string;
  outcome: string;
  startedAt: string | null;
  endedAt: string | null;
};

/** DSH presets a worker may run in: the one it is moved to, and the stricter read-only. */
const WORKER_PRESET = "workspace-write";
const WORKER_PRESETS = new Set([WORKER_PRESET, "read-only"]);

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Starts a DSH session for a worker. A new DSH session runs in the preset the user made DSH's
 * default, which may run every tool without asking; before anything is sent the worker is moved
 * to DSH's workspace-write preset (writes in the workspace, asks for anything wider). When that
 * cannot be confirmed the session stays an ordinary one and the answer is a refusal naming it.
 */
export async function createDshWorker(
  bridge: DshLaneBridge,
  value: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const created = await bridge.create(value);
  if (created.accepted !== true || typeof created.sessionId !== "string") return created;
  const sessionId = created.sessionId;
  const refused = {
    ...created,
    accepted: false,
    controlOutcome: "not-dispatched",
    reason: "dsh-worker-preset-unavailable",
  };
  // The session's settings as the settings dialog reads them; `current.policyId` is its preset.
  const settings = async () => {
    const state = await bridge.request({
      operation: "settings-state",
      sessionId,
      experimentalEnabled: true,
    });
    return isObject(state) ? state : {};
  };
  const presetOf = (state: Record<string, unknown>) =>
    isObject(state.current) && typeof state.current.policyId === "string"
      ? state.current.policyId
      : null;
  try {
    const state = await settings();
    const current = presetOf(state);
    if (current && WORKER_PRESETS.has(current)) return created;
    const offered = Array.isArray(state.policies) ? state.policies : [];
    if (!offered.some((option) => isObject(option) && option.id === WORKER_PRESET)) return refused;
    const live = bridge.live(sessionId, true);
    const changed = await bridge.request({
      operation: "settings",
      sessionId,
      requestId: randomUUID(),
      deviceId: value.deviceId,
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      policyId: WORKER_PRESET,
    });
    if (!isObject(changed) || changed.accepted !== true) return refused;
    // DSH runs the change as its own `/permission` command; read back what it applied.
    return presetOf(await settings()) === WORKER_PRESET ? created : refused;
  } catch {
    return refused;
  }
}

export type DshLaneWatchOptions = {
  endedTurns(sessionId: string): Promise<DshEndedTurn[]>;
  turnEnded(
    sessionId: string,
    turnId: string,
    outcome: string,
    durationMs: number | null,
    clock?: TerminalClock,
  ): Promise<void>;
  waiting(sessionId: string, turnId: string | null, status: string): Promise<void>;
  taskStarts?: ReturnType<typeof dshTaskStarts>;
  /** DSH may publish the idle state before the turn's end is in its history. */
  retryMs?: number;
  retries?: number;
} & ({ ownerKey(sessionId: string): string | undefined } | { isLane(sessionId: string): boolean });

export function dshTaskStarts(
  bridge: Pick<DshBridge, "events" | "nativeId" | "request">,
  registry: () => LeadRegistry | undefined,
  notify?: (sessionId: string, requestId: string, turnId?: string) => void,
) {
  const pending = (id: string) => {
    let requests: string[] = [];
    preserveWorkerOutcome(() => {
      const current = registry();
      const owner = current?.leadOfLane(id);
      if (current && owner)
        requests = current.pendingWorkerTaskRequestIds(owner.lead.sessionId, owner.lane.id);
    });
    return requests;
  };
  return {
    pending,
    async read(
      id: string,
      current?: () => boolean,
    ): Promise<Array<{ requestId: string; turnId?: string }>> {
      const requests = new Set(pending(id));
      const nativeId = bridge.nativeId(id);
      if (!requests.size || !nativeId) return [];
      const queue = await bridge.request({ operation: "queue-list", sessionId: id });
      if (isObject(queue) && Array.isArray(queue.data))
        for (const item of queue.data)
          if (isObject(item) && typeof item.clientUserMessageId === "string")
            requests.delete(item.clientUserMessageId);
      if (!requests.size || current?.() === false) return [];
      const { events } = await bridge.events(nativeId, null, 100);
      // Processed user records carry the native rpcId. An inbox entry does not.
      const starts = new Map<string, string | undefined>();
      for (const { kind, worker_report_request_id: requestId, turn_id } of events) {
        if (kind !== "user-message" || !requestId || !requests.has(requestId)) continue;
        const turnId = turn_id ?? undefined;
        if (!starts.has(requestId)) starts.set(requestId, turnId);
        else if (starts.get(requestId) !== turnId) starts.set(requestId, undefined);
      }
      return [...starts].map(([requestId, turnId]) => ({ requestId, turnId }));
    },
    notify,
  };
}

/** DSH has no history alias or supplied reply. Keep the receipt and resident arguments untouched. */
export function watchDshLanes(
  bridge: Pick<DshBridge, "events" | "nativeId" | "request" | "endedTurns">,
  orchestration: () => OrchestrationService | undefined,
  notify?: Parameters<typeof dshTaskStarts>[2],
) {
  const registry = () => orchestration()?.registry;
  return new DshLaneWatch({
    taskStarts: dshTaskStarts(bridge, registry, notify),
    ownerKey: (id) => {
      const nativeId = bridge.nativeId(id);
      const owner = registry()?.leadOfLane(id);
      if (nativeId && owner?.lane.agent === "deepseek-harness" && owner.lane.sessionId === id)
        return JSON.stringify([nativeId, terminalOwnerKey(owner)]);
    },
    endedTurns: (id) => bridge.endedTurns(id),
    turnEnded: async (id, turnId, outcome, durationMs, clock) => {
      const args = [id, turnId, outcome, durationMs] as const;
      return clock
        ? orchestration()?.laneTurnEnded(...args, undefined, undefined, undefined, undefined, clock)
        : orchestration()?.laneTurnEnded(...args);
    },
    waiting: async (...args) => orchestration()?.laneWaiting(...args),
  });
}

// DshBridge encodes native milliseconds with toISOString. Reject ambiguous or normalized dates.
function dshTime(value: string | null) {
  if (value === null) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value ? time : Number.NaN;
}

/** A boolean membership check alone cannot attest the assignment for a native clock. */
type LaneOwner = string | true;

/**
 * Reports a DSH worker's turns from the session states the bridge publishes: a turn ended when
 * the state moves off it, and the turn's outcome and length come from DSH's history. A state
 * that waits for the person is reported at once. A turn that ended while DSH was offline is left
 * to the orchestration's catch-up, which reads the same history later.
 */
export class DshLaneWatch {
  #last = new Map<string, { status: string; turnId: string | null; owner?: LaneOwner }>();
  #timers = new Set<ReturnType<typeof setTimeout>>();
  #taskReads = new Map<string, { dirty?: LaneOwner; done: Promise<void> }>();
  #closed = false;

  constructor(private readonly options: DshLaneWatchOptions) {}

  #owner(sessionId: string): LaneOwner | undefined {
    if (this.#closed) return;
    return preserveWorkerOutcome<LaneOwner | undefined>(() => {
      if ("ownerKey" in this.options) return this.options.ownerKey(sessionId);
      if (this.options.isLane(sessionId)) return true;
    });
  }

  observeTasks(sessionId: string, domains: unknown): void {
    if (Array.isArray(domains) && (domains.includes("history") || domains.includes("queue")))
      void this.#readTaskStarts(sessionId, true);
  }

  #readTaskStarts(
    sessionId: string,
    invalidated = false,
    expected?: LaneOwner,
  ): Promise<void> | undefined {
    const tasks = this.options.taskStarts;
    if (this.#closed || !tasks?.pending(sessionId).length) return;
    const owner = expected ?? this.#owner(sessionId);
    if (!owner) return;
    const active = this.#taskReads.get(sessionId);
    if (active) {
      if (invalidated) active.dirty = owner;
      return invalidated
        ? active.done
        : active.done.then(() => this.#readTaskStarts(sessionId, true, owner));
    }
    const read: { dirty?: LaneOwner; done: Promise<void> } = {
      done: Promise.resolve()
        .then(async () => {
          const current = () => this.#owner(sessionId) === owner;
          if (!current()) return;
          const started = await tasks.read(sessionId, current).catch(() => []);
          for (const { requestId, turnId } of started)
            if (current()) tasks.notify?.(sessionId, requestId, turnId);
        })
        .finally(() => {
          this.#taskReads.delete(sessionId);
          if (read.dirty) void this.#readTaskStarts(sessionId, true, read.dirty);
        }),
    };
    this.#taskReads.set(sessionId, read);
    return read.done;
  }

  observe(sessionId: string, live: Record<string, unknown>): void {
    if (this.#closed) return;
    const status = typeof live.status === "string" ? live.status : "";
    const turnId = typeof live.turnId === "string" ? live.turnId : null;
    const before = this.#last.get(sessionId);
    // Idle sessions need no memory; any other state is compared with the next one.
    if (turnId || status !== "idle") {
      const owner = turnId && turnId !== before?.turnId ? this.#owner(sessionId) : before?.owner;
      this.#last.set(sessionId, { status, turnId, owner });
    } else this.#last.delete(sessionId);
    if (before?.turnId && before.owner && before.turnId !== turnId)
      this.#ended(sessionId, before.turnId, before.owner, 0);
    // `waiting` finds out itself whether the session is a worker, as it does for Codex.
    if (
      (status === "awaiting-approval" || status === "waiting-input") &&
      (before?.status !== status || before.turnId !== turnId)
    )
      void this.options.waiting(sessionId, turnId, status).catch(() => undefined);
  }

  #ended(sessionId: string, turnId: string, owner: LaneOwner, attempt: number): void {
    if (this.#owner(sessionId) !== owner) return;
    void this.options
      .endedTurns(sessionId)
      // A read failure leaves the exact turn unverified, just like a delayed history write.
      .catch(() => [])
      .then(async (turns) => {
        if (this.#owner(sessionId) !== owner) return;
        const matches = turns.filter((item) => item.turnId === turnId);
        const turn = matches[0];
        if (!turn) {
          if (attempt < (this.options.retries ?? 2)) {
            const timer = setTimeout(() => {
              this.#timers.delete(timer);
              this.#ended(sessionId, turnId, owner, attempt + 1);
            }, this.options.retryMs ?? 2_000);
            timer.unref?.();
            this.#timers.add(timer);
          }
          return;
        }
        const { outcome, startedAt, endedAt } = turn;
        if (!outcome || matches.some((item) => item.outcome !== outcome)) return;
        const agree = matches.every(
          (item) => item.startedAt === startedAt && item.endedAt === endedAt,
        );
        const started = agree ? dshTime(startedAt) : null;
        const ended = agree ? dshTime(endedAt) : null;
        const durationMs =
          started !== null && ended !== null && ended >= started ? ended - started : null;
        const clock =
          owner === true
            ? undefined
            : nativeEndClock(turnId, outcome, ended, started, "milliseconds");
        // A short turn can end before DSH publishes its history invalidation.
        await this.#readTaskStarts(sessionId, false, owner)?.catch(() => undefined);
        if (this.#owner(sessionId) !== owner) return;
        const args = [sessionId, turnId, outcome, durationMs] as const;
        return clock ? this.options.turnEnded(...args, clock) : this.options.turnEnded(...args);
      })
      .catch(() => undefined);
  }

  close(): void {
    this.#closed = true;
    for (const timer of this.#timers) clearTimeout(timer);
    this.#timers.clear();
    this.#last.clear();
  }
}

export type DshLeadWatchOptions = {
  isLead(sessionId: string): boolean;
  /** Where the turn came from, from DSH's history; null while that is not known yet. */
  turnOrigin(sessionId: string, turnId: string): Promise<LeadTurnOrigin | null>;
  /** The person wrote to it in DSH's own window. */
  userSpoke(sessionId: string): void;
  /** DSH started the turn by itself: it counts, and past the limit it stops. */
  ownTurn(sessionId: string, turnId: string): Promise<void>;
  /** The opening message may reach DSH's history a moment after the turn's start. */
  retryMs?: number;
  retries?: number;
};

/**
 * Follows a DSH Project Agent's turns from the session states the bridge publishes, as
 * `DshLaneWatch` follows a worker's: each new turn is looked up in DSH's history once. A turn the
 * person opened in DSH's own window restarts the count of turns without them, as a message sent in
 * AgentKib does; one DSH started by itself counts (`LeadTurnOrigin`).
 */
export class DshLeadWatch {
  #last = new Map<string, string>();
  #timers = new Set<ReturnType<typeof setTimeout>>();
  #closed = false;

  constructor(private readonly options: DshLeadWatchOptions) {}

  observe(sessionId: string, live: Record<string, unknown>): void {
    if (this.#closed) return;
    try {
      if (!this.options.isLead(sessionId)) {
        this.#last.delete(sessionId);
        return;
      }
    } catch {
      return;
    }
    const turnId = typeof live.turnId === "string" ? live.turnId : null;
    // The last turn is kept while idle, so that it is looked up once.
    if (!turnId || this.#last.get(sessionId) === turnId) return;
    this.#last.set(sessionId, turnId);
    this.#classify(sessionId, turnId, 0);
  }

  #classify(sessionId: string, turnId: string, attempt: number): void {
    void this.options
      .turnOrigin(sessionId, turnId)
      .then((origin) => {
        if (this.#closed) return;
        if (origin === null) {
          if (attempt < (this.options.retries ?? 3)) {
            const timer = setTimeout(() => {
              this.#timers.delete(timer);
              this.#classify(sessionId, turnId, attempt + 1);
            }, this.options.retryMs ?? 1_000);
            timer.unref?.();
            this.#timers.add(timer);
          }
          return;
        }
        if (origin === "person") this.options.userSpoke(sessionId);
        else if (origin === "self") return this.options.ownTurn(sessionId, turnId);
      })
      .catch(() => undefined);
  }

  close(): void {
    this.#closed = true;
    for (const timer of this.#timers) clearTimeout(timer);
    this.#timers.clear();
    this.#last.clear();
  }
}
