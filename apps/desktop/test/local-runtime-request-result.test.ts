// @vitest-environment node
import { REMOTE_ERROR_CODES, RUNTIME_METHODS } from "@agentkib/runtime-protocol";
import { describe, expect, it } from "vitest";
import { localRuntimeRequestResult } from "../../../packages/backend/src/local-runtime-request-result";

const request = { method: RUNTIME_METHODS.sessionRequest, operation: "catalog" } as const;

function result(
  state: string,
  reasons: string[] = ["source-unavailable"],
  complete = state === "complete" ? true : false,
) {
  return localRuntimeRequestResult(request, {
    result: {
      complete,
      taskSummarySourceCoverage: {
        indexEnabled: true,
        managedComplete: true,
        sources: [{ workspaceId: "workspace", agent: "antigravity", complete, state, reasons }],
        sourceStates: [{ workspaceId: "workspace", agent: "antigravity", state }],
      },
    },
  });
}

describe("catalog source runtime outcomes", () => {
  it.each([
    ["not-scanned", "completed"],
    ["refreshing", "completed"],
    ["disabled", "completed"],
    ["complete", "completed"],
  ])("does not turn %s into a generic source failure", (state, outcome) => {
    expect(result(state, state === "complete" ? [] : ["not-scanned"])).toMatchObject({
      stage: "runtime-dispatch",
      outcome,
    });
  });

  it("keeps an AGY writer refusal actionable and specific", () => {
    expect(result("writer-refused")).toEqual({
      stage: "runtime-dispatch",
      outcome: "partial",
      reason: REMOTE_ERROR_CODES.antigravityAcpList,
    });
  });

  it("keeps a stale successful source distinct from an unavailable source", () => {
    expect(result("stale")).toEqual({
      stage: "runtime-dispatch",
      outcome: "partial",
      reason: REMOTE_ERROR_CODES.sourcePartial,
    });
    expect(result("source-unavailable")).toEqual({
      stage: "runtime-dispatch",
      outcome: "partial",
      reason: REMOTE_ERROR_CODES.sourceUnavailable,
    });
  });

  it.each([
    ["list-failed", REMOTE_ERROR_CODES.antigravityAcpList],
    ["list-partial", REMOTE_ERROR_CODES.sourcePartial],
  ] as const)("projects the concrete %s state", (state, reason) => {
    expect(result(state)).toMatchObject({
      stage: "runtime-dispatch",
      outcome: "partial",
      reason,
    });
  });
});
