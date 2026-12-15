import type { EventClock } from "../../sessions/activity-facts";
import type { ManagedActivityFact } from "../../sessions/activity-ledger";
import type { ManagedCodexState } from "./managed-codex-state";
import { codexTurnMeta } from "./codex-turn-end";
import { codexUserTaskRequestId } from "./codex-worker-command";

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
  pendingSteer: Set<string>;
  steeringItems: Map<string, string>;
  waiting: Set<RequestId>;
  decisions: Map<RequestId, InteractionKind>;
};

/** Separate directory facts from conversation snapshots and replay. */
export class ManagedCodexActivity {
  #enabled = false;
  #turn?: TurnActivity;

  get enabled() {
    return this.#enabled;
  }

  enable() {
    this.#enabled = true;
  }

  #current(turnId: string): TurnActivity {
    if (this.#turn?.id !== turnId)
      this.#turn = {
        id: turnId,
        pendingSteer: new Set(),
        steeringItems: new Map(),
        waiting: new Set(),
        decisions: new Map(),
      };
    return this.#turn;
  }

  noteSteer(turnId: string, id: string) {
    const pending = this.#current(turnId).pendingSteer;
    if (pending.size < 64) pending.add(id);
  }

  noteDecision(turnId: string, id: unknown, operation: string) {
    if (!requestId(id) || (operation !== "approve" && operation !== "answer")) return;
    const decisions = this.#current(turnId).decisions;
    if (decisions.size < 64) decisions.set(id, operation === "approve" ? "approval" : "question");
  }

  opened(turn: Row, at: number, maintenance = false): ManagedActivityFact | undefined {
    if (
      !this.#enabled ||
      typeof turn.id !== "string" ||
      !turn.id ||
      (turn.status != null && turn.status !== "inProgress")
    )
      return;
    const current = this.#current(turn.id);
    if (maintenance) current.maintenance = true;
    if (current.maintenance || current.opening) return;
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
      if (!outcome) return;
      const clock = transitionClock(turn.completedAt, at);
      if (!clock) return;
      const kind = outcome === "aborted" ? "stopped" : outcome;
      return { event: { kind, turnId: priorTurn }, clock };
    }
    if (priorTurn !== state.turnId || (params.turnId != null && params.turnId !== priorTurn))
      return;
    const current = this.#current(priorTurn);
    switch (envelope?.method) {
      case "item/started":
      case "item/completed":
        return this.#userItem(current, params.item, envelope.method === "item/completed", at);
      case "item/commandExecution/requestApproval":
      case "item/fileChange/requestApproval":
      case "item/permissions/requestApproval":
      case "mcpServer/elicitation/request":
      case "item/tool/requestUserInput": {
        if (
          !requestId(envelope.id) ||
          current.waiting.has(envelope.id) ||
          current.waiting.size >= 64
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
        const kind = current.decisions.get(id);
        if (!kind) return;
        current.decisions.delete(id);
        return {
          event: { kind, turnId: priorTurn, interactionId: JSON.stringify(["answered", id]) },
          clock: observedClock(at),
        };
      }
    }
  }

  #userItem(turn: TurnActivity, value: unknown, completed: boolean, at: number) {
    const item = object(value);
    if (item?.type !== "userMessage" || typeof item.id !== "string" || !item.id) return;
    const id = codexUserTaskRequestId(item) ?? turn.steeringItems.get(item.id);
    if (id && turn.pendingSteer.has(id)) {
      if (!completed) {
        if (turn.steeringItems.size < 64) turn.steeringItems.set(item.id, id);
        return;
      }
      turn.pendingSteer.delete(id);
      turn.steeringItems.delete(item.id);
      return {
        event: { kind: "steer", turnId: turn.id, inputId: item.id },
        clock: observedClock(at),
      } satisfies ManagedActivityFact;
    }
    if (!completed || !turn.opening || turn.firstInputId) return;
    turn.firstInputId = item.id;
    return {
      event: { kind: "first-input", turnId: turn.id },
      clock: turn.opening,
    } satisfies ManagedActivityFact;
  }
}
