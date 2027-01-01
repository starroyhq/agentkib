import { expect, it } from "vitest";
import {
  accumulateTurnEvidence,
  emptyTurnEvidence,
  inferredTurnRefusal,
  projectTurnAttribution,
  reduceTurnAttribution,
  type TurnEvidence,
  type TurnReport,
} from "../../../packages/backend/src/agents/codex/codex-turn-attribution";

const own = "original-request";
const other = "other-request";
const forms = [[], [own], [other], [own, other]] as const;

it("reduces all 64 client evidence masks independently of notification folding order", () => {
  let checked = 0;
  for (let start = 0; start < 4; start++) {
    for (let terminal = 0; terminal < 4; terminal++) {
      for (let ack = 0; ack < 4; ack++) {
        const id = "native-turn";
        const reports = [
          { kind: "started", id, client: forms[start]! },
          {
            kind: "terminal",
            id,
            client: forms[terminal]!,
            failureWithoutReason: true,
            succeeded: false,
            refusal: 0,
          },
          { kind: "error", id, refusal: 1 },
        ] satisfies TurnReport[];
        const clients = start | terminal | ack;
        const verdict = clients & 2 ? "conflict" : "acknowledged";
        for (const order of [
          [0, 1, 2],
          [1, 2, 0],
          [2, 0, 1],
          [2, 1, 0],
        ]) {
          const row = emptyTurnEvidence(id);
          for (const index of order) accumulateTurnEvidence(row, reports[index]!);
          accumulateTurnEvidence(row, reports[order[0]!]!);
          const facts = {
            requestId: own,
            candidates: new Map([[id, row]]),
            acknowledgment: { id, client: forms[ack]! },
            excluded: new Set<string>(),
            overflowed: false,
          };
          expect(reduceTurnAttribution(facts).kind).toBe(verdict);
          expect([...row.clients].sort()).toEqual([...forms[start | terminal]!].sort());
          expect(inferredTurnRefusal(row)).toBe(1);
        }
        checked++;
      }
    }
  }
  expect(checked).toBe(64);
});

it("keeps a contradictory terminal separate from the open request that earned an exact ACK", () => {
  const active = emptyTurnEvidence("active");
  const unrelated = emptyTurnEvidence("unrelated");
  accumulateTurnEvidence(active, { kind: "started", id: active.id, client: [own] });
  accumulateTurnEvidence(unrelated, { kind: "started", id: unrelated.id, client: [] });
  const facts = {
    requestId: own,
    candidates: new Map([
      [active.id, active],
      [unrelated.id, unrelated],
    ]),
    excluded: new Set<string>(),
    overflowed: false,
  };
  expect(reduceTurnAttribution(facts)).toEqual({ kind: "correlated", id: active.id });
  expect(
    reduceTurnAttribution({ ...facts, acknowledgment: { id: active.id, client: [own] } }),
  ).toEqual({ kind: "acknowledged", id: active.id });
  accumulateTurnEvidence(unrelated, {
    kind: "terminal",
    id: unrelated.id,
    client: [own],
    failureWithoutReason: false,
    succeeded: false,
    refusal: 1,
  });
  expect(
    reduceTurnAttribution({ ...facts, acknowledgment: { id: active.id, client: [own] } }),
  ).toEqual({ kind: "conflict" });
});

it("preserves the same facts and verdicts after every next step in a bounded two-round trace", () => {
  const original = "native-original";
  const competitor = "native-competitor";
  const reports = [
    { kind: "started", id: original, client: [] },
    {
      kind: "terminal",
      id: original,
      client: [],
      failureWithoutReason: true,
      succeeded: false,
      refusal: 0,
    },
    { kind: "error", id: original, refusal: 1 },
    {
      kind: "terminal",
      id: original,
      client: [own],
      failureWithoutReason: false,
      succeeded: true,
      refusal: 0,
    },
    {
      kind: "terminal",
      id: original,
      client: [],
      failureWithoutReason: false,
      succeeded: false,
      refusal: 2,
    },
    { kind: "started", id: competitor, client: [] },
    {
      kind: "terminal",
      id: competitor,
      client: [other],
      failureWithoutReason: false,
      succeeded: true,
      refusal: 0,
    },
    { kind: "started", id: competitor, client: [own] },
  ] satisfies TurnReport[];
  const acknowledgments = [
    undefined,
    { id: original, client: [] },
    { id: original, client: [own] },
  ];

  function replay(order: readonly number[]) {
    const candidates = new Map<string, TurnEvidence>();
    for (const step of order) {
      const report = reports[step]!;
      const row = candidates.get(report.id) ?? emptyTurnEvidence(report.id);
      accumulateTurnEvidence(row, report);
      candidates.set(report.id, row);
    }
    return candidates;
  }

  function observe(order: readonly number[]) {
    const candidates = replay(order);
    const rows = [...candidates.values()].map((row) => ({
      ...row,
      clients: [...row.clients].sort(),
      refusal: inferredTurnRefusal(row),
    }));
    const verdicts = acknowledgments.flatMap((acknowledgment) =>
      [new Set<string>(), new Set([competitor])].map((excluded) =>
        reduceTurnAttribution({
          requestId: own,
          candidates,
          acknowledgment,
          excluded,
          overflowed: false,
        }),
      ),
    );
    return { rows: rows.sort((left, right) => left.id.localeCompare(right.id)), verdicts };
  }

  const observed = new Map([[0, observe([])]]);
  const pending = [0];
  for (const prefix of pending) {
    const canonical = reports.flatMap((_, index) => (prefix & (1 << index) ? [index] : []));
    for (let step = 0; step < reports.length; step++) {
      const successor = prefix | (1 << step);
      const actual = observe([...canonical, step]);
      const expected = observed.get(successor);
      if (expected) {
        expect(actual, `prefix ${prefix}, next report ${step}`).toEqual(expected);
      } else {
        observed.set(successor, actual);
        pending.push(successor);
      }
    }
  }
  expect(observed.size).toBe(1 << reports.length);
});

it("preserves exact delivery while holding a refusal with incomplete identity evidence", () => {
  for (const identityIncomplete of [false, true]) {
    const id = "native-turn";
    const turn = emptyTurnEvidence(id, identityIncomplete);
    accumulateTurnEvidence(turn, {
      kind: "terminal",
      id,
      client: [own],
      succeeded: false,
      failureWithoutReason: false,
      refusal: 1,
    });
    const facts = {
      requestId: own,
      candidates: new Map([[id, turn]]),
      excluded: new Set<string>(),
      overflowed: false,
    };
    const reasons = new Map([[id, true]]);
    const expected = identityIncomplete ? "pending" : "denied";
    expect(projectTurnAttribution(facts, reasons, true).denial).toBe(expected);
    const exactAck = projectTurnAttribution(
      { ...facts, acknowledgment: { id, client: [own] } },
      reasons,
      true,
    );
    expect(exactAck.relation).toEqual({ kind: "acknowledged", id });
    expect(exactAck.denial).toBe(expected);
  }
});
