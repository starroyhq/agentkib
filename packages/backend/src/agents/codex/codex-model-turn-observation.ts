import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { UnknownManagedCommands } from "../../managed-ledger";
import type {
  CodexAccountModelCatalog,
  CodexTurnAccountWitness,
} from "./codex-account-model-access";
import type { CodexNativeModelSettings } from "./codex-model-settings";
import type { ManagedRecord } from "./managed-records";
import { codexTurnAccountModelRejected } from "./codex-turn-error";
import { CodexControlError } from "./control-reasons";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function observedTurnClient(turn: Record<string, unknown>) {
  const clients = new Set<string>();
  for (const item of Array.isArray(turn.items) ? turn.items : []) {
    if (isObject(item) && item.type === "userMessage" && typeof item.clientId === "string")
      clients.add(item.clientId);
  }
  return clients.size > 1 ? null : clients.values().next().value;
}

type Completion = { rejected: boolean; succeeded: boolean };
type TerminalEvidence = Completion & { modelCurrent: boolean };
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
  #completion?: TerminalEvidence;
  #early = new Map<string, TerminalEvidence>();
  #overflowed = false;
  #targetCurrent?: () => boolean;
  #refusalCurrent?: () => boolean;
  #continuity = { intact: true };
  accountWitness?: CodexTurnAccountWitness;

  constructor(
    readonly block: () => void,
    readonly requestId: string,
    private readonly observeTarget: () => { execution?: () => boolean; refusal: () => boolean },
    private readonly authorization: TurnAuthorization | undefined,
    private readonly uncertain: () => void,
    private readonly captureAccount: () => CodexTurnAccountWitness,
  ) {}

  dispatched() {
    const { execution, refusal } = this.observeTarget();
    this.#targetCurrent = execution;
    this.#refusalCurrent = refusal;
    this.accountWitness = this.captureAccount();
  }

  get finished() {
    return this.#completion !== undefined;
  }

  sawEarlyCompletion(turnId: string) {
    return this.#early.has(turnId);
  }

  contradict() {
    this.#early.clear();
    this.invalidateExecution();
  }

  invalidateExecution() {
    this.#continuity.intact = false;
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
    if (early?.rejected) this.complete({ ...early, succeeded: false });
  }

  observeEarly(turnId: string, completion: Completion) {
    const prior = this.#early.get(turnId);
    if (!prior && this.#early.size >= TURN_HISTORY_LIMIT) {
      this.#overflowed = true;
      return;
    }
    this.#early.set(turnId, {
      ...mergeCompletion(prior, completion),
      modelCurrent: prior?.modelCurrent ?? this.#modelCurrent(),
    });
  }

  #modelCurrent() {
    return this.#refusalCurrent?.() === true;
  }

  complete(completion: Completion & { modelCurrent?: boolean }) {
    const prior = this.#completion;
    const current = {
      ...mergeCompletion(prior, completion),
      // Later terminal reports still refer to the original completed round.
      modelCurrent: prior?.modelCurrent ?? completion.modelCurrent ?? this.#modelCurrent(),
    };
    this.#completion = current;
    // The caller has correlated the terminal to this dispatch. A conflict about
    // the active turn invalidates execution proof, not the original refusal scope.
    if (current.rejected && !prior?.rejected) {
      if (current.modelCurrent) this.block();
      else this.uncertain();
    }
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
  #pendingClientMatched = false;
  #foreignPendingTurns = new Set<string>();
  #accepted = new Map<string, CodexModelTurnObservation>();
  #maintenance?: CodexModelTurnObservation;
  #maintenanceAcknowledged = false;
  #unconfirmedMaintenance = false;
  #openTurns = new Set<string>();
  #turnAccounts = new Map<string, CodexTurnAccountWitness>();
  #writerAccount?: CodexTurnAccountWitness;
  #closedTurns = new Set<string>();
  #closedHistoryTruncated = false;
  #reportedActive?: string;
  #unconfirmedDispatch?: CodexModelTurnObservation;
  #ambiguous = false;
  #overflowed = false;
  #positionRevision = 0;

  start(observation: CodexModelTurnObservation | undefined, maintenance = false) {
    if (this.#maintenance) {
      this.#unconfirmedMaintenance = true;
      this.#maintenance = undefined;
    }
    this.#pending = observation;
    this.#pendingStarted = undefined;
    this.#pendingClientMatched = false;
    this.#foreignPendingTurns.clear();
    this.#maintenanceAcknowledged = false;
    if (maintenance) this.#maintenance = observation;
    observation?.dispatched();
  }

  turnOwnershipSettled() {
    return !this.#ambiguous && !this.#overflowed && !this.#pending && !this.#unconfirmedMaintenance;
  }

  isTurnPosition(turnId: string | null) {
    return (
      this.turnOwnershipSettled() &&
      (turnId === null ? this.#openTurns.size === 0 : this.#openTurns.has(turnId))
    );
  }

  assertTurnPosition(turnId: string | null) {
    if (!this.isTurnPosition(turnId))
      throw new CodexControlError(REMOTE_ERROR_CODES.modelUnverified);
  }

  captureTurnPosition(turnId: string | null) {
    this.assertTurnPosition(turnId);
    const revision = this.#positionRevision;
    return () => {
      if (this.#positionRevision !== revision)
        throw new CodexControlError(REMOTE_ERROR_CODES.modelUnverified);
      this.assertTurnPosition(turnId);
    };
  }

  captureTurnOwnership(turnId: string | null | undefined) {
    if (!turnId) throw new CodexControlError(REMOTE_ERROR_CODES.modelUnverified);
    this.assertTurnPosition(turnId);
    const revision = this.#positionRevision;
    // A compound interrupt expects this exact turn to end. Another start or conflict
    // invalidates the action even if the new turn has also ended by the time we resume.
    return () => this.turnOwnershipSettled() && this.#positionRevision === revision;
  }

  turnAccount(turnId: string | null | undefined) {
    return turnId ? this.#turnAccounts.get(turnId) : undefined;
  }

  observeHistoryTurns(turns: unknown, currentTurn?: string | null) {
    for (const row of Array.isArray(turns) ? turns : []) {
      if (!isObject(row) || row.status !== "inProgress") continue;
      if (typeof row.id !== "string" || !row.id) this.#overflowed = true;
      else if (!this.#closedTurns.has(row.id)) this.#markStarted(row.id);
    }
    if (currentTurn && !this.#closedTurns.has(currentTurn)) this.#markStarted(currentTurn);
  }

  observeHostedTurnHistory() {
    const revision = this.#positionRevision;
    return (turn: Record<string, unknown>) => {
      if (turn.status !== "inProgress" || typeof turn.id !== "string" || !turn.id) return false;
      if (this.#closedTurns.has(turn.id)) return false;
      // A read contributes its exact occupancy even after a newer native event, but
      // only an unchanged position can use that read to move the live cursor.
      const current = this.#positionRevision === revision;
      this.#markStarted(turn.id);
      return current && this.isTurnPosition(turn.id);
    };
  }

  settleTurn(turnId: string) {
    this.#openTurns.delete(turnId);
    this.#turnAccounts.delete(turnId);
    this.#closedTurns.add(turnId);
    if (this.#closedTurns.size > TURN_HISTORY_LIMIT) {
      const oldest = this.#closedTurns.keys().next();
      if (!oldest.done) this.#closedTurns.delete(oldest.value);
      this.#closedHistoryTruncated = true;
    }
    if (this.#reportedActive === turnId) this.#reportedActive = undefined;
    // A terminal event only retires its own candidate. In particular, completion of the
    // newer, visible turn cannot settle an earlier turn whose end was never observed.
    if (this.#openTurns.size === 0) {
      this.#ambiguous = false;
      this.#unconfirmedDispatch = undefined;
    }
  }

  #markAmbiguous() {
    if (this.#ambiguous) return;
    this.#ambiguous = true;
    this.#positionRevision++;
    for (const id of this.#openTurns) this.#accepted.get(id)?.invalidateExecution();
  }

  #markStarted(turnId: string, account?: CodexTurnAccountWitness) {
    if (this.#openTurns.has(turnId)) return;
    if (this.#openTurns.size) this.#markAmbiguous();
    if (this.#openTurns.size >= TURN_HISTORY_LIMIT) {
      this.#overflowed = true;
      return;
    }
    this.#openTurns.add(turnId);
    if (account) this.#turnAccounts.set(turnId, account);
    this.#positionRevision++;
  }

  permitsStop(turnId: unknown, pending: UnknownManagedCommands) {
    return (
      typeof turnId === "string" &&
      this.#reportedActive === turnId &&
      this.#unconfirmedDispatch?.requestId !== undefined &&
      pending.length === 1 &&
      pending[0]?.requestId === this.#unconfirmedDispatch.requestId &&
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
    // With no RPC acknowledgment, an unrecognized ID after eviction does not
    // distinguish a new turn from a replay of a forgotten one.
    const identified = this.#pendingClientMatched || !this.#closedHistoryTruncated;
    this.#maintenance = undefined;
    this.start(undefined);
    if (!started || !identified) return;
    // A started turn can carry a denial after a lost RPC acknowledgement. It cannot confirm X.
    observation.rejectEarly(started);
    this.#remember(started, observation);
  }

  accept(observation: CodexModelTurnObservation | undefined, turnId: string, running = true) {
    if (!observation || this.#pending !== observation) return false;
    const started = this.#pendingStarted;
    const maintenance = this.#maintenance === observation;
    const ownsAcknowledgedTurn = !this.#foreignPendingTurns.has(turnId);
    this.#maintenance = undefined;
    this.start(undefined);
    if (
      !ownsAcknowledgedTurn ||
      (started !== undefined && started !== turnId) ||
      this.#ambiguous ||
      this.#overflowed
    ) {
      this.#markAmbiguous();
      this.#unconfirmedDispatch = observation;
      if (running && !observation.sawEarlyCompletion(turnId)) this.#markStarted(turnId);
      observation.contradict();
      return false;
    }
    if (!maintenance) this.#writerAccount = observation.accountWitness;
    this.#remember(turnId, observation);
    observation.accept(turnId);
    if (running && !observation.finished) {
      this.#closedTurns.delete(turnId);
      this.#markStarted(turnId, observation.accountWitness);
    } else this.settleTurn(turnId);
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
      if (this.#closedTurns.has(turn.id)) return;
      const client = observedTurnClient(turn);
      const pending = this.#pending;
      const ownPending = pending && (client === undefined || client === pending.requestId);
      this.#reportedActive = turn.id;
      const account = pending
        ? ownPending
          ? pending.accountWitness
          : undefined
        : this.#writerAccount;
      this.#markStarted(turn.id, account);
      if (pending && !ownPending) this.#observeForeignClient(turn.id);
      else if (pending && !this.#foreignPendingTurns.has(turn.id)) {
        if (this.#pendingStarted === undefined) {
          this.#pendingStarted = turn.id;
          this.#pendingClientMatched = client !== undefined;
        } else if (this.#pendingStarted === turn.id && client !== undefined) {
          this.#pendingClientMatched = true;
        } else if (
          this.#pendingStarted !== null &&
          this.#pendingStarted !== turn.id &&
          !pending.sawEarlyCompletion(this.#pendingStarted)
        )
          this.#pendingStarted = null;
        this.#bindMaintenance();
      }
      return;
    }
    if (turn.status !== "completed" && turn.status !== "failed" && turn.status !== "interrupted")
      return;
    const client = observedTurnClient(turn);
    if (
      this.#pending &&
      client !== undefined &&
      !this.#accepted.has(turn.id) &&
      !this.#closedTurns.has(turn.id)
    ) {
      if (client !== this.#pending.requestId) this.#observeForeignClient(turn.id);
      else if (this.#pendingStarted === turn.id) this.#pendingClientMatched = true;
    }
    const rejected = codexTurnAccountModelRejected(turn.error);
    this.observe(turn.id, {
      rejected,
      succeeded: !rejected && turn.status === "completed" && turn.error == null,
    });
    this.settleTurn(turn.id);
  }

  #observeForeignClient(turnId: string) {
    if (!this.#foreignPendingTurns.has(turnId)) {
      if (this.#foreignPendingTurns.size < TURN_HISTORY_LIMIT)
        this.#foreignPendingTurns.add(turnId);
      else this.#overflowed = true;
    }
    if (this.#pendingStarted === turnId) this.#pendingStarted = null;
  }

  observe(turnId: string, completion: Completion) {
    const accepted = this.#accepted.get(turnId);
    if (accepted) accepted.complete(completion);
    else if (!this.#closedTurns.has(turnId) && !this.#foreignPendingTurns.has(turnId))
      this.#pending?.observeEarly(turnId, completion);
  }
}

export function observeCodexTurnAuthorization(
  requestId: string,
  settings: CodexNativeModelSettings,
  permit: Awaited<ReturnType<CodexAccountModelCatalog["prepareDispatch"]>>,
  invalidate: (block: () => boolean) => void,
  target?: ManagedRecord,
) {
  return new CodexModelTurnObservation(
    () => invalidate(permit.block),
    requestId,
    () => ({
      execution: target && settings.observeExecution(target),
      refusal: settings.observeModel(permit.model),
    }),
    target && {
      accepted: permit.acceptTurn,
      confirm: permit.confirm,
      revoke: permit.revoke,
      invalidateBinding: permit.invalidateBinding,
    },
    () => invalidate(permit.invalidateRefusalSource),
    permit.accountWitness,
  );
}
