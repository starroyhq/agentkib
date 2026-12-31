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
  inferredTurnRefusal,
  reduceTurnAttribution,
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
  readonly refusalAt = new Map<string, boolean>();
  readonly continuity = { intact: true };
  acknowledgment?: { id: string; client: TurnClient };
  overflowed = false;
  adopted?: string;
  lastRefusal?: "pending" | "denied";
  success = false;
  bound = false;
  rpcFinished = false;
  finishedAt?: string;

  constructor(
    readonly observation: CodexModelTurnObservation,
    readonly excluded: Set<string>,
    readonly completeCut: boolean,
    readonly exclusive: boolean,
    readonly maintenance: boolean,
    readonly account: CodexTurnAccountWitness,
    readonly target: { execution?: () => boolean; refusal: () => boolean },
  ) {}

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
      if (this.candidates.size >= TURN_HISTORY_LIMIT) {
        this.overflowed = true;
        return;
      }
      row = emptyTurnEvidence(report.id);
      this.candidates.set(report.id, row);
    }
    accumulateTurnEvidence(row, report);
    // Take the model sample at the actual rejection, including a split final error.
    if (report.kind !== "started" && report.refusal & 1 && !this.refusalAt.has(row.id))
      this.refusalAt.set(row.id, this.target.refusal());
    if (report.kind === "terminal" && this.adopted === report.id) this.finishedAt = report.id;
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
    const relation = reduceTurnAttribution(this);
    const associated = "id" in relation ? this.candidates.get(relation.id) : undefined;
    const contestRelevant =
      !this.acknowledgment ||
      !this.acknowledgment.client.length ||
      this.acknowledgment.client.includes(this.requestId);
    const candidate = (turn: TurnEvidence) =>
      !this.excluded.has(turn.id) &&
      (!this.acknowledgment || this.acknowledgment.id === turn.id) &&
      (!turn.clients.size || turn.clients.has(this.requestId)) &&
      contestRelevant;
    let pendingRefusal = false;
    let unassigned = false;
    for (const turn of this.candidates.values()) {
      if (
        !candidate(turn) ||
        !((inferredTurnRefusal(turn) | (!turn.terminal ? turn.finalRefusal : 0)) & 1)
      )
        continue;
      if (!this.rpcFinished || turn.clients.has(this.requestId) || this.acknowledgment)
        pendingRefusal = true;
      else unassigned = true;
    }
    const refusal = associated && inferredTurnRefusal(associated);
    if (associated && refusal === 1 && this.refusalAt.get(associated.id) === true) {
      this.#refuse("denied");
    } else if (associated && refusal === 1) {
      this.observation.freeze();
      this.#refuse();
    } else if (pendingRefusal) {
      // A negative observation must not permit another connection to race the ACK.
      this.#refuse("pending");
    } else {
      if (this.lastRefusal === "denied" || unassigned) this.observation.freeze();
      this.#refuse();
    }

    if (
      relation.kind === "conflict" ||
      (this.adopted && (!("id" in relation) || this.adopted !== relation.id))
    ) {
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
    if (associated?.executionRefuted || (refusal ?? 0) > 0) {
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
  #turnAccounts = new Map<string, CodexTurnAccountWitness>();
  #writerAccount?: CodexTurnAccountWitness;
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
      observation.captureAccount(target.execution),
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
      (turnId === null ? this.#occupancy.openIds.size === 0 : this.#occupancy.isOpen(turnId))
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
    return () => this.turnOwnershipSettled() && this.#occupancy.revision === revision;
  }

  turnAccount(turnId: string | null | undefined) {
    return turnId ? this.#turnAccounts.get(turnId) : undefined;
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
      this.#turnAccounts.delete(turnId);
      if (this.#reportedActive === turnId) this.#reportedActive = undefined;
    }
    if (!this.#occupancy.settled) this.#revokeActiveExecution();
    return result;
  }

  hostCallbacks(observation: CodexModelTurnObservation) {
    return {
      beforeTurnStart: (exclusive: boolean) => this.start(observation, false, exclusive),
      confirmTurn: (turn: JsonObject) =>
        this.accept(observation, turn, turn.status === "inProgress"),
      discardTurn: () => this.discard(observation),
    };
  }

  settleTurn(turnId: string) {
    this.#occupancy.complete(turnId);
    this.#turnAccounts.delete(turnId);
    if (this.#reportedActive === turnId) this.#reportedActive = undefined;
    if (!this.#occupancy.openIds.size) this.#unconfirmedDispatch = undefined;
  }

  #revokeActiveExecution() {
    for (const turn of this.#occupancy.openIds) this.#accepted.get(turn)?.revokeExecution();
    this.#pending?.revokeExecution();
  }

  #startTurn(turnId: string, account?: CodexTurnAccountWitness) {
    if (this.#occupancy.start(turnId)) {
      if (account) this.#turnAccounts.set(turnId, account);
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

  accept(observation: CodexModelTurnObservation | undefined, turn: JsonObject, running = true) {
    const pending = this.#pending;
    if (!pending || pending.observation !== observation || typeof turn.id !== "string")
      return false;
    const id = turn.id;
    this.#pending = undefined;
    pending.rpcFinished = true;
    // Some ACKs report a completed row, while standard turn/start replies are in progress.
    // The ACK confirms W separately; a terminal notification supplies execution evidence.
    pending.acknowledgment = { id, client: turnClient(turn) };
    const relation = pending.flush();
    if (relation.kind !== "acknowledged") {
      this.#unconfirmedDispatch = pending;
      pending.revokeExecution();
      if (running && !pending.candidates.get(id)?.terminal) this.#startTurn(id);
      this.#remember(this.#unresolved, pending.requestId, pending);
      return false;
    }
    if (!pending.maintenance) this.#writerAccount = pending.account;
    this.#remember(this.#accepted, id, pending);
    if (running && !pending.candidates.get(id)?.terminal) this.#startTurn(id, pending.account);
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
        const pending = this.#pending;
        const own =
          pending && (!client.length || (client.length === 1 && client[0] === pending.requestId));
        this.#startTurn(id, pending ? (own ? pending.account : undefined) : this.#writerAccount);
      }
      this.#report({ kind: "started", id, client });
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
        failed: turn.status === "failed" || (turn.status === "completed" && turn.error != null),
        refusal: codexTurnRefusalEvidence(turn.error),
      });
      this.settleTurn(id);
    }
  }

  #report(report: TurnReport) {
    const owner = this.#accepted.get(report.id);
    if (owner) {
      owner.report(report);
      owner.flush();
    }
    for (const unresolved of this.#unresolved.values()) {
      if (unresolved === owner) continue;
      if (
        unresolved.candidates.has(report.id) ||
        (report.kind !== "error" && report.client.includes(unresolved.requestId))
      ) {
        unresolved.report(report);
        unresolved.flush();
      }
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
