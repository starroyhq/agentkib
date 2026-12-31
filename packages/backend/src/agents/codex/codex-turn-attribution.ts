/** Connection-local evidence. Missing fields never erase a previously observed value. */
export type TurnClient = readonly string[];

export type TurnEvidence = {
  readonly id: string;
  started: boolean;
  startedAt?: number;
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
  | { kind: "started"; id: string; client: TurnClient; sequence?: number }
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
  readonly acknowledgment?: { id: string; client: TurnClient; sequence?: number };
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
    if (report.sequence !== undefined)
      row.startedAt = Math.min(row.startedAt ?? report.sequence, report.sequence);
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
  if (ack && ackOwn) return { kind: "acknowledged", id: ack.id };
  if (facts.overflowed) return { kind: "conflict" };
  if (ack && matches.length === 1) return { kind: "acknowledged", id: ack.id };

  const unmatched = genuine.filter(({ clients, started }) => started && clients.size === 0);
  if (ack) {
    if (
      unmatched.some(
        ({ id, startedAt }) =>
          id !== ack.id && (ack.sequence === undefined || (startedAt ?? 0) < ack.sequence),
      )
    )
      return { kind: "conflict" };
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

/** Pending and definitive denials depend on the same dispatch facts as the relation. */
export function projectTurnAttribution(
  facts: TurnDispatchFacts,
  refusalAt: ReadonlyMap<string, boolean>,
  rpcFinished: boolean,
) {
  const relation = reduceTurnAttribution(facts);
  const associated = "id" in relation ? facts.candidates.get(relation.id) : undefined;
  const refusal = associated ? inferredTurnRefusal(associated) : 0;
  if (associated && refusal === 1)
    return {
      relation,
      associated,
      refusal,
      denial: refusalAt.get(associated.id) === true ? ("denied" as const) : undefined,
      freeze: refusalAt.get(associated.id) !== true,
    };

  const ack = facts.acknowledgment;
  let pending = false;
  for (const turn of facts.candidates.values()) {
    if (
      facts.excluded.has(turn.id) ||
      (ack &&
        (ack.id !== turn.id || (ack.client.length && !ack.client.includes(facts.requestId)))) ||
      (turn.clients.size && !turn.clients.has(facts.requestId))
    )
      continue;
    const reason = turn.terminal ? inferredTurnRefusal(turn) : turn.finalRefusal;
    if (!(reason & 1)) continue;
    if (!rpcFinished || turn.clients.has(facts.requestId) || ack) pending = true;
    // A fully closed but unassigned round does not revoke independent choices.
    // Loss of previously attributed evidence is handled by that dispatch.
  }
  return {
    relation,
    associated,
    refusal,
    denial: pending ? ("pending" as const) : undefined,
    freeze: false,
  };
}
