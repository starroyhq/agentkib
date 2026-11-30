import {
  CLAUDE_BRIDGE_STEER_STARTED_FEATURE,
  type ClaudeBridgeCommand,
  type ClaudeBridgeEvent,
  type ClaudeBridgeIdentity,
  type ClaudeBridgeSnapshot,
} from "@agentkib/runtime-protocol";

export class ClaudeBridgeWorkerStarts {
  #queueRequests = new Map<string, string>();
  #turnId?: string;
  #latestTurn?: string;

  constructor(readonly identity: ClaudeBridgeIdentity) {}

  remember(command: ClaudeBridgeCommand): void {
    if (
      command.kind !== "queue" ||
      this.identity.clientFeatures?.includes(CLAUDE_BRIDGE_STEER_STARTED_FEATURE)
    )
      return;
    this.#queueRequests.set(command.commandId, command.requestId);
    if (this.#queueRequests.size > 32)
      this.#queueRequests.delete(this.#queueRequests.keys().next().value!);
  }

  forgetTurn(): void {
    this.#turnId = undefined;
  }

  forgetObservation(): void {
    this.forgetTurn();
    this.#latestTurn = undefined;
  }

  isLatestTurn(turnId: string | undefined): boolean {
    return turnId !== undefined && turnId === this.#latestTurn;
  }

  observe(event: ClaudeBridgeEvent, snapshot: ClaudeBridgeSnapshot | null): string | undefined {
    if (snapshot?.currentTurnId) this.#latestTurn = snapshot.currentTurnId;
    if (event.type === "turn-start") {
      this.#turnId = !event.taskRequestId && event.origin === "agentkib" ? event.turnId : undefined;
      return event.taskRequestId;
    }
    if (event.type === "turn-complete" && event.turnId === this.#turnId) this.forgetTurn();
    if (event.type === "steer-started" && event.turnId === snapshot?.currentTurnId)
      return event.taskRequestId;
    if (event.type === "snapshot") return this.#legacyQueueStart(event.snapshot);
  }

  #legacyQueueStart(snapshot: ClaudeBridgeSnapshot): string | undefined {
    if (!this.#turnId || this.#turnId !== snapshot.currentTurnId) return;
    // The native start was attributed to AgentKib. The original command has to
    // be taking the same turn, as shown by a uniquely dispatching queue item.
    const dispatches = snapshot.outbox.filter(({ status }) => status === "dispatching");
    const item = dispatches[0];
    if (dispatches.length !== 1 || item?.kind !== "queue") return;
    const requestId = this.#queueRequests.get(item.id);
    if (!requestId) return;
    this.#queueRequests.delete(item.id);
    this.forgetTurn();
    return requestId;
  }
}
