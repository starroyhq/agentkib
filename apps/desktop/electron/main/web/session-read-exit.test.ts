// @vitest-environment node
import {
  REMOTE_ERROR_CONTRACT,
  SESSION_SCOPE_HTTP_REFUSALS_CAPABILITY,
  SESSION_SCOPE_PROOF_CAPABILITY,
  type ScopeStamp,
  type SessionScopeClaim,
  type SessionScopeProof,
} from "@agentkib/runtime-protocol";
import { describe, expect, it, vi } from "vitest";
import { RuntimeRequestError } from "../runtime-host";
import { HttpError } from "./http-error";
import { beginScopedSessionRead } from "./session-read-exit";

const result = { readState: { status: "unread", version: "native:one" } };
const binding = {
  requested: "s",
  canonical: "s",
  registered: true,
  agent: "codex",
  workspaceId: "w",
} as const;
const stamp = { boot: "runtime-one", registry: 2, attribution: 3 };
const scope = { ...stamp, session: binding } satisfies SessionScopeProof;
const reply = { scope, result };

function harness() {
  const state = {
    stamp: "grant-one",
    claim: { workspaces: ["w"], agents: ["codex"] } as SessionScopeClaim,
    runtime: {
      boot: stamp.boot as string | undefined,
      capabilities: [
        SESSION_SCOPE_PROOF_CAPABILITY,
        SESSION_SCOPE_HTTP_REFUSALS_CAPABILITY,
      ] as string[],
    },
    watermark: undefined as ScopeStamp | undefined,
    grantError: undefined as Error | undefined,
  };
  const options = {
    enabled: true,
    sessionId: "s",
    authorize: vi.fn(() => {
      if (state.grantError) throw state.grantError;
      return { stamp: state.stamp, claim: state.claim };
    }),
    runtime: vi.fn(() => state.runtime),
    watermark: () => state.watermark,
    observe: vi.fn<(stamp: ScopeStamp) => void>(),
  };
  return { state, options };
}

function deferred<Value>() {
  let resolve!: (value: Value) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<Value>((complete, fail) => {
    resolve = complete;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function runtimeFault(denial: { rpcCode: number; detail: string }, scopeReadUnavailable = false) {
  return new RuntimeRequestError({
    code: denial.rpcCode,
    message: "AgentKib command failed",
    data: { detail: denial.detail, ...(scopeReadUnavailable && { scopeReadUnavailable }) },
  });
}

describe("scoped session read exit", () => {
  it("keeps the old path when disabled or the initial handshake lacks capability", () => {
    const { state, options } = harness();
    expect(beginScopedSessionRead({ ...options, enabled: false })).toBeUndefined();
    expect(options.runtime).not.toHaveBeenCalled();
    state.runtime.capabilities = [];
    expect(beginScopedSessionRead(options)).toBeUndefined();
    state.runtime.capabilities = [SESSION_SCOPE_PROOF_CAPABILITY];
    expect(beginScopedSessionRead(options)).toBeUndefined();
    expect(options.authorize).not.toHaveBeenCalled();
  });

  it("fails closed if the capability is advertised without a boot identifier", () => {
    const { state, options } = harness();
    state.runtime.boot = undefined;
    expect(() => beginScopedSessionRead(options)).toThrowError(
      expect.objectContaining({ refusal: "stale-boot" }),
    );
  });

  it("dispatches one claimed call, unwraps the original result, and observes even a matching proof", async () => {
    const { state, options } = harness();
    state.watermark = stamp;
    const request = vi.fn(async () => reply);
    const read = beginScopedSessionRead(options)!;
    const confirmed = await read.execute(request);
    expect(confirmed.binding).toEqual(binding);
    expect(confirmed.result).toBe(result);
    expect(request).toHaveBeenCalledExactlyOnceWith(state.claim);
    expect(options.authorize).toHaveBeenCalledTimes(3);
    expect(options.observe).toHaveBeenCalledExactlyOnceWith(stamp);
  });

  it.each([
    ["missing proof", { result }],
    ["missing result", { scope }],
    ["wrong request", { result, scope: { ...scope, session: { ...binding, requested: "other" } } }],
    ["native alias", { result, scope: { ...scope, session: { ...binding, canonical: "other" } } }],
    ["unregistered", { result, scope: { ...scope, session: { ...binding, registered: false } } }],
    ["wrong agent", { result, scope: { ...scope, session: { ...binding, agent: "claude-code" } } }],
    [
      "outside scope",
      { result, scope: { ...scope, session: { ...binding, workspaceId: "other" } } },
    ],
    ["changed binding", { result, scope: { ...scope, session: { ...binding, changed: true } } }],
    ["changed proof", { result, scope: { ...scope, changed: true } }],
    ["invalid version", { result, scope: { ...scope, registry: 0 } }],
  ])("does not expose %s or return control to the old path", async (_name, value) => {
    const { options } = harness();
    const read = beginScopedSessionRead(options)!;
    const request = vi.fn(async () => value);
    await expect(read.execute(request)).rejects.toMatchObject({ refusal: "scope-changed" });
    expect(request).toHaveBeenCalledTimes(1);
    expect(options.observe).not.toHaveBeenCalled();
  });

  it("requires membership in both the captured claim and current device scope", async () => {
    const { state, options } = harness();
    const inside = beginScopedSessionRead(options)!;
    state.claim.workspaces = ["other"];
    await expect(inside.execute(async () => reply)).rejects.toMatchObject({
      refusal: "scope-changed",
    });
    const outside = beginScopedSessionRead(options)!;
    state.claim.workspaces.push("w");
    await expect(outside.execute(async () => reply)).rejects.toMatchObject({
      refusal: "scope-changed",
    });
  });

  it("applies expected workspace even for an unrestricted workspace claim", async () => {
    const { state, options } = harness();
    state.claim = { workspaces: "registered", expect: { workspaceId: "other" } };
    const read = beginScopedSessionRead(options)!;
    await expect(read.execute(async () => reply)).rejects.toMatchObject({
      refusal: "scope-changed",
    });
  });

  it.each([
    { ...stamp, registry: stamp.registry + 1 },
    { ...stamp, attribution: stamp.attribution + 1 },
  ])("discards proof behind the shared runtime watermark %j", async (watermark) => {
    const { state, options } = harness();
    const read = beginScopedSessionRead(options)!;
    const pending = deferred<unknown>();
    const reading = read.execute(() => pending.promise);
    state.watermark = watermark;
    pending.resolve(reply);
    await expect(reading).rejects.toMatchObject({ refusal: "scope-changed" });
    expect(options.observe).not.toHaveBeenCalled();
  });

  it("discards proof from another backend boot", async () => {
    const { options } = harness();
    const read = beginScopedSessionRead(options)!;
    await expect(
      read.execute(async () => ({ ...reply, scope: { ...scope, boot: "runtime-two" } })),
    ).rejects.toMatchObject({ refusal: "stale-boot" });
  });

  it("rechecks authorization and watermark after asynchronous response formatting", async () => {
    const { state, options } = harness();
    const read = beginScopedSessionRead(options)!;
    const response = await read.execute(async () => reply);
    state.watermark = { ...stamp, attribution: stamp.attribution + 1 };
    expect(response.assertCurrent).toThrowError(
      expect.objectContaining({ refusal: "scope-changed" }),
    );
    state.grantError = HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
    expect(response.assertCurrent).toThrowError(state.grantError);
  });

  it("does not use the old path if the backend restarts or loses capability in flight", async () => {
    const { state, options } = harness();
    const read = beginScopedSessionRead(options)!;
    const pending = deferred<unknown>();
    const reading = read.execute(() => pending.promise);
    state.runtime = { boot: "runtime-two", capabilities: [] };
    pending.resolve(reply);
    await expect(reading).rejects.toMatchObject({ refusal: "stale-boot" });
  });

  it("checks the account and grant epoch after the backend completes", async () => {
    const { state, options } = harness();
    const read = beginScopedSessionRead(options)!;
    const pending = deferred<unknown>();
    const reading = read.execute(() => pending.promise);
    state.stamp = "grant-two";
    pending.resolve(reply);
    await expect(reading).rejects.toMatchObject({ refusal: "access-changed" });
    expect(options.observe).not.toHaveBeenCalled();
  });

  it("does not start a read if the device lost access before dispatch", async () => {
    const { state, options } = harness();
    const read = beginScopedSessionRead(options)!;
    const ended = HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
    state.grantError = ended;
    const request = vi.fn(async () => reply);
    await expect(read.execute(request)).rejects.toBe(ended);
    expect(request).not.toHaveBeenCalled();
  });

  it("rechecks revoked credentials before exposing either a result or a backend fault", async () => {
    const { state, options } = harness();
    const read = beginScopedSessionRead(options)!;
    const pending = deferred<unknown>();
    const reading = read.execute(() => pending.promise);
    const ended = HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
    state.grantError = ended;
    pending.reject(new Error("provider failed"));
    await expect(reading).rejects.toBe(ended);
    expect(options.observe).not.toHaveBeenCalled();
  });

  it.each([
    [REMOTE_ERROR_CONTRACT.workspaceNotAuthorized.ipc, "refused", false],
    [REMOTE_ERROR_CONTRACT.sessionScopeChanged.ipc, "scope-changed", false],
    [REMOTE_ERROR_CONTRACT.sessionScopeChanged.ipc, "scope-unavailable", true],
  ] as const)(
    "preserves the scope refusal class for route-specific responses ($detail)",
    async (fault, refusal, scopeReadUnavailable) => {
      const { options } = harness();
      const read = beginScopedSessionRead(options)!;
      const error = runtimeFault(fault, scopeReadUnavailable);
      const request = vi.fn().mockRejectedValue(error);
      await expect(read.execute(request)).rejects.toMatchObject({ refusal });
      expect(request).toHaveBeenCalledTimes(1);
      expect(options.observe).not.toHaveBeenCalled();
    },
  );

  it("leaves an authorized provider failure intact", async () => {
    const { options } = harness();
    const read = beginScopedSessionRead(options)!;
    const error = new Error("provider failed");
    await expect(read.execute(vi.fn().mockRejectedValue(error))).rejects.toBe(error);
  });
});
