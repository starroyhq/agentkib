import { describe, expect, it } from "vitest";
import { reportTransitionAuthority } from "../../../packages/backend/src/orchestration/report-transition-authority";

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
        reportTransitionAuthority({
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
      ).toEqual({ effect: "allow" });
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
      reportTransitionAuthority({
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
    ).toMatchObject({ effect: expect.stringMatching(/hold|reject/) });
  });

  it("does not make a previous attempt retryable from an unknown outcome", () => {
    expect(
      reportTransitionAuthority({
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
    ).toEqual({ effect: "hold", reason: "missing-evidence" });
  });
});
