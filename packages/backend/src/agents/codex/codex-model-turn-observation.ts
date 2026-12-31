import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { UnknownManagedCommands } from "../../managed-ledger";
import { codexTurnAccountModelRejected } from "./codex-turn-error";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type Completion = { rejected: boolean; succeeded: boolean };
type TurnAuthorization = {
  accepted: (turnId: string, current: () => boolean) => void;
  confirm: () => void;
  revoke: () => void;
  invalidateBinding: () => void;
};
const TURN_HISTORY_LIMIT = 32;

function turnExecutionCurrent(continuity: { intact: boolean }, targetCurrent?: () => boolean) {
  return () => continuity.intact && (targetCurrent?.() ?? true);
}

/** Correlate app-server evidence to the exact dispatch and native turn. */
export class CodexModelTurnObservation {
  #completion?: Completion;
  #early = new Map<string, Completion>();
  #overflowed = false;
  #targetCurrent?: () => boolean;
  #continuity = { intact: true };

  constructor(
    readonly block: () => void,
    readonly requestId?: string,
    private readonly observeTarget?: () => () => boolean,
    private readonly authorization?: TurnAuthorization,
  ) {}

  dispatched() {
    this.#targetCurrent = this.observeTarget?.();
  }

  get finished() {
    return this.#completion !== undefined;
  }

  sawEarlyCompletion(turnId: string) {
    return this.#early.has(turnId);
  }

  contradict() {
    this.#continuity.intact = false;
    this.#early.clear();
    this.authorization?.revoke();
    this.authorization?.invalidateBinding();
  }

  #current() {
    return this.#continuity.intact && (this.#targetCurrent?.() ?? true);
  }

  accept(turnId: string) {
    const early = this.#early.get(turnId);
    this.#early.clear();
    // The proof can outlive the connection. Keep just the two continuity checks,
    // so the account catalog does not keep the observer and original runner alive.
    this.authorization?.accepted(
      turnId,
      turnExecutionCurrent(this.#continuity, this.#targetCurrent),
    );
    if (early) this.complete({ ...early, succeeded: early.succeeded && !this.#overflowed });
  }

  rejectEarly(turnId: string) {
    const early = this.#early.get(turnId);
    this.#early.clear();
    this.#overflowed = true;
    if (early?.rejected) this.complete({ rejected: true, succeeded: false });
  }

  observeEarly(turnId: string, completion: Completion) {
    const prior = this.#early.get(turnId);
    if (!prior && this.#early.size >= TURN_HISTORY_LIMIT) {
      this.#overflowed = true;
      return;
    }
    this.#early.set(turnId, mergeCompletion(prior, completion));
  }

  complete(completion: Completion) {
    const prior = this.#completion;
    const current = mergeCompletion(prior, completion);
    this.#completion = current;
    if (current.rejected && !prior?.rejected && this.#current()) this.block();
    if (current.succeeded && !prior && !this.#overflowed && this.#current())
      this.authorization?.confirm();
    if (prior?.succeeded && !current.succeeded) this.authorization?.revoke();
  }
}

function mergeCompletion(prior: Completion | undefined, current: Completion): Completion {
  return prior
    ? {
        rejected: prior.rejected || current.rejected,
        succeeded: prior.succeeded && current.succeeded,
      }
    : current;
}

/** Connection-local, bounded history. A late terminal event cannot bind to a newer dispatch. */
export class CodexModelTurns {
  #pending?: CodexModelTurnObservation;
  #pendingStarted?: string | null;
  #accepted = new Map<string, CodexModelTurnObservation>();
  #maintenance?: CodexModelTurnObservation;
  #maintenanceAcknowledged = false;
  #unconfirmedMaintenance = false;
  #active?: { id: string; observation: CodexModelTurnObservation };
  #reportedActive?: string;
  #conflict?: CodexModelTurnObservation;

  start(observation: CodexModelTurnObservation | undefined, maintenance = false) {
    if (this.#maintenance) {
      this.#unconfirmedMaintenance = true;
      this.#maintenance = undefined;
    }
    this.#pending = observation;
    this.#pendingStarted = undefined;
    this.#maintenanceAcknowledged = false;
    if (maintenance) this.#maintenance = observation;
    observation?.dispatched();
  }

  assertMaintenanceSettled() {
    if (this.#maintenance || this.#unconfirmedMaintenance || this.#conflict)
      throw new Error(REMOTE_ERROR_CODES.modelUnverified);
  }

  permitsStop(turnId: unknown, pending: UnknownManagedCommands) {
    return (
      typeof turnId === "string" &&
      this.#reportedActive === turnId &&
      this.#conflict?.requestId !== undefined &&
      pending.length === 1 &&
      pending[0]?.requestId === this.#conflict.requestId &&
      pending[0].evidence?.operation === "send" &&
      pending[0].evidence.executionMode === "codex-managed"
    );
  }

  acceptMaintenance(observation: CodexModelTurnObservation | undefined) {
    if (!observation || this.#maintenance !== observation) return;
    this.#maintenanceAcknowledged = true;
    this.#bindMaintenance();
  }

  #bindMaintenance() {
    if (!this.#maintenance || !this.#maintenanceAcknowledged) return;
    const started = this.#pendingStarted;
    if (started) this.accept(this.#maintenance, started);
    else if (started === null) {
      this.#unconfirmedMaintenance = true;
      this.discard(this.#maintenance);
    }
  }

  discard(observation: CodexModelTurnObservation | undefined) {
    if (!observation || this.#pending !== observation) return;
    const started = this.#pendingStarted;
    this.#maintenance = undefined;
    this.start(undefined);
    if (!started) return;
    // A started turn can carry a denial after a lost RPC acknowledgement. It cannot confirm X.
    observation.rejectEarly(started);
    this.#remember(started, observation);
  }

  accept(observation: CodexModelTurnObservation | undefined, turnId: string) {
    if (!observation || this.#pending !== observation) return false;
    const started = this.#pendingStarted;
    this.#maintenance = undefined;
    this.start(undefined);
    if (started !== undefined && started !== turnId) {
      this.#conflict = observation;
      observation.contradict();
      return false;
    }
    this.#remember(turnId, observation);
    observation.accept(turnId);
    if (!observation.finished) this.#active = { id: turnId, observation };
    return true;
  }

  #remember(turnId: string, observation: CodexModelTurnObservation) {
    this.#accepted.delete(turnId);
    this.#accepted.set(turnId, observation);
    if (this.#accepted.size > TURN_HISTORY_LIMIT) {
      const oldest = this.#accepted.keys().next();
      if (!oldest.done) this.#accepted.delete(oldest.value);
    }
  }

  notification(threadId: string | null, event: unknown) {
    if (
      !threadId ||
      !isObject(event) ||
      (event.method !== "turn/started" && event.method !== "turn/completed")
    )
      return;
    const params = event.params;
    if (!isObject(params) || params.threadId !== threadId || !isObject(params.turn)) return;
    const turn = params.turn;
    if (typeof turn.id !== "string") return;
    if (event.method === "turn/started") {
      if (turn.status !== "inProgress") return;
      if (this.#accepted.has(turn.id) && this.#active?.id !== turn.id) return;
      this.#reportedActive = turn.id;
      if (this.#pending) {
        if (this.#pendingStarted === undefined) this.#pendingStarted = turn.id;
        else if (
          this.#pendingStarted !== null &&
          this.#pendingStarted !== turn.id &&
          !this.#pending.sawEarlyCompletion(this.#pendingStarted)
        )
          this.#pendingStarted = null;
        this.#bindMaintenance();
      } else if (this.#active && this.#active.id !== turn.id) {
        this.#conflict = this.#active.observation;
        this.#conflict.contradict();
        this.#active = undefined;
      }
      return;
    }
    if (turn.status !== "completed" && turn.status !== "failed" && turn.status !== "interrupted")
      return;
    const rejected = codexTurnAccountModelRejected(turn.error);
    this.observe(turn.id, {
      rejected,
      succeeded: !rejected && turn.status === "completed" && turn.error == null,
    });
    if (this.#active?.id === turn.id) this.#active = undefined;
    if (this.#reportedActive === turn.id) {
      this.#reportedActive = undefined;
      this.#conflict = undefined;
    }
  }

  observe(turnId: string, completion: Completion) {
    const accepted = this.#accepted.get(turnId);
    if (accepted) accepted.complete(completion);
    else this.#pending?.observeEarly(turnId, completion);
  }
}
