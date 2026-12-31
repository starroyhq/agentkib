import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { UnknownManagedCommands } from "../../managed-ledger";
import type {
  CodexAccountModelCatalog,
  CodexTurnAccountWitness,
} from "./codex-account-model-access";
import type { CodexNativeModelSettings } from "./codex-model-settings";
import type { ManagedRecord } from "./managed-records";
import { codexTurnRefusalEvidence } from "./codex-turn-error";
import {
  accumulateTurnEvidence,
  emptyTurnEvidence,
  projectTurnAttribution,
  type TurnDispatchFacts,
  type TurnClient,
  type TurnEvidence,
  type TurnReport,
} from "./codex-turn-attribution";
import { CodexTurnOccupancy, type CodexOccupancyPage } from "./codex-turn-occupancy";
import { CodexControlError } from "./control-reasons";

type JsonObject = Record<string, unknown>;
type Authorization = {
  accepted: (turnId: string, current: () => boolean) => void;
  confirm: () => void;
  revoke: () => void;
  invalidateBinding: () => void;
};
const TURN_HISTORY_LIMIT = 32;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function turnClient(turn: JsonObject): TurnClient {
  const clients = new Set<string>();
  for (const item of Array.isArray(turn.items) ? turn.items : []) {
    if (isObject(item) && item.type === "userMessage" && typeof item.clientId === "string")
      clients.add(item.clientId);
  }
  return [...clients];
}

function executionCurrent(continuity: { intact: boolean }, target: () => boolean) {
  return () => continuity.intact && target();
}

class DispatchedTurn {
  readonly refusalBasis = {};
  readonly candidates = new Map<string, TurnEvidence>();
  readonly foreign = new Map<string, TurnEvidence>();
  readonly refusalAt = new Map<string, boolean>();
  readonly continuity = { intact: true };
  acknowledgment: TurnDispatchFacts["acknowledgment"];
  deliveryConfirmed = false;
  relationIntact = true;
  overflowed = false;
  adopted?: string;
  lastRefusal?: "pending" | "denied";
  success = false;
  bound = false;
  rpcFinished = false;
  finishedAt?: string;
  readonly account: CodexTurnAccountWitness;

  constructor(
    readonly observation: CodexModelTurnObservation,
    readonly excluded: Set<string>,
    public completeCut: boolean,
    public exclusive: boolean,
    readonly maintenance: boolean,
    readonly target: { execution?: () => boolean; refusal: () => boolean },
  ) {
    this.account = observation.captureAccount(
      () => this.deliveryConfirmed && this.relationIntact && target.execution?.() === true,
    );
  }

  get requestId() {
    return this.observation.requestId;
  }

  report(report: TurnReport) {
    if (this.excluded.has(report.id)) return;
    // Once the accepted round ended, an unrelated raw report cannot change its
    // provenance. Further evidence on that exact round can still change D and X.
    if (
      this.finishedAt &&
      this.finishedAt !== report.id &&
      (report.kind === "error" || !report.client.includes(this.requestId))
    )
      return;
    let row = this.candidates.get(report.id);
    if (!row) {
      const previous = this.foreign.get(report.id);
      const clients = report.kind === "error" ? [] : report.client;
      const own = clients.includes(this.requestId);
      if (!own && (previous || clients.length)) {
        // A proved foreign start does not compete with a named ACK, but it
        // rules out this writer's one-opening inference when no ACK exists.
        if (report.kind === "started" || previous?.started) this.exclusive = false;
        const foreign = previous ?? emptyTurnEvidence(report.id);
        this.#accumulate(foreign, report);
        this.foreign.set(report.id, foreign);
        if (this.foreign.size > TURN_HISTORY_LIMIT) {
          const oldest = this.foreign.keys().next();
          if (!oldest.done) {
            this.foreign.delete(oldest.value);
            this.refusalAt.delete(oldest.value);
          }
          this.completeCut = false;
        }
        return;
      }
      if (this.candidates.size >= TURN_HISTORY_LIMIT) {
        this.overflowed = true;
        if (!own) return;
        const replaceable = [...this.candidates.values()].find(
          ({ clients }) => !clients.has(this.requestId),
        );
        if (!replaceable) return;
        this.candidates.delete(replaceable.id);
        this.refusalAt.delete(replaceable.id);
      }
      row = previous ?? emptyTurnEvidence(report.id);
      this.foreign.delete(report.id);
      this.candidates.set(report.id, row);
    }
    this.#accumulate(row, report);
    if (report.kind === "terminal" && this.adopted === report.id) this.finishedAt = report.id;
  }

  #accumulate(row: TurnEvidence, report: TurnReport) {
    accumulateTurnEvidence(row, report);
    // Take the model sample at the actual rejection, including a split final error.
    if (report.kind !== "started" && report.refusal === 1 && !this.refusalAt.has(row.id))
      this.refusalAt.set(row.id, this.target.refusal());
  }

  acknowledge(turn: JsonObject, sequence: number) {
    if (this.acknowledgment || typeof turn.id !== "string" || !turn.id) return;
    const foreign = this.foreign.get(turn.id);
    if (foreign) this.candidates.set(turn.id, foreign);
    this.acknowledgment = { id: turn.id, client: turnClient(turn), sequence };
    this.rpcFinished = true;
    this.deliveryConfirmed = this.flush().kind === "acknowledged";
  }

  revokeExecution() {
    if (!this.continuity.intact) return;
    this.continuity.intact = false;
    this.observation.authorization?.revoke();
    this.observation.authorization?.invalidateBinding();
    this.success = false;
  }

  #refuse(state?: "pending" | "denied") {
    if (this.lastRefusal === state) return;
    this.lastRefusal = state;
    this.observation.refusal(this.refusalBasis, state);
  }

  flush() {
    const { relation, associated, refusal, denial, freeze } = projectTurnAttribution(
      this,
      this.refusalAt,
      this.rpcFinished,
    );
    if (freeze || (this.lastRefusal === "denied" && !denial)) this.observation.freeze();
    this.#refuse(denial);

    if (
      relation.kind === "conflict" ||
      (this.adopted && (!("id" in relation) || this.adopted !== relation.id))
    ) {
      this.relationIntact = false;
      this.revokeExecution();
      return relation;
    }
    if (relation.kind !== "acknowledged") return relation;

    const authorization = this.observation.authorization;
    const current =
      this.target.execution && executionCurrent(this.continuity, this.target.execution);
    if (!this.adopted) {
      this.adopted = relation.id;
      if (associated?.terminal) this.finishedAt = relation.id;
      if (current?.()) {
        authorization?.accepted(relation.id, current);
        this.bound = true;
      }
    }
    if (associated?.executionRefuted || refusal > 0) {
      if (this.success) authorization?.revoke();
      this.success = false;
    } else if (this.bound && !this.success && associated?.succeeded && current?.()) {
      authorization?.confirm();
      this.success = true;
    }
    return relation;
  }
}

export class CodexModelTurnObservation {
  constructor(
    readonly requestId: string,
    readonly captureTarget: () => { execution?: () => boolean; refusal: () => boolean },
    readonly authorization: Authorization | undefined,
    readonly freeze: () => void,
    readonly captureAccount: (executionCurrent?: () => boolean) => CodexTurnAccountWitness,
    readonly refusal: (basis: object, state?: "pending" | "denied") => void,
  ) {}
}

/** Accepts one stream of raw evidence and owns the physical opening-step relationships. */
export class CodexModelTurns {
  #occupancy = new CodexTurnOccupancy();
  #pending?: DispatchedTurn;
  #unresolved = new Map<string, DispatchedTurn>();
  #accepted = new Map<string, DispatchedTurn>();
  #arrival = 0;
  #reportedActive?: string;
  #unconfirmedDispatch?: DispatchedTurn;
  #unconfirmedMaintenance = false;
  #maintenanceAcknowledged = false;
  #affiliationTruncated = false;
  #retentionBlocked = false;
  #exclusiveWriter = false;

  configureUnnumberedDelivery(exclusiveWriter: boolean) {
    this.#exclusiveWriter = exclusiveWriter;
  }

  start(
    observation: CodexModelTurnObservation | undefined,
    maintenance = false,
    exclusiveStep = false,
  ) {
    if (this.#pending) {
      this.#pending.revokeExecution();
      if (this.#pending.maintenance) this.#unconfirmedMaintenance = true;
    }
    this.#maintenanceAcknowledged = false;
    this.#pending = undefined;
    if (!observation) return;
    // A later opening on this same writer invalidates only the old inference
    // that depended on a single opening. Exact old customer evidence still works.
    for (const prior of this.#unresolved.values()) {
      if (!prior.exclusive) continue;
      prior.exclusive = false;
      prior.flush();
    }
    const target = observation.captureTarget();
    this.#pending = new DispatchedTurn(
      observation,
      new Set(this.#occupancy.closedIds),
      !this.#occupancy.truncated && !this.#affiliationTruncated,
      this.#exclusiveWriter &&
        exclusiveStep &&
        this.#occupancy.settled &&
        !this.#occupancy.openIds.size,
      maintenance,
      target,
    );
  }

  turnOwnershipSettled() {
    return (
      this.#occupancy.settled &&
      !this.#pending &&
      !this.#unconfirmedMaintenance &&
      !this.#retentionBlocked
    );
  }

  isTurnPosition(turnId: string | null) {
    return (
      this.turnOwnershipSettled() &&
      (turnId === null
        ? this.#occupancy.openIds.size === 0
        : this.#occupancy.isOpen(turnId) && this.#accepted.get(turnId)?.relationIntact !== false)
    );
  }

  assertTurnPosition(turnId: string | null) {
    if (turnId === null && this.#occupancy.openIds.size)
      throw new CodexControlError(REMOTE_ERROR_CODES.sessionBusy);
    if (!this.isTurnPosition(turnId))
      throw new CodexControlError(REMOTE_ERROR_CODES.modelUnverified);
  }

  captureTurnPosition(turnId: string | null) {
    this.assertTurnPosition(turnId);
    const revision = this.#occupancy.revision;
    return () => {
      if (this.#occupancy.revision !== revision)
        throw new CodexControlError(REMOTE_ERROR_CODES.modelUnverified);
      this.assertTurnPosition(turnId);
    };
  }

  captureTurnOwnership(turnId: string | null | undefined) {
    if (!turnId) throw new CodexControlError(REMOTE_ERROR_CODES.modelUnverified);
    this.assertTurnPosition(turnId);
    const revision = this.#occupancy.revision;
    const dispatch = this.#accepted.get(turnId);
    // The expected stop may clear occupancy. A contradiction about the same
    // dispatch must still revoke the compound action after that stop.
    return () =>
      this.turnOwnershipSettled() &&
      this.#occupancy.revision === revision &&
      dispatch?.relationIntact !== false;
  }

  turnAccount(turnId: string | null | undefined) {
    const dispatch = turnId ? this.#accepted.get(turnId) : undefined;
    return dispatch?.relationIntact ? dispatch.account : undefined;
  }

  beginHistory() {
    return this.#occupancy.beginPage();
  }

  captureHistory() {
    const watermark = this.beginHistory();
    return (page: CodexOccupancyPage) => this.observeHistoryTurns(page, watermark);
  }

  observeHistoryTurns(page: CodexOccupancyPage, watermark?: number) {
    const result = this.#occupancy.observe(page, watermark);
    for (const turnId of result.closedTurns) {
      if (this.#reportedActive === turnId) this.#reportedActive = undefined;
    }
    if (!this.#occupancy.settled) this.#revokeActiveExecution();
    return result;
  }

  hostCallbacks(observation: CodexModelTurnObservation) {
    return {
      beforeTurnStart: (exclusive: boolean) => this.start(observation, false, exclusive),
      observeTurnReply: (value: unknown) => this.observeReply(observation, value),
      confirmTurn: (turn: JsonObject) =>
        this.accept(observation, turn, turn.status === "inProgress"),
      discardTurn: () => this.discard(observation),
    };
  }

  settleTurn(turnId: string) {
    this.#occupancy.complete(turnId);
    if (this.#reportedActive === turnId) this.#reportedActive = undefined;
    if (!this.#occupancy.openIds.size) this.#unconfirmedDispatch = undefined;
  }

  #revokeActiveExecution() {
    for (const turn of this.#occupancy.openIds) this.#accepted.get(turn)?.revokeExecution();
    this.#pending?.revokeExecution();
  }

  #startTurn(turnId: string) {
    if (this.#occupancy.start(turnId)) {
      if (!this.#occupancy.settled) this.#revokeActiveExecution();
    }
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
    if (!this.#pending?.maintenance || this.#pending.observation !== observation) return;
    this.#maintenanceAcknowledged = true;
    this.#bindMaintenance();
  }

  #bindMaintenance() {
    const pending = this.#pending;
    if (!pending?.maintenance || !this.#maintenanceAcknowledged) return;
    const started = [...pending.candidates.values()].filter(({ started }) => started);
    if (started.length === 1) this.accept(pending.observation, { id: started[0]!.id });
    else if (started.length > 1) {
      this.#unconfirmedMaintenance = true;
      this.discard(pending.observation);
    }
  }

  discard(observation: CodexModelTurnObservation | undefined) {
    const pending = this.#pending;
    if (!pending || pending.observation !== observation) return;
    this.#pending = undefined;
    pending.rpcFinished = true;
    pending.revokeExecution();
    pending.flush();
    this.#remember(this.#unresolved, pending.requestId, pending);
  }

  observeReply(observation: CodexModelTurnObservation | undefined, value: unknown) {
    const pending = this.#pending;
    if (
      !pending ||
      pending.observation !== observation ||
      !isObject(value) ||
      !isObject(value.turn)
    )
      return;
    const turn = value.turn;
    if (
      typeof turn.id !== "string" ||
      !turn.id ||
      !["inProgress", "completed", "failed", "interrupted"].includes(String(turn.status))
    )
      return;
    pending.acknowledge(turn, ++this.#arrival);
    if (turn.status === "inProgress" && !pending.candidates.get(turn.id)?.terminal)
      this.#startTurn(turn.id);
  }

  accept(observation: CodexModelTurnObservation | undefined, turn: JsonObject, running = true) {
    const pending = this.#pending;
    if (!pending || pending.observation !== observation || typeof turn.id !== "string")
      return false;
    const id = turn.id;
    this.#pending = undefined;
    // Some ACKs report a completed row, while standard turn/start replies are in progress.
    // The ACK confirms W separately; a terminal notification supplies execution evidence.
    pending.acknowledge(turn, ++this.#arrival);
    if (!pending.deliveryConfirmed) {
      this.#unconfirmedDispatch = pending;
      pending.revokeExecution();
      if (running && !pending.candidates.get(id)?.terminal) this.#startTurn(id);
      this.#remember(this.#unresolved, pending.requestId, pending);
      return false;
    }
    this.#remember(this.#accepted, id, pending);
    if (running && !pending.candidates.get(id)?.terminal) this.#startTurn(id);
    else this.settleTurn(id);
    return true;
  }

  #remember(map: Map<string, DispatchedTurn>, key: string, turn: DispatchedTurn) {
    map.delete(key);
    map.set(key, turn);
    if (map.size <= TURN_HISTORY_LIMIT) return;
    for (const [oldest, evidence] of map) {
      if (
        evidence === turn ||
        evidence.lastRefusal ||
        !evidence.adopted ||
        this.#occupancy.isOpen(evidence.adopted)
      )
        continue;
      map.delete(oldest);
      this.#affiliationTruncated = true;
      return;
    }
    // Still-referenced evidence cannot be reclaimed. Fail closed for new ambiguous writes.
    this.#affiliationTruncated = true;
    this.#retentionBlocked = true;
  }

  notification(threadId: string | null, event: unknown) {
    if (
      !threadId ||
      !isObject(event) ||
      !isObject(event.params) ||
      event.params.threadId !== threadId
    )
      return;
    const params = event.params;
    if (event.method === "error") {
      if (params.willRetry !== false || typeof params.turnId !== "string") return;
      const refusal = codexTurnRefusalEvidence(params.error);
      if (refusal) this.#report({ kind: "error", id: params.turnId, refusal });
      return;
    }
    if (!isObject(params.turn) || typeof params.turn.id !== "string" || !params.turn.id) return;
    const turn = params.turn;
    const id = String(turn.id);
    if (event.method === "turn/started" && turn.status === "inProgress") {
      const client = turnClient(turn);
      if (!this.#occupancy.isClosed(id)) {
        this.#reportedActive = id;
        this.#startTurn(id);
      }
      this.#report({ kind: "started", id, client, sequence: ++this.#arrival });
      this.#bindMaintenance();
    } else if (
      event.method === "turn/completed" &&
      ["completed", "failed", "interrupted"].includes(String(turn.status))
    ) {
      this.#report({
        kind: "terminal",
        id,
        client: turnClient(turn),
        succeeded: turn.status === "completed" && turn.error == null,
        failureWithoutReason: turn.status === "failed" && turn.error == null,
        refusal: codexTurnRefusalEvidence(turn.error),
      });
      this.settleTurn(id);
    }
  }

  #report(report: TurnReport) {
    const owner = this.#accepted.get(report.id);
    const stagedOwner = this.#pending?.acknowledgment?.id === report.id ? this.#pending : undefined;
    if (owner) {
      owner.report(report);
      owner.flush();
    }
    for (const unresolved of this.#unresolved.values()) {
      if (unresolved === owner) continue;
      if (
        !unresolved.candidates.has(report.id) &&
        !unresolved.foreign.has(report.id) &&
        (owner || stagedOwner || this.#occupancy.isClosed(report.id))
      )
        continue;
      // A final error can precede the first report that identifies its owner.
      // Capture its original model here, without giving an unowned error a scope.
      unresolved.report(report);
      unresolved.flush();
    }
    if (report.kind !== "error") {
      for (const accepted of this.#accepted.values()) {
        if (accepted !== owner && report.client.includes(accepted.requestId)) {
          accepted.report(report);
          accepted.flush();
        }
      }
    }
    const pending = this.#pending;
    if (!pending) return;
    if (
      (owner && owner !== pending) ||
      (this.#occupancy.isClosed(report.id) && !pending.candidates.has(report.id))
    )
      pending.excluded.add(report.id);
    pending.report(report);
    pending.flush();
  }
}

export function observeCodexTurnAuthorization(
  requestId: string,
  settings: CodexNativeModelSettings,
  permit: Awaited<ReturnType<CodexAccountModelCatalog["prepareDispatch"]>>,
  invalidate: (change: () => boolean) => void,
  target?: ManagedRecord,
) {
  return new CodexModelTurnObservation(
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
    (basis, state) => invalidate(() => permit.refusal(basis, state)),
  );
}
