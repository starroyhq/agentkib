import { nativeEndClock, type EventClock, type TerminalClock } from "../../sessions/event-clock";
import type { LaneObserver } from "../../sessions/lane-observer";
import type { CodexAppServerSession } from "./codex-app-server";
import { codexTurnMeta } from "./codex-turn-end";
import type {
  AppliedCodexEvent,
  ManagedCodexState,
  ServerRequestReply,
} from "./managed-codex-state";

type JsonObject = Record<string, unknown>;
type Owner = LaneObserver | string | true | undefined;
export type AppliedEvent = AppliedCodexEvent & { readonly terminalClock?: TerminalClock };
type VerifiedEnd = {
  current: () => boolean;
  ownerCurrent: () => boolean;
  replyText?: string;
  clock?: TerminalClock;
  startedAtMs?: number;
};
type ClockTime = Pick<EventClock, "atMs" | "precisionMs">;
type TurnSource = {
  id: string;
  threadId: string;
  owner: Owner;
  start?: ClockTime;
  reply?: StartReply;
  outcome?: string;
  clock?: TerminalClock;
  conflict?: boolean;
};
type StartWrite = { threadId: string | null; owner: Owner; priorTurnId: string | undefined };
type StartConfirmation = { turn: unknown; evidence: "start" | "history" };
type StartReply = StartWrite & {
  received: Promise<void>;
  pending: boolean;
  requestId?: string;
  turn?: {
    id: string;
    startedAt: number | null | undefined;
    completedAt: number | null | undefined;
    running: boolean;
    outcome: string | undefined;
  };
  recovered?: boolean;
  conflict?: boolean;
};
type QueuedStart = { add: StartWrite; start?: StartReply };
const MAX_START_EVIDENCE = 128;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clockInput(value: unknown): number | null | undefined {
  return value == null || typeof value === "number" ? value : Number.NaN;
}

function compareClock(left: ClockTime, right: ClockTime) {
  const precision = Math.max(left.precisionMs, right.precisionMs);
  return Math.floor(left.atMs / precision) - Math.floor(right.atMs / precision);
}

function nativeClocksConflict(prior: TerminalClock | undefined, next: TerminalClock) {
  return prior?.source === "native" && next.source === "native" && compareClock(prior, next) !== 0;
}

export class ManagedCodexEventBridge {
  #pending: Promise<void> = Promise.resolve();
  #closed = false;
  #closing?: Promise<void>;
  #streamDirty = false;
  #checkpointTimer?: ReturnType<typeof setTimeout>;
  #source?: TurnSource;
  // Intake can reach the next turn before persistence has published this one.
  #terminalIntake = new Map<string, TurnSource | null>();
  #pendingStart?: StartReply;
  #queuedStarts = new Map<string, QueuedStart>();
  #confirmedStarts = new Map<string, StartReply>();
  #startEvidenceEvicted = false;

  constructor(
    readonly session: CodexAppServerSession,
    readonly state: ManagedCodexState,
    readonly persist: (state: ManagedCodexState, event?: JsonObject) => Promise<void> | void,
    readonly onApplied?: (value: unknown, result: AppliedEvent, state: ManagedCodexState) => void,
    /**
     * Exclude auxiliary threads at intake and recheck before application, since history
     * can confirm the complete message while its preview waits in the queue.
     */
    readonly ignore?: (value: unknown) => boolean,
    readonly terminalOwner: () => Owner = () => true,
  ) {
    session.on("notification", (value: unknown) => this.#enqueue(value));
    session.on("serverRequest", (value: unknown) => this.#enqueue(value));
    session.on("close", () => this.#enqueue({ method: "agentkib/disconnected", params: {} }));
  }

  async snapshot(runtimeBootId: string, controls: boolean): Promise<JsonObject> {
    await this.#pending;
    return this.state.snapshot(runtimeBootId, controls && this.session.connected);
  }

  async settingsSnapshot(runtimeBootId: string) {
    await this.#pending;
    const { settings, revision } = this.state.snapshot(runtimeBootId, false);
    return {
      settings,
      revisionEvidence: {
        revision,
        settingsRevisionFloor: this.state.mutationRevision,
        runtimeBootId,
      },
    };
  }

  async acceptVerifiedCompletion(
    threadId: string,
    turn: JsonObject,
    current: () => boolean,
    evidence: Pick<VerifiedEnd, "replyText" | "clock" | "startedAtMs">,
  ) {
    this.#enqueue(
      { method: "turn/completed", params: { threadId, turn } },
      {
        current: () =>
          this.session.connected &&
          this.state.nativeId === threadId &&
          this.state.turnId === turn.id &&
          current(),
        ownerCurrent: current,
        ...evidence,
      },
    );
    await this.#pending;
  }

  async flush(): Promise<void> {
    this.#cancelCheckpoint();
    this.#queue(async () => {
      if (this.#streamDirty) await this.#persist();
    });
    await this.#pending;
  }

  close(): Promise<void> {
    return (this.#closing ??= this.#close());
  }

  async #close(): Promise<void> {
    this.#closed = true;
    await this.flush();
    await this.session.close();
  }

  #reply(reply: ServerRequestReply): void {
    if (!this.session.connected) return;
    try {
      if ("error" in reply)
        this.session.respondError(reply.id, reply.error.code, reply.error.message);
      else this.session.respond(reply.id, reply.result);
    } catch {
      // A closed connection drops its pending requests; the close itself is handled below.
    }
  }

  requestTurnStart(
    method: "turn/start" | "thread/queue/start",
    params: unknown,
    beforeDispatch: (() => void) | undefined,
    timeoutMs?: number,
  ) {
    return this.withTurnStartEvidence(
      (recordWrite) =>
        this.session.request(
          method,
          params,
          () => {
            beforeDispatch?.();
            recordWrite();
          },
          timeoutMs,
        ),
      (result) => (isObject(result) ? { turn: result.turn, evidence: "start" } : undefined),
    );
  }

  /** Track explicit start and possible automatic start at their respective writes. */
  async withTurnStartEvidence<Result>(
    dispatch: (recordWrite: () => void, recordAdd: () => void) => Promise<Result>,
    confirmedTurn: (result: Result) => StartConfirmation | undefined,
    requestId?: string,
  ) {
    let finishReply!: () => void;
    const received = new Promise<void>((resolve) => {
      finishReply = resolve;
    });
    let queued: QueuedStart | undefined;
    let reply: StartReply | undefined;
    try {
      const result = await dispatch(
        () => {
          reply = this.#pendingStart = {
            ...this.#startWrite(),
            received,
            pending: true,
            requestId,
          };
          if (queued) queued.start = reply;
        },
        () => {
          if (requestId) {
            queued = { add: this.#startWrite() };
            this.#rememberStart(this.#queuedStarts, requestId, queued);
          }
        },
      );
      const confirmed = confirmedTurn(result);
      const turn = confirmed?.turn;
      if (isObject(turn) && typeof turn.id === "string") {
        if (confirmed?.evidence === "history" && requestId && queued?.add.threadId)
          this.recoverQueuedStart(requestId, queued.add.threadId, turn);
        else if (reply) {
          this.#confirmStart(reply, turn, turn.id, false);
          if (requestId) this.#queuedStarts.delete(requestId);
        }
      }
      return result;
    } finally {
      if (reply) reply.pending = false;
      if (this.#pendingStart === reply) this.#pendingStart = undefined;
      finishReply();
    }
  }

  /** Same-request recovery may run on a later scheduler tick or a replacement runner. */
  recoverQueuedStart(requestId: string, threadId: string, turn?: JsonObject) {
    const queued = this.#queuedStarts.get(requestId);
    this.#queuedStarts.delete(requestId);
    if (!turn || typeof turn.id !== "string") return;
    const add = queued?.add;
    const confirmed = this.#confirmedStarts.get(turn.id);
    const previous =
      confirmed?.requestId === requestId && confirmed.threadId === threadId ? confirmed : undefined;
    const reply = queued?.start ??
      previous ?? {
        threadId,
        owner: add?.owner,
        priorTurnId: add?.priorTurnId,
        received: Promise.resolve(),
        pending: false,
        requestId,
      };
    // A matching request proves execution. Only the original candidate writes
    // can prove which assignment was in force when the native turn began.
    reply.conflict ||= add
      ? add.threadId !== threadId || reply.threadId !== threadId || add.owner !== reply.owner
      : !previous;
    this.#confirmStart(reply, turn, turn.id, true);
  }

  #confirmStart(reply: StartReply, turn: JsonObject, id: string, recovered: boolean) {
    const source = this.#terminalIntake.get(id) ?? this.#source;
    const matching = source?.id === id && source.threadId === reply.threadId;
    if (!matching && this.state.hasClosedTurn(id)) return;
    const previous = this.#confirmedStarts.get(id);
    if (previous && previous !== reply) {
      previous.conflict = true;
      reply.conflict = true;
    }
    const status = codexTurnMeta(turn)?.outcome;
    const outcome = status === "aborted" ? "cancelled" : status;
    const startedAt = clockInput(turn.startedAt);
    const completedAt = clockInput(turn.completedAt);
    const prior = reply.turn;
    if (
      prior &&
      (prior.id !== id ||
        (prior.startedAt != null && startedAt != null && prior.startedAt !== startedAt) ||
        (prior.completedAt != null && completedAt != null && prior.completedAt !== completedAt) ||
        (prior.outcome && outcome && prior.outcome !== outcome))
    )
      reply.conflict = true;
    reply.turn = {
      id,
      startedAt: prior?.startedAt ?? startedAt,
      completedAt: prior?.completedAt ?? completedAt,
      running: turn.status === "inProgress" && (prior?.running ?? true),
      outcome: prior?.outcome ?? outcome,
    };
    reply.recovered = recovered;
    this.#rememberStart(this.#confirmedStarts, id, reply);
    if (matching) source.reply = reply;
  }

  #rememberStart<T>(entries: Map<string, T>, id: string, entry: T) {
    entries.set(id, entry);
    if (entries.size > MAX_START_EVIDENCE) {
      entries.delete(entries.keys().next().value!);
      // Without an exact witness, an evicted attempt may still be the source
      // of a late notification. Clock qualification can safely fail closed.
      this.#startEvidenceEvicted = true;
    }
  }

  #hasAmbiguousStart(source: TurnSource) {
    for (const { add, start } of this.#queuedStarts.values()) {
      if (
        add.threadId === source.threadId &&
        add.priorTurnId !== source.id &&
        (add.owner !== source.owner || (start && start.owner !== source.owner))
      )
        return true;
    }
    return this.#startEvidenceEvicted;
  }

  #startWrite(): StartWrite {
    return {
      threadId: this.state.nativeId,
      owner: this.terminalOwner(),
      priorTurnId: this.#source?.id ?? this.state.turnId ?? this.state.lastTurnId ?? undefined,
    };
  }

  observeStartedTurn(
    turn: { id?: unknown; status?: unknown; startedAt?: unknown },
    revision = this.state.revision,
  ) {
    const { id, status, startedAt } = turn;
    if (typeof id !== "string" || status !== "inProgress" || this.state.hasClosedTurn(id)) return;
    const threadId = this.state.nativeId;
    if (this.state.turnId === id) {
      const source = this.#source;
      if (
        source?.id === id &&
        source.threadId === threadId &&
        source.owner === this.terminalOwner()
      )
        this.#recordStart(source, startedAt);
      return;
    }
    if (
      this.state.turnId !== null ||
      this.state.status !== "idle" ||
      this.state.lastTurnId === id ||
      this.state.revision !== revision
    )
      return;
    this.state.acceptStartedTurn(id, revision);
    if (threadId) this.#start(threadId, id, startedAt);
  }

  #start(threadId: string, id: string, startedAt: unknown) {
    const ending = this.#terminalIntake.get(id);
    if (ending !== undefined) {
      if (ending?.threadId === threadId && ending.owner === this.terminalOwner())
        this.#recordStart(ending, startedAt);
      return;
    }
    if (this.state.hasClosedTurn(id)) return;
    const source = this.#source;
    if (source && source.id === id && source.threadId === threadId) {
      if (source.owner === this.terminalOwner()) this.#recordStart(source, startedAt);
      return;
    }
    const next: TurnSource = { id, threadId, owner: this.terminalOwner() };
    this.#recordStart(next, startedAt);
    // A command can be in flight while the Worker is reassigned. Keep the
    // request associated and compare its original owner after its turn is known.
    next.reply = this.#matchingStartReply(next);
    // An automatic start can arrive before the add response, or while its
    // result is still unknown. Do not wait for a future scheduler read.
    if (!next.reply && this.#hasAmbiguousStart(next)) next.conflict = true;
    this.#source = next;
  }

  #recordStart(source: TurnSource, startedAt: unknown, precisionMs: 1 | 1000 = 1000) {
    if (startedAt == null) return;
    if (typeof startedAt !== "number" || !Number.isFinite(startedAt) || startedAt < 0) {
      source.conflict = true;
      return;
    }
    const next = { atMs: startedAt * precisionMs, precisionMs };
    if (source.start && compareClock(source.start, next) !== 0) source.conflict = true;
    else if (!source.start || next.precisionMs < source.start.precisionMs) source.start = next;
  }

  /** Mark a native terminal at intake even when the resume page supplied the active turn.
   * Its late start must not replace the next turn's source. */
  #capture(value: unknown, verified?: VerifiedEnd) {
    if (!isObject(value) || !isObject(value.params)) return;
    const { threadId, turn } = value.params;
    if (
      typeof threadId !== "string" ||
      threadId !== this.state.nativeId ||
      !isObject(turn) ||
      typeof turn.id !== "string"
    )
      return;
    const id = turn.id;
    if (value.method === "turn/started") this.#start(threadId, id, turn.startedAt);
    if (value.method !== "turn/completed") return;
    const ending = this.#terminalIntake.get(id);
    if (ending === undefined && this.state.hasClosedTurn(id)) return;
    const source = ending === undefined && this.#source?.id === id ? this.#source : ending;
    const ownsIntake = !verified && ending === undefined && (!!source || this.state.turnId === id);
    if (ownsIntake) this.#terminalIntake.set(id, source ?? null);
    if (!source) return ownsIntake ? { id, ownsIntake, evidence: undefined } : undefined;
    const status = codexTurnMeta(turn)?.outcome;
    const outcome = status === "aborted" ? "cancelled" : status;
    const record = () => {
      if (verified) this.#recordStart(source, verified.startedAtMs, 1);
      else this.#recordStart(source, turn.startedAt);
      this.#recordEnd(source, turn, outcome, verified);
    };
    // Rollout reads can be invalidated while a newer notification waits in the queue.
    if (!verified) record();
    return {
      id,
      ownsIntake,
      evidence: {
        source,
        record,
        read: (activeTurn: string | null) =>
          activeTurn === source.id &&
          !source.conflict &&
          !this.#closed &&
          (!verified || verified.ownerCurrent()) &&
          this.session.connected &&
          this.state.nativeId === threadId &&
          this.state.turnId === null &&
          this.state.lastTurnId === source.id &&
          this.state.lastTurnOutcome === status &&
          source.owner === this.terminalOwner() &&
          (source.reply?.turn?.id === source.id || !this.#hasAmbiguousStart(source)) &&
          (!source.start || (source.clock && compareClock(source.start, source.clock) <= 0))
            ? source.clock
            : undefined,
      },
    };
  }

  #recordEnd(
    source: TurnSource,
    turn: JsonObject,
    outcome: string | undefined,
    verified?: VerifiedEnd,
  ) {
    if (!outcome || !source.owner || source.owner !== this.terminalOwner()) {
      source.conflict = true;
      return;
    }
    // Only a live transition with an assignment captured at start can supply
    // an observation. A history read without a clock has lost its evidence.
    let clock: TerminalClock | undefined;
    if (verified) clock = verified.clock;
    else if (Number.isSafeInteger(turn.completedAt))
      clock = nativeEndClock(source.id, outcome, turn.completedAt, turn.startedAt, "seconds");
    else if (turn.completedAt == null && typeof source.owner === "string") {
      const atMs = Date.now();
      if (
        turn.startedAt == null ||
        (typeof turn.startedAt === "number" && turn.startedAt >= 0 && turn.startedAt <= atMs / 1000)
      )
        clock = { turnId: source.id, outcome, source: "observed", atMs, precisionMs: 1 };
    }
    if (source.outcome && source.outcome !== outcome) source.conflict = true;
    source.outcome = outcome;
    if (!clock || clock.turnId !== source.id || clock.outcome !== outcome) {
      source.conflict = true;
      return;
    }
    if (nativeClocksConflict(source.clock, clock)) source.conflict = true;
    if (!source.clock || clock.source === "native") source.clock = clock;
  }

  #applyStartConfirmation(source: TurnSource, reply: StartReply) {
    const turn = reply.turn;
    if (turn?.id !== source.id || reply.owner !== source.owner || reply.conflict) {
      source.conflict = true;
      return;
    }
    this.#recordStart(source, turn.startedAt);
    if (!reply.recovered || turn.running) return;
    if (turn.outcome !== source.outcome) source.conflict = true;
    if (turn.completedAt == null) return;
    const clock = nativeEndClock(
      source.id,
      turn.outcome ?? "",
      turn.completedAt,
      turn.startedAt,
      "seconds",
    );
    if (!clock || nativeClocksConflict(source.clock, clock)) source.conflict = true;
  }

  #matchingStartReply(source: TurnSource) {
    const confirmed = this.#confirmedStarts.get(source.id);
    if (confirmed?.threadId === source.threadId) return confirmed;
    const pending = this.#pendingStart;
    if (pending?.threadId === source.threadId && pending.priorTurnId !== source.id) return pending;
  }

  #enqueue(value: unknown, verified?: VerifiedEnd): void {
    if (this.#closed || this.ignore?.(value)) return;
    const terminal = this.#capture(value, verified);
    this.#queue(async () => {
      if (this.ignore?.(value) || (verified && (this.#closed || !verified.current()))) {
        if (terminal?.ownsIntake) this.#terminalIntake.delete(terminal.id);
        return;
      }
      const activeTurn = this.state.turnId;
      const evidence = terminal?.evidence;
      if (verified) evidence?.record();
      const result = this.state.apply(value);
      if (result.reply) this.#reply(result.reply);
      if (result.changed) {
        const method = isObject(value) ? value.method : null;
        if (
          !result.event &&
          (method === "item/agentMessage/delta" || method === "item/plan/delta")
        ) {
          // Stream text is an ephemeral preview. Publish immediately, but checkpoint at most
          // every 250 ms instead of rewriting the growing record for every token. All durable
          // events, control boundaries, explicit flushes and shutdown still persist immediately.
          this.#streamDirty = true;
          this.#scheduleCheckpoint();
        } else {
          await this.#persist(result.event);
        }
        const observed = verified?.replyText
          ? { ...result, turnReply: verified.replyText }
          : result;
        // The reply and terminal can reach the same stdout read. Settle the
        // clock against the originating request before delivering the terminal.
        const reply = evidence?.source.reply;
        if (evidence && reply) {
          // Quota and other non-success terminals must reach the control plane
          // even while the RPC is pending. Only a usable success clock can wait.
          if (
            reply.pending &&
            evidence.source.outcome === "completed" &&
            evidence.source.clock &&
            !evidence.source.conflict
          )
            await reply.received;
          this.#applyStartConfirmation(evidence.source, evidence.source.reply ?? reply);
        }
        this.onApplied?.(
          value,
          evidence
            ? {
                ...observed,
                get terminalClock() {
                  return evidence.read(activeTurn);
                },
              }
            : observed,
          this.state,
        );
      }
      if (terminal) {
        const closed = this.state.hasClosedTurn(terminal.id);
        if (closed || terminal.ownsIntake) this.#terminalIntake.delete(terminal.id);
        if (closed) {
          this.#confirmedStarts.delete(terminal.id);
          if (this.#source === evidence?.source) this.#source = undefined;
        }
      }
    });
  }

  #scheduleCheckpoint(): void {
    if (this.#checkpointTimer) return;
    this.#checkpointTimer = setTimeout(() => {
      this.#checkpointTimer = undefined;
      this.#queue(async () => {
        if (this.#streamDirty) await this.#persist();
      });
    }, 250);
    this.#checkpointTimer.unref?.();
  }

  #cancelCheckpoint(): void {
    if (this.#checkpointTimer) clearTimeout(this.#checkpointTimer);
    this.#checkpointTimer = undefined;
  }

  async #persist(event?: JsonObject): Promise<void> {
    this.#cancelCheckpoint();
    await this.persist(this.state, event);
    this.#streamDirty = false;
  }

  #queue(work: () => Promise<void>): void {
    this.#pending = this.#pending.then(work);
    this.#pending = this.#pending.catch(async () => {
      this.#cancelCheckpoint();
      this.#streamDirty = false;
      this.#source = undefined;
      this.#terminalIntake.clear();
      this.state.fail("invalid-codex-event");
      try {
        await this.persist(this.state);
      } catch {
        // A stale ledger is never overwritten while recording a failed bridge.
      }
    });
  }
}
