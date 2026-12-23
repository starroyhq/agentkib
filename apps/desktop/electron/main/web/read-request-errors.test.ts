import {
  HostReadRefusal,
  REMOTE_ERROR_CODES,
  REMOTE_ERROR_CONTRACT,
} from "@agentkib/runtime-protocol";
import { expect, expectTypeOf, it } from "vitest";
import { RuntimeRequestError } from "../runtime-host";
import { HttpError, HttpReadRefusal } from "./http-error";
import { protectedReadRefusal } from "./read-request-errors";

function rpcError(detail: string, reason?: string) {
  return new RuntimeRequestError({
    code: REMOTE_ERROR_CONTRACT.rpcApplicationFailure.ipc.rpcCode,
    message: "AgentKib command failed",
    data: { detail, reason },
  });
}

it("preserves every registered public authorization or conflict refusal", () => {
  for (const contract of Object.values(REMOTE_ERROR_CONTRACT)) {
    if (!("http" in contract) || ![401, 403, 409].includes(contract.http.status)) continue;
    const reasonFor = "reasonFor" in contract.http ? contract.http.reasonFor : undefined;
    expect(protectedReadRefusal(rpcError(contract.code)), contract.code).toMatchObject({
      status: contract.http.status,
      code: reasonFor ?? contract.code,
      reason: reasonFor ? contract.code : undefined,
    });
  }
});

it("preserves a published reason without carrying arbitrary RPC details", () => {
  const code = REMOTE_ERROR_CODES.staleState;
  const reason = REMOTE_ERROR_CODES.codexHomeChanged;
  expect(protectedReadRefusal(rpcError(code, reason))).toMatchObject({ status: 409, code, reason });
  expect(protectedReadRefusal(rpcError(code, "/fixture/private/path"))?.reason).toBeUndefined();
  expect(protectedReadRefusal(rpcError("I/O error at /fixture/private/path"))).toBeUndefined();
});

it("retains an already classified HTTP refusal, including its route-specific status", () => {
  const refusal = new HttpError(403, REMOTE_ERROR_CODES.accessChanged);
  expect(protectedReadRefusal(refusal)).toBe(refusal);
});

it.each([
  ["revoked", 401, REMOTE_ERROR_CODES.accessEnded],
  ["denied", 403, REMOTE_ERROR_CODES.permissionDenied],
  ["workspace-mismatch", 403, REMOTE_ERROR_CODES.sessionWorkspaceMismatch],
  ["ineligible", 409, REMOTE_ERROR_CODES.sessionUnavailable],
  ["conflict", 409, REMOTE_ERROR_CODES.staleState],
  ["released", 409, REMOTE_ERROR_CODES.sessionReleased],
  ["temporary", 503, REMOTE_ERROR_CODES.runtimeUnavailable],
] as const)(
  "preserves a previously unseen host code in the %s category",
  (category, status, code) => {
    const detail = "fixture-new-source-refusal";
    const refusal = new HostReadRefusal(detail, category);
    const failure = protectedReadRefusal(
      new RuntimeRequestError({
        code: REMOTE_ERROR_CONTRACT.rpcApplicationFailure.ipc.rpcCode,
        message: "AgentKib command failed",
        data: refusal.rpcData(),
      }),
    );
    expect(failure).toBeInstanceOf(HttpReadRefusal);
    expect(failure?.status).toBe(status);
    expect(failure?.responseBody()).toEqual({ error: code, reason: detail });
  },
);

it("preserves a new category conservatively and ignores accidental exception text", () => {
  const code = "fixture-opaque-future-code";
  const reply = new RuntimeRequestError({
    code: REMOTE_ERROR_CONTRACT.rpcApplicationFailure.ipc.rpcCode,
    message: "AgentKib command failed",
    data: { readRefusal: { category: "future-category", code }, detail: "/fixture/private/path" },
  });
  const failure = protectedReadRefusal(reply);
  expect(failure?.status).toBe(409);
  expect(failure?.responseBody()).toEqual({ error: REMOTE_ERROR_CODES.staleState, reason: code });
  expect(protectedReadRefusal(rpcError(code))).toBeUndefined();
  expect(() => new HostReadRefusal("/fixture/private/path")).toThrow(TypeError);
  expect(() => new HostReadRefusal("fixture-code\n")).toThrow(TypeError);
});

it("requires a witnessed code in every structured refusal response", () => {
  type Body = ReturnType<HttpReadRefusal["responseBody"]>;
  expectTypeOf<{ error: "stale_state" }>().not.toExtend<Body>();
  expectTypeOf<{ error: "stale_state"; reason: string }>().not.toExtend<Body>();
});
