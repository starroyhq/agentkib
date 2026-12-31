/** Connection-local evidence. Missing fields never erase a previously observed value. */
export type TurnClient = readonly string[];

export type TurnEvidence = {
  readonly id: string;
  started: boolean;
  terminal: boolean;
  succeeded: boolean;
  failureWithoutReason: boolean;
  executionRefuted: boolean;
  finalRefusal: number;
  terminalRefusal: number;
  readonly clients: Set<string>;
  clientConflict: boolean;
};

export type TurnReport =
  | { kind: "started"; id: string; client: TurnClient }
  | {
      kind: "terminal";
      id: string;
      client: TurnClient;
      succeeded: boolean;
      failureWithoutReason: boolean;
      refusal: number;
    }
  | { kind: "error"; id: string; refusal: number };

export type TurnDispatchFacts = {
  readonly requestId: string;
  readonly candidates: ReadonlyMap<string, TurnEvidence>;
  readonly excluded: ReadonlySet<string>;
  readonly acknowledgment?: { id: string; client: TurnClient };
  readonly exclusive: boolean;
  readonly completeCut: boolean;
  readonly overflowed: boolean;
};

export function accumulateTurnEvidence(row: TurnEvidence, report: TurnReport) {
  if (report.kind === "error") {
    row.finalRefusal |= report.refusal;
    return;
  }
  for (const client of report.client) row.clients.add(client);
  row.clientConflict ||= row.clients.size > 1;
  if (report.kind === "started") {
    row.started = true;
    return;
  }
  row.terminal = true;
  row.succeeded ||= report.succeeded;
  row.failureWithoutReason ||= report.failureWithoutReason;
  row.executionRefuted ||= !report.succeeded;
  row.terminalRefusal |= report.refusal;
}

export function emptyTurnEvidence(id: string): TurnEvidence {
  return {
    id,
    started: false,
    terminal: false,
    succeeded: false,
    failureWithoutReason: false,
    executionRefuted: false,
    finalRefusal: 0,
    terminalRefusal: 0,
    clients: new Set(),
    clientConflict: false,
  };
}

type Relation =
  | { kind: "missing" | "conflict" }
  | { kind: "acknowledged" | "correlated" | "exclusive"; id: string };

/** Correlation of a physical open step is independent of its terminal and thread occupancy. */
export function reduceTurnAttribution(facts: TurnDispatchFacts): Relation {
  const { requestId, acknowledgment: ack, candidates, excluded } = facts;
  if (facts.overflowed) return { kind: "conflict" };
  const genuine = [...candidates.values()].filter(({ id }) => !excluded.has(id));
  const matches = genuine.filter(({ clients }) => clients.has(requestId));
  const ackOwn = ack?.client.length === 1 && ack.client[0] === requestId;
  if (ack && (excluded.has(ack.id) || (ack.client.length && !ackOwn))) return { kind: "conflict" };
  if (matches.length > 1 || matches.some(({ clientConflict }) => clientConflict))
    return { kind: "conflict" };
  if (ack && matches.length && matches[0]!.id !== ack.id) return { kind: "conflict" };

  const row = ack && candidates.get(ack.id);
  if (row && (row.clientConflict || (row.clients.size > 0 && !row.clients.has(requestId))))
    return { kind: "conflict" };
  if (ack && (ackOwn || matches.length === 1)) return { kind: "acknowledged", id: ack.id };

  const unmatched = genuine.filter(({ clients, started }) => started && clients.size === 0);
  if (ack) {
    if (unmatched.some(({ id }) => id !== ack.id)) return { kind: "conflict" };
    return { kind: "acknowledged", id: ack.id };
  }
  if (matches.length === 1) return { kind: "correlated", id: matches[0]!.id };
  if (genuine.length === 1 && unmatched.length === 1 && facts.exclusive && facts.completeCut)
    return { kind: "exclusive", id: unmatched[0]!.id };
  return { kind: "missing" };
}

export function inferredTurnRefusal(row: TurnEvidence) {
  return (row.terminalRefusal | (row.failureWithoutReason ? row.finalRefusal : 0)) & 1;
}
