// @vitest-environment node
import { describe, expect, it } from "vitest";
import { observedOverviewGuard } from "../../../packages/backend/src/orchestration/lead-overview";
import { completeDelegationDisplay } from "../../../packages/session-ui/src/conversation/sessions/delegation-resume-display";
import {
  acceptsDelegationClick,
  mayAttemptDelegation,
  type DelegationAttempt,
  type DelegationDisplayRead,
} from "../../../packages/session-ui/src/conversation/sessions/delegation-resume-lifecycle";

describe.each(["resume-if-paused", "reauthorize-if-paused"])("%s lifecycle", (intent) => {
  const first = { version: 1, pauseId: "pause-1", context: intent } as const;
  const next = { ...first, pauseId: "pause-2" };

  it("signs only one unchanged and completely presented overview", () => {
    const relations = [
      [undefined, undefined, [false, false, false]],
      [first, undefined, [false, false, false]],
      [undefined, first, [false, false, false]],
      [first, first, [true, false, false]],
      [first, next, [false, false, false]],
    ] as const;
    const scopes = [true, false, false]; // complete, missing, conflicting
    for (const [initial, current, expected] of relations)
      for (const [index, complete] of scopes.entries())
        expect(observedOverviewGuard(initial, current, complete) !== undefined).toBe(
          expected[index],
        );
  });

  it("binds actual member identities, independent of order and names", () => {
    const members = ["A", "B"].map((sessionId) => ({ sessionId, label: "same display name" }));
    const scope = { workspaceIds: ["project"], approvals: [], answers: false };
    const cases = [
      [[], [], true],
      [members, ["B", "A"], true],
      [members, ["A"], false],
      [members, ["A", "B", "C"], false],
      [members, ["A", "C"], false],
      [members, ["A", "A"], false],
    ] as const;
    for (const [expected, shown, allowed] of cases)
      expect(completeDelegationDisplay({ ...scope, members: expected }, shown)).toBe(allowed);
    expect(completeDelegationDisplay({ ...scope, members }, ["A", "B"], new Set())).toBe(false);
  });

  it("requires every click premise before claiming an attempt slot", () => {
    for (let mask = 0; mask < 32; mask += 1) {
      const currentVisit = (mask & 1) !== 0;
      const sameIntent = (mask & 2) !== 0;
      const sameProof = (mask & 4) !== 0;
      const supported = (mask & 8) !== 0;
      const available = (mask & 16) !== 0;
      expect(
        acceptsDelegationClick(currentVisit, sameIntent, sameProof, supported, available),
      ).toBe(mask === 31);
    }
  });

  it("gives fresh same-proof eligibility only to the known uncommitted attempt", () => {
    const proof = { key: intent, pauseId: "pause-1" };
    const reads: readonly DelegationDisplayRead[] = [
      { ...proof, readId: 1 },
      { key: "", pauseId: "", readId: 3 },
      { ...proof, readId: 3 },
      { key: "new-proof", pauseId: "pause-2", readId: 3 },
      { key: "", pauseId: "", readId: 4 },
    ];
    const cases: readonly [DelegationAttempt, readonly boolean[]][] = [
      [{ phase: "applied", after: 2, pauseId: proof.pauseId }, [false, false, false, true, false]],
      [
        { phase: "rejected", after: 2, key: proof.key, retrySame: true },
        [false, false, true, true, false],
      ],
      [{ phase: "unknown", after: 2, pauseId: proof.pauseId }, [false, false, false, true, false]],
    ];
    for (const [attempt, expected] of cases)
      for (const [index, read] of reads.entries())
        expect(mayAttemptDelegation(attempt, read)).toBe(expected[index]);
    expect(mayAttemptDelegation({ phase: "in-flight", id: 1 }, reads[3]!)).toBe(false);
    expect(
      mayAttemptDelegation(
        { phase: "rejected", after: 2, key: proof.key, retrySame: false },
        reads[2]!,
      ),
    ).toBe(false);
  });
});
