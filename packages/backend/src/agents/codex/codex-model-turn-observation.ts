import { codexTurnAccountModelRejected } from "./codex-turn-error";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type Completion = { rejected: boolean; succeeded: boolean };
const TURN_HISTORY_LIMIT = 32;

/** Correlate app-server evidence to the exact dispatch and native turn. */
export class CodexModelTurnObservation {
  #completion?: Completion;
  #early = new Map<string, Completion>();
  #overflowed = false;

  constructor(
    readonly block: () => void,
    private readonly confirm?: () => void,
    private readonly revoke?: () => void,
  ) {}

  accept(turnId: string) {
    const early = this.#early.get(turnId);
    this.#early.clear();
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
    if (current.rejected && !prior?.rejected) this.block();
    if (current.succeeded && !prior && !this.#overflowed) this.confirm?.();
    if (prior?.succeeded && !current.succeeded) this.revoke?.();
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

  start(observation: CodexModelTurnObservation | undefined, maintenance = false) {
    if (this.#maintenance) {
      this.#unconfirmedMaintenance = true;
      this.#maintenance = undefined;
    }
    this.#pending = observation;
    this.#pendingStarted = undefined;
    this.#maintenanceAcknowledged = false;
    if (maintenance) this.#maintenance = observation;
  }

  assertMaintenanceSettled() {
    if (this.#maintenance || this.#unconfirmedMaintenance) throw new Error("model-unverified");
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
    this.#remember(started, new CodexModelTurnObservation(observation.block));
    observation.rejectEarly(started);
  }

  accept(observation: CodexModelTurnObservation | undefined, turnId: string) {
    if (!observation || this.#pending !== observation) return;
    const started = this.#pendingStarted;
    this.#maintenance = undefined;
    this.start(undefined);
    this.#remember(turnId, observation);
    if (started === undefined || started === turnId) observation.accept(turnId);
    else observation.rejectEarly(turnId);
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
      if (this.#pending && turn.status === "inProgress" && !this.#accepted.has(turn.id)) {
        if (this.#pendingStarted === undefined) this.#pendingStarted = turn.id;
        else if (this.#pendingStarted !== turn.id) this.#pendingStarted = null;
        this.#bindMaintenance();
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
  }

  observe(turnId: string, completion: Completion) {
    const accepted = this.#accepted.get(turnId);
    if (accepted) accepted.complete(completion);
    else this.#pending?.observeEarly(turnId, completion);
  }
}
