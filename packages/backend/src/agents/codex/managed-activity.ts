import type { EventClock } from "../../sessions/activity-facts";
import type { ManagedActivityFact } from "../../sessions/activity-ledger";
import type { ManagedCodexState } from "./managed-codex-state";
import { codexTurnMeta } from "./codex-turn-end";
import { codexUserTaskRequestId } from "./codex-worker-command";
import type { CodexActivityEvidence, TurnActivityEvidence } from "./activity-evidence";

type Row = Record<string, unknown>;
type RequestId = string | number;
type InteractionKind = "approval" | "question";

function object(value: unknown): Row | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Row)
    : undefined;
}

function requestId(value: unknown): value is RequestId {
  return typeof value === "string" || typeof value === "number";
}

function observedClock(atMs: number): EventClock {
  return { atMs, precisionMs: 1, source: "observed" };
}

/** Native lifecycle times are Unix seconds. Other activity uses the first live observation. */
function transitionClock(value: unknown, observedAt: number): EventClock | undefined {
  if (value == null) return observedClock(observedAt);
  if (typeof value !== "number") return;
  // Decimal seconds can be computed from a verified native rollout millisecond value.
  const atMs = Math.round(value * 1000);
  if (!Number.isSafeInteger(atMs) || atMs <= 0 || atMs > observedAt) return;
  return { atMs, precisionMs: Number.isInteger(value) ? 1000 : 1, source: "native" };
}

type TurnActivity = {
  id: string;
  opening?: EventClock;
  firstInputId?: string;
  maintenance?: true;
  proof?: TurnActivityEvidence;
  steeringItems: Map<string, string | null>;
  steeredRequests: Set<string>;
  waiting: Set<RequestId>;
  settled: Set<RequestId>;
  decisions: Map<RequestId, InteractionKind>;
};

/** Separate directory facts from conversation snapshots and replay. */
export class ManagedCodexActivity {
  #enabled = false;
  #turn?: TurnActivity;

  constructor(private readonly evidence?: CodexActivityEvidence) {}

  get enabled() {
    return this.#enabled;
  }

  enable() {
    this.#enabled = true;
  }

  #current(turnId: string, proof: TurnActivityEvidence): TurnActivity {
    if (this.#turn?.id !== turnId)
      this.#turn = {
        id: turnId,
        proof,
        steeringItems: new Map(),
        steeredRequests: new Set(),
        waiting: new Set(),
        settled: new Set(),
        decisions: new Map(),
      };
    return this.#turn;
  }

  noteDecision(turnId: string, id: unknown, operation: string) {
    if (!requestId(id) || (operation !== "approve" && operation !== "answer")) return;
    const turn = this.#provenTurn(turnId);
    if (!turn || turn.settled.has(id)) return;
    turn.decisions.set(id, operation === "approve" ? "approval" : "question");
  }

  opened(turn: Row, at: number, maintenance = false): ManagedActivityFact | undefined {
    if (!this.#enabled || typeof turn.id !== "string" || !turn.id || turn.status !== "inProgress")
      return;
    if (this.#turn?.id === turn.id && (this.#turn.maintenance || this.#turn.opening)) return;
    const current = this.#provenTurn(turn.id, "opened");
    if (!current) return;
    if (maintenance) {
      current.maintenance = true;
      return;
    }
    const clock = transitionClock(turn.startedAt, at);
    if (!clock) return;
    current.opening = clock;
    return { event: { kind: "opened", turnId: turn.id }, clock };
  }

  applied(
    value: unknown,
    state: ManagedCodexState,
    priorTurn: string | null,
    maintenance: boolean,
    at: number,
  ): ManagedActivityFact | undefined {
    if (!this.#enabled) return;
    const envelope = object(value);
    const params = object(envelope?.params);
    if (!params || !state.nativeId || params.threadId !== state.nativeId) return;
    const turn = object(params.turn);
    if (envelope?.method === "turn/started" && turn?.id === state.turnId) {
      if (turn && priorTurn === null) return this.opened(turn, at, maintenance);
      return;
    }
    if (!priorTurn || (this.#turn?.id === priorTurn && this.#turn.maintenance)) return;
    if (envelope?.method === "turn/completed" && turn?.id === priorTurn) {
      const outcome = codexTurnMeta(turn)?.outcome;
      if (!outcome || !this.#provenTurn(priorTurn, "terminal")) return;
      this.#turn = undefined;
      const clock = transitionClock(turn.completedAt, at);
      if (!clock) return;
      const kind = outcome === "aborted" ? "stopped" : outcome;
      return { event: { kind, turnId: priorTurn }, clock };
    }
    if (priorTurn !== state.turnId || (params.turnId != null && params.turnId !== priorTurn))
      return;
    switch (envelope?.method) {
      case "item/started":
      case "item/completed": {
        const item = object(params.item);
        if (item?.type !== "userMessage") return;
        const current = this.#provenTurn(priorTurn);
        if (current) return this.#userItem(current, item, envelope.method === "item/completed", at);
        return;
      }
      case "item/commandExecution/requestApproval":
      case "item/fileChange/requestApproval":
      case "item/permissions/requestApproval":
      case "mcpServer/elicitation/request":
      case "item/tool/requestUserInput": {
        const current = this.#provenTurn(priorTurn);
        if (
          !current ||
          !requestId(envelope.id) ||
          current.waiting.has(envelope.id) ||
          current.settled.has(envelope.id)
        )
          return;
        current.waiting.add(envelope.id);
        const kind = envelope.method === "item/tool/requestUserInput" ? "question" : "approval";
        return {
          event: { kind, turnId: priorTurn, interactionId: JSON.stringify(envelope.id) },
          clock: observedClock(at),
        };
      }
      case "serverRequest/resolved": {
        const id = params.requestId;
        if (!requestId(id) || !state.hasResolvedRequest(priorTurn, id)) return;
        const current = this.#provenTurn(priorTurn);
        if (!current || current.settled.has(id)) return;
        const wasWaiting = current.waiting.delete(id);
        const kind = current.decisions.get(id);
        if (current.decisions.delete(id) || wasWaiting) current.settled.add(id);
        if (!kind) return;
        return {
          event: { kind, turnId: priorTurn, interactionId: JSON.stringify(["answered", id]) },
          clock: observedClock(at),
        };
      }
    }
  }

  #provenTurn(turnId: string, boundary?: "opened" | "terminal"): TurnActivity | undefined {
    const current = this.#turn?.id === turnId ? this.#turn : undefined;
    if (current?.proof === "settled" || (this.#turn && !current && boundary !== "opened")) return;
    if (!boundary && current?.proof === "not-settled") return current;
    // Verify before replacing the current turn's interaction evidence. A late
    // old native frame must neither publish a fact nor evict current inputs.
    const proof = this.evidence?.turn(turnId) ?? "unverified";
    if (current) current.proof = proof;
    if (proof === "not-settled") return this.#current(turnId, proof);
  }

  #userItem(turn: TurnActivity, item: Row, completed: boolean, at: number) {
    if (typeof item.id !== "string" || !item.id) return;
    const echoed = codexUserTaskRequestId(item);
    const known = turn.steeringItems.get(item.id);
    if (known === null || (known && echoed && known !== echoed)) {
      turn.steeringItems.set(item.id, null);
      return;
    }
    const id = echoed ?? known;
    if (id) {
      // The state accepts at most MAX_ITEMS native IDs for the turn. Reuse
      // their identity across item/started and item/completed, whose payload
      // may omit the client ID. Pending commands live in the existing ledger.
      turn.steeringItems.set(item.id, id);
      if (!completed || turn.steeredRequests.has(id)) return;
      if (this.evidence?.isSteer(turn.id, id)) {
        turn.steeredRequests.add(id);
        return {
          event: { kind: "steer", turnId: turn.id, inputId: item.id },
          clock: observedClock(at),
        } satisfies ManagedActivityFact;
      }
    }
    if (!completed || !turn.opening || turn.firstInputId) return;
    turn.firstInputId = item.id;
    return {
      event: { kind: "first-input", turnId: turn.id },
      clock: turn.opening,
    } satisfies ManagedActivityFact;
  }
}
