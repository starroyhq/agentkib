import { describe, expect, it } from "vitest";
import { reportTransitionFacts } from "../../../packages/backend/src/orchestration/report-transition-authority";
import { reportTransitionDecision } from "../../../packages/backend/src/sessions/transition-authority";

const base = {
  reportId: "r1",
  text: "first",
  sourceLaneIds: ["lane-a"],
  attempted: undefined,
  verifyTarget: undefined,
} as const;

describe("report transition authority", () => {
  it.each(["attempt", "take", "settle", "transfer", "recover", "return"] as const)(
    "accepts a complete %s identity",
    (action) => {
      expect(
        reportTransitionDecision({
          kind: "report",
          ...reportTransitionFacts({
            action,
            currentGeneration: "g1",
            report: base,
            expectedReportId: "r1",
            expectedText: "first",
            expectedReportIds: ["r1"],
            expectedGeneration: "g1",
            hasIndependentSource: true,
            outcome: "accepted",
          }),
        }),
      ).toMatchObject({ effect: `allow-${action}`, permit: { objectId: "r1", action } });
    },
  );

  it.each([
    ["changed generation", { currentGeneration: "g2", expectedGeneration: "g1" }],
    ["changed text", { expectedText: "edited" }],
    ["changed report", { expectedReportId: "r2" }],
    ["missing source", { hasIndependentSource: false }],
  ])("holds %s instead of granting a new effect", (_, patch) => {
    const report =
      "hasIndependentSource" in patch && patch.hasIndependentSource === false
        ? { ...base, verifyTarget: { sessionId: "s", requestId: "q", reportIds: ["r1"] } }
        : base;
    expect(
      reportTransitionDecision({
        kind: "report",
        ...reportTransitionFacts({
          action: "settle",
          currentGeneration: "g1",
          report,
          expectedReportId: "r1",
          expectedText: "first",
          expectedReportIds: ["r1"],
          expectedGeneration: "g1",
          hasIndependentSource: true,
          ...patch,
        }),
      }),
    ).toMatchObject({ effect: expect.stringMatching(/hold|reject/) });
  });

  it("does not make a previous attempt retryable from an unknown outcome", () => {
    expect(
      reportTransitionDecision({
        kind: "report",
        ...reportTransitionFacts({
          action: "recover",
          currentGeneration: "g1",
          report: { ...base, verifyTarget: { sessionId: "s", requestId: "q", reportIds: ["r1"] } },
          expectedReportId: "r1",
          expectedText: "first",
          expectedReportIds: ["r1"],
          expectedRequestId: "q",
          expectedSessionId: "s",
          expectedGeneration: "g1",
          hasIndependentSource: false,
          outcome: "unknown",
        }),
      }),
    ).toEqual({ effect: "hold", reason: "missing-evidence" });
  });

  it("keeps fact adaptation separate from the permit issuer", () => {
    const facts = reportTransitionFacts({
      action: "take",
      currentGeneration: "g1",
      report: base,
      expectedReportId: "r1",
      expectedText: "first",
      expectedReportIds: ["r1"],
      expectedGeneration: "g1",
      hasIndependentSource: true,
    });
    expect(facts).toEqual({
      action: "take",
      identity: "match",
      source: "independent",
      attempted: false,
      hasTarget: false,
      objectId: "r1",
      writeSet: ["report:take"],
    });
    expect(reportTransitionDecision({ kind: "report", ...facts })).toMatchObject({
      effect: "allow-take",
      permit: { objectId: "r1", action: "take" },
    });
  });
});
