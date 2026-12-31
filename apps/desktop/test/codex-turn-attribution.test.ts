import { expect, it } from "vitest";
import {
  accumulateTurnEvidence,
  emptyTurnEvidence,
  inferredTurnRefusal,
  reduceTurnAttribution,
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
            failed: true,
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
            exclusive: false,
            completeCut: false,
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
    exclusive: false,
    completeCut: false,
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
    failed: true,
    succeeded: false,
    refusal: 1,
  });
  expect(
    reduceTurnAttribution({ ...facts, acknowledgment: { id: active.id, client: [own] } }),
  ).toEqual({ kind: "conflict" });
});
