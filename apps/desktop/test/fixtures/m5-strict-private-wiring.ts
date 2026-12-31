export type M5StrictPrivateStage =
  | "assignment"
  | "admission"
  | "dispatch"
  | "native-frame"
  | "receipt"
  | "settlement"
  | "preservation"
  | "report";

export type M5StrictPrivateIdentity = {
  requestId: string;
  sessionId: string;
  laneId: string;
  workspaceId: string;
  runtimeBootId: string;
  nativeId?: string;
  physicalLibraryIdentity?: string;
  bindingGeneration?: string;
};

export type M5StrictPrivateWiringEvent = {
  stage: M5StrictPrivateStage;
  identity: M5StrictPrivateIdentity;
  outcome?: string;
};

/**
 * Read-only M5 wiring probe. It records facts supplied by production observers and
 * never calls a provider, ledger writer, queue writer, or report writer. Until M3
 * closes the lane-generation boundary, this fixture is a connection smoke check,
 * not acceptance evidence for a successful strict-private send.
 */
export class M5StrictPrivateWiringProbe {
  #events: M5StrictPrivateWiringEvent[] = [];

  observe(event: M5StrictPrivateWiringEvent): void {
    this.#events.push(structuredClone(event));
  }

  events(): readonly M5StrictPrivateWiringEvent[] {
    return this.#events;
  }

  requestIds(): readonly string[] {
    return [...new Set(this.#events.map(({ identity }) => identity.requestId))];
  }

  assertSingleChain(): void {
    if (this.#events.length === 0) throw new Error("m5-wiring-no-events");
    if (this.requestIds().length !== 1) throw new Error("m5-wiring-request-split");
    const [first] = this.#events;
    for (const event of this.#events) {
      if (
        event.identity.sessionId !== first!.identity.sessionId ||
        event.identity.laneId !== first!.identity.laneId ||
        event.identity.workspaceId !== first!.identity.workspaceId ||
        event.identity.runtimeBootId !== first!.identity.runtimeBootId
      )
        throw new Error("m5-wiring-identity-split");
    }
  }

  assertStages(...expected: readonly M5StrictPrivateStage[]): void {
    const actual = this.#events.map(({ stage }) => stage);
    if (
      actual.length !== expected.length ||
      actual.some((stage, index) => stage !== expected[index])
    )
      throw new Error("m5-wiring-stage-mismatch");
  }
}
