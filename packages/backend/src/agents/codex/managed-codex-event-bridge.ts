import { nativeEndClock, type TerminalClock } from "../../sessions/event-clock";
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
};
type TurnSource = {
  id: string;
  threadId: string;
  owner: Owner;
  startedAt: unknown;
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
  turn?: JsonObject;
  recovered?: boolean;
  ownerConflict?: boolean;
};

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nativeClocksConflict(prior: TerminalClock | undefined, next: TerminalClock) {
  if (prior?.source !== "native" || next.source !== "native") return false;
  const precision = Math.max(prior.precisionMs, next.precisionMs);
  return Math.floor(prior.atMs / precision) !== Math.floor(next.atMs / precision);
}

export class ManagedCodexEventBridge {
  #pending: Promise<void> = Promise.resolve();
  #closed = false;
  #closing?: Promise<void>;
  #streamDirty = false;
  #checkpointTimer?: ReturnType<typeof setTimeout>;
  #source?: TurnSource;
  // Intake can reach the next turn before persistence has published this one.
  #terminalIntake = new Map<string, TurnSource>();
  #startReply?: StartReply;
  #queueAdd?: StartWrite;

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
    replyText?: string,
    clock?: TerminalClock,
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
        replyText,
        clock,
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
  ) {
    let finishReply!: () => void;
    const received = new Promise<void>((resolve) => {
      finishReply = resolve;
    });
    let add: StartWrite | undefined;
    let reply: StartReply | undefined;
    try {
      const result = await dispatch(
        () => {
          reply = this.#startReply = { ...this.#startWrite(), received, pending: true };
        },
        () => {
          add = this.#queueAdd = this.#startWrite();
        },
      );
      const confirmed = confirmedTurn(result);
      const turn = confirmed?.turn;
      if (isObject(turn) && typeof turn.id === "string") {
        if (!reply && add && confirmed?.evidence === "history")
          reply = this.#startReply = { ...add, received, pending: false };
        if (reply) {
          reply.turn = turn;
          reply.recovered = confirmed?.evidence === "history";
          // A matching request proves execution, but cannot identify which
          // write caused the turn if the assignment changed between writes.
          reply.ownerConflict =
            reply.recovered &&
            (!add || add.threadId !== reply.threadId || add.owner !== reply.owner);
          const source = this.#terminalIntake.get(turn.id) ?? this.#source;
          if (source?.id === turn.id && source.threadId === reply.threadId) source.reply ??= reply;
        }
      }
      return result;
    } finally {
      if (reply) reply.pending = false;
      if (add && this.#queueAdd === add) this.#queueAdd = undefined;
      finishReply();
    }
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
    if (ending) {
      if (ending.threadId === threadId && ending.owner === this.terminalOwner())
        this.#recordStart(ending, startedAt);
      return;
    }
    if (this.state.hasClosedTurn(id)) return;
    const source = this.#source;
    if (source && source.id === id && source.threadId === threadId) {
      if (source.owner === this.terminalOwner()) this.#recordStart(source, startedAt);
      return;
    }
    const next: TurnSource = { id, threadId, startedAt, owner: this.terminalOwner() };
    // A command can be in flight while the Worker is reassigned. Keep the
    // request associated and compare its original owner after its turn is known.
    next.reply = this.#matchingStartReply(next);
    const add = this.#queueAdd;
    // Automatic start may arrive before add returns. Do not wait on the add
    // here: the subsequent start preflight needs the event queue to drain.
    if (
      !next.reply &&
      add?.threadId === threadId &&
      add.priorTurnId !== id &&
      add.owner !== next.owner
    )
      next.conflict = true;
    this.#source = next;
  }

  #recordStart(source: TurnSource, startedAt: unknown) {
    if (startedAt == null) return;
    if (source.startedAt == null) source.startedAt = startedAt;
    else if (source.startedAt !== startedAt) source.conflict = true;
  }

  /** Capture at intake, before a queued write can outlive the assignment. All
   * pending terminals for this turn share the conflict flag until notification. */
  #capture(value: unknown, verified?: VerifiedEnd) {
    if (!isObject(value) || !isObject(value.params)) return;
    const { threadId, turn } = value.params;
    if (typeof threadId !== "string" || !isObject(turn) || typeof turn.id !== "string") return;
    if (value.method === "turn/started" && threadId === this.state.nativeId)
      this.#start(threadId, turn.id, turn.startedAt);
    if (value.method !== "turn/completed") return;
    const ending = this.#terminalIntake.get(turn.id);
    const source = ending ?? this.#source;
    if (
      !source ||
      threadId !== source.threadId ||
      turn.id !== source.id ||
      (!ending && this.state.hasClosedTurn(turn.id))
    )
      return;
    // A verified history read is checked again on apply. Only native notifications
    // can retire a turn for intake before this queued check executes.
    const ownsIntake = !verified && !ending;
    if (ownsIntake) this.#terminalIntake.set(source.id, source);
    const status = codexTurnMeta(turn)?.outcome;
    const outcome = status === "aborted" ? "cancelled" : status;
    this.#recordStart(source, turn.startedAt);
    this.#recordEnd(source, turn, outcome, verified);
    return {
      source,
      ownsIntake,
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
        (source.startedAt == null ||
          (typeof source.startedAt === "number" &&
            source.startedAt >= 0 &&
            source.clock &&
            Math.floor(source.startedAt) <= Math.floor(source.clock.atMs / 1000)))
          ? source.clock
          : undefined,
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
    if (turn?.id !== source.id || reply.owner !== source.owner || reply.ownerConflict) {
      source.conflict = true;
      return;
    }
    this.#recordStart(source, turn.startedAt);
    if (!reply.recovered || turn.status === "inProgress") return;
    const status = codexTurnMeta(turn)?.outcome;
    const outcome = status === "aborted" ? "cancelled" : status;
    if (outcome !== source.outcome) source.conflict = true;
    if (turn.completedAt == null) return;
    const clock = nativeEndClock(
      source.id,
      outcome ?? "",
      turn.completedAt,
      turn.startedAt,
      "seconds",
    );
    if (!clock || nativeClocksConflict(source.clock, clock)) source.conflict = true;
  }

  #matchingStartReply(source: TurnSource) {
    const reply = this.#startReply;
    if (
      reply?.threadId === source.threadId &&
      (reply.turn?.id === source.id || (reply.pending && reply.priorTurnId !== source.id))
    )
      return reply;
  }

  #enqueue(value: unknown, verified?: VerifiedEnd): void {
    if (this.#closed || this.ignore?.(value)) return;
    const terminal = this.#capture(value, verified);
    this.#queue(async () => {
      if (this.ignore?.(value) || (verified && (this.#closed || !verified.current()))) {
        if (terminal?.ownsIntake) this.#terminalIntake.delete(terminal.source.id);
        return;
      }
      const activeTurn = this.state.turnId;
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
        const reply = terminal?.source.reply;
        if (terminal && reply) {
          // Quota and other non-success terminals must reach the control plane
          // even while the RPC is pending. Only a usable success clock can wait.
          if (
            reply.pending &&
            terminal.source.outcome === "completed" &&
            terminal.source.clock &&
            !terminal.source.conflict
          )
            await reply.received;
          this.#applyStartConfirmation(terminal.source, reply);
        }
        this.onApplied?.(
          value,
          terminal
            ? {
                ...observed,
                get terminalClock() {
                  return terminal.read(activeTurn);
                },
              }
            : observed,
          this.state,
        );
      }
      if (terminal) {
        const closed = this.state.hasClosedTurn(terminal.source.id);
        if (closed || terminal.ownsIntake) this.#terminalIntake.delete(terminal.source.id);
        if (closed && this.#source === terminal.source) this.#source = undefined;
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
