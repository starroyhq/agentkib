// @vitest-environment node
import path from "node:path";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { expect, it, vi } from "vitest";
import { Commands, type CommandOutput } from "../../../packages/backend/src/commands";
import type { ClaudeHostStateStore } from "../../../packages/backend/src/agents/claude/claude-host-state";
import {
  ClaudeLoginGate,
  type ClaudeLoginCoordinator,
  type ClaudeLoginHold,
} from "../../../packages/backend/src/agents/claude/claude-login-hold";
import { claudeLoginContinuationId } from "../../../packages/backend/src/agents/claude/claude-login-work";

const directory = path.resolve("claude-login-fixture");
const executable = path.join(directory, "claude");
const target = {
  id: "session-a",
  workspaceId: "workspace-a",
  workspace: path.join(directory, "workspace"),
  home: path.join(directory, "profile-a"),
};
const subscription = {
  loggedIn: true,
  authMethod: "claude.ai",
  apiProvider: "firstParty",
  accountId: "fixture-account",
  orgId: "fixture-organization",
  email: "fixture@example.invalid",
};

function cliStatus(value: Record<string, unknown>, exitCode = 0): CommandOutput {
  return {
    bytes: Buffer.from(JSON.stringify(value)),
    error: "",
    success: exitCode === 0,
    truncated: false,
    exitCode,
  };
}

function fixture({
  salt = "fixture-device-salt",
  bootId = "boot-a",
  environment = { CLAUDE_CONFIG_DIR: target.home },
}: { salt?: string; bootId?: string; environment?: NodeJS.ProcessEnv } = {}) {
  const commands = new Commands();
  const run = vi.spyOn(commands, "run").mockRejectedValue(new Error("unexpected login probe"));
  const holds = new Map<string, ClaudeLoginHold>();
  const host = {
    pause: vi.fn<ClaudeHostStateStore["pause"]>(),
    resumeAfterLogin: vi.fn<ClaudeHostStateStore["resumeAfterLogin"]>(),
  };
  const observeLogin = vi.fn<ClaudeLoginCoordinator["observeLogin"]>();
  const coordinator: ClaudeLoginCoordinator = {
    loginHold: (scope) => holds.get(scope) ?? null,
    observeLogin,
  };
  const gate = new ClaudeLoginGate(
    { commands, environment, bootId },
    host as ClaudeHostStateStore,
    coordinator,
    () => salt,
  );
  return { gate, run, host, observeLogin, holds, environment };
}

async function verifyAccount(
  current: ReturnType<typeof fixture>,
  record = target,
  account: Record<string, unknown> = subscription,
) {
  current.run.mockResolvedValueOnce(cliStatus(account));
  await current.gate.require(executable, record);
  const observation = current.observeLogin.mock.lastCall?.[0];
  expect(observation?.state).toBe("signed-in");
  if (observation?.state !== "signed-in") throw new Error("missing signed-in evidence");
  return observation.accountKey;
}

it("reports a stable opaque account key scoped to the Claude profile and host salt", async () => {
  const original = fixture();
  const key = await verifyAccount(original);
  expect(key).toMatch(/^v1:[a-f0-9]{64}$/);
  expect(original.run).toHaveBeenCalledWith(
    executable,
    ["auth", "status", "--json"],
    expect.objectContaining({
      cwd: target.workspace,
      env: expect.objectContaining(original.environment),
    }),
  );
  expect(original.observeLogin).toHaveBeenLastCalledWith({
    agent: "claude-code",
    scope: expect.stringMatching(/^[a-f0-9]{64}$/),
    bootId: "boot-a",
    probeGeneration: 1,
    holdGeneration: null,
    sessionId: target.id,
    workspaceId: target.workspaceId,
    state: "signed-in",
    accountKey: key,
  });
  expect(await verifyAccount(fixture({ bootId: "boot-b" }))).toBe(key);
  expect(await verifyAccount(fixture({ salt: "another-device-salt" }))).not.toBe(key);
  const alternateHome = path.join(directory, "profile-b");
  expect(
    await verifyAccount(fixture({ environment: { CLAUDE_CONFIG_DIR: alternateHome } }), {
      ...target,
      home: alternateHome,
    }),
  ).not.toBe(key);
  expect(
    await verifyAccount(fixture(), target, { ...subscription, orgId: "another-organization" }),
  ).not.toBe(key);
  expect(
    await verifyAccount(fixture(), target, { ...subscription, accountId: "another-account" }),
  ).not.toBe(key);
});

it("distinguishes the implicit Claude profile from an explicit override of the same path", async () => {
  const implicit = fixture({ environment: {} });
  const explicit = fixture();
  expect(implicit.gate.scope(target.home)).not.toBe(explicit.gate.scope(target.home));
  const implicitAccount = await verifyAccount(implicit);
  const explicitAccount = await verifyAccount(explicit);
  expect(implicitAccount).toMatch(/^v1:[a-f0-9]{64}$/);
  expect(explicitAccount).toMatch(/^v1:[a-f0-9]{64}$/);
  expect(implicitAccount).not.toBe(explicitAccount);
});

it.each([
  ["email and organization only", { ...subscription, accountId: undefined }],
  ["account without organization", { ...subscription, orgId: undefined }],
])("does not derive stable identity from %s", async (_label, account) => {
  const current = fixture();
  expect(await verifyAccount(current, target, account)).toBeUndefined();
  expect(current.host.pause).not.toHaveBeenCalled();
});

it.each([
  ["API key", { ...subscription, authMethod: "api_key" }],
  ["third-party provider", { ...subscription, apiProvider: "bedrock" }],
])("treats %s as external without releasing a hold", async (_label, auth) => {
  const current = fixture();
  const scope = current.gate.scope(target.home);
  current.run.mockResolvedValue(cliStatus(auth));
  await expect(current.gate.require(executable, target)).resolves.toBeUndefined();
  expect(current.observeLogin).toHaveBeenLastCalledWith(
    expect.objectContaining({ state: "unknown", holdGeneration: null }),
  );
  expect(
    current.gate.failure(target, { turnId: "turn-a", deviceId: "device-a" }, "before-execution"),
  ).toBe(false);
  current.holds.set(scope, { generation: "hold-a", state: "held", sessions: [] });
  await current.gate.refresh(
    scope,
    () => target,
    async () => executable,
    0,
  );
  expect(current.observeLogin).toHaveBeenLastCalledWith(
    expect.objectContaining({ state: "unknown", holdGeneration: "hold-a" }),
  );
  expect(current.gate.blocked(target)).toBe(true);
  expect(current.host.pause).not.toHaveBeenCalled();
});

it("holds on confirmed sign-out and blocks subsequent dispatches for the same profile", async () => {
  const current = fixture();
  current.run.mockResolvedValueOnce(cliStatus({ loggedIn: false }, 1));
  current.observeLogin.mockImplementation((observation) => {
    if (observation.state === "signed-out")
      current.holds.set(observation.scope, { generation: "hold-a", state: "held", sessions: [] });
  });
  await expect(current.gate.require(executable, target)).rejects.toThrow(
    REMOTE_ERROR_CODES.accountUnavailable,
  );
  expect(current.host.pause).toHaveBeenCalledExactlyOnceWith(target.id, "claude-auth-failed");
  expect(current.observeLogin).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ sessionId: target.id, state: "signed-out", holdGeneration: null }),
  );
  await expect(current.gate.require(executable, { ...target, id: "session-b" })).rejects.toThrow(
    REMOTE_ERROR_CODES.accountUnavailable,
  );
  expect(current.run).toHaveBeenCalledOnce();
});

it("keeps an unverified sign-out from pausing a Claude session", async () => {
  const current = fixture();
  current.run.mockResolvedValueOnce(cliStatus({ loggedIn: false }, 2));
  await expect(current.gate.require(executable, target)).rejects.toThrow(
    REMOTE_ERROR_CODES.accountUnavailable,
  );
  expect(current.host.pause).not.toHaveBeenCalled();
  expect(current.observeLogin).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ state: "unknown", holdGeneration: null }),
  );
});

it("admits parallel signed-in probes without publishing a superseded observation", async () => {
  const current = fixture();
  const delayed = Promise.withResolvers<CommandOutput>();
  current.run.mockReturnValueOnce(delayed.promise).mockResolvedValueOnce(cliStatus(subscription));
  const older = current.gate.require(executable, target);
  const newer = current.gate.require(executable, {
    ...target,
    id: "session-b",
    workspace: path.join(directory, "workspace-b"),
  });
  await newer;
  delayed.resolve(cliStatus(subscription));
  await older;

  expect(current.observeLogin).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ state: "signed-in", probeGeneration: 2, sessionId: "session-b" }),
  );
});

it("does not admit a probe superseded by a native authentication failure", async () => {
  const current = fixture();
  const delayed = Promise.withResolvers<CommandOutput>();
  current.run.mockReturnValueOnce(delayed.promise);
  const older = current.gate.require(executable, target);
  const refused = expect(older).rejects.toThrow(REMOTE_ERROR_CODES.accountUnavailable);
  expect(
    current.gate.failure(target, { turnId: "turn-a", deviceId: "device-a" }, "before-execution"),
  ).toBe(true);
  delayed.resolve(cliStatus(subscription));
  await refused;
  expect(current.observeLogin).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ state: "authentication-failed", probeGeneration: 2 }),
  );
});

it("refuses an older signed-in result after a confirmed sign-out in the same scope", async () => {
  const current = fixture();
  const delayed = Promise.withResolvers<CommandOutput>();
  current.run
    .mockReturnValueOnce(delayed.promise)
    .mockResolvedValueOnce(cliStatus({ loggedIn: false }, 1));
  const older = current.gate.require(executable, target);
  const refused = expect(older).rejects.toThrow(REMOTE_ERROR_CODES.accountUnavailable);
  await expect(current.gate.require(executable, { ...target, id: "session-b" })).rejects.toThrow(
    REMOTE_ERROR_CODES.accountUnavailable,
  );
  delayed.resolve(cliStatus(subscription));
  await refused;
  expect(current.observeLogin).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ state: "signed-out", probeGeneration: 2 }),
  );
});

it("fences older dispatches when a confirmed sign-out is superseded for reporting", async () => {
  const current = fixture();
  const first = Promise.withResolvers<CommandOutput>();
  const middle = Promise.withResolvers<CommandOutput>();
  const last = Promise.withResolvers<CommandOutput>();
  current.run
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(middle.promise)
    .mockReturnValueOnce(last.promise);

  const older = current.gate.require(executable, target);
  const superseded = current.gate.require(executable, { ...target, id: "session-b" });
  const latest = current.gate.require(executable, { ...target, id: "session-c" });
  middle.resolve(cliStatus({ loggedIn: false }, 1));
  await expect(superseded).rejects.toThrow(REMOTE_ERROR_CODES.accountUnavailable);
  expect(current.observeLogin).not.toHaveBeenCalled();

  first.resolve(cliStatus(subscription));
  await expect(older).rejects.toThrow(REMOTE_ERROR_CODES.accountUnavailable);
  expect(current.observeLogin).not.toHaveBeenCalled();

  last.resolve(cliStatus(subscription));
  await expect(latest).resolves.toBeUndefined();
  expect(current.observeLogin).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ state: "signed-in", probeGeneration: 3, sessionId: "session-c" }),
  );
  expect(current.host.pause).not.toHaveBeenCalled();
});

it("does not let a delayed signed-in probe change a later hold generation", async () => {
  const current = fixture();
  const scope = current.gate.scope(target.home);
  const delayed = Promise.withResolvers<CommandOutput>();
  const probing = Promise.withResolvers<void>();
  current.run.mockImplementationOnce(() => {
    probing.resolve();
    return delayed.promise;
  });
  current.holds.set(scope, { generation: "hold-a", state: "held", sessions: [] });
  const oldRead = current.gate.refresh(
    scope,
    () => target,
    async () => executable,
    0,
  );
  await probing.promise;
  current.holds.set(scope, { generation: "hold-b", state: "held", sessions: [] });
  delayed.resolve(cliStatus(subscription));
  await oldRead;
  expect(current.observeLogin).not.toHaveBeenCalled();

  current.run.mockResolvedValueOnce(cliStatus(subscription));
  await current.gate.refresh(
    scope,
    () => target,
    async () => executable,
    0,
  );
  expect(current.observeLogin).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      state: "signed-in",
      scope,
      holdGeneration: "hold-b",
      probeGeneration: 2,
    }),
  );
});

it("resumes only the current scope, generation and authorized workspace member", () => {
  const current = fixture();
  const scope = current.gate.scope(target.home);
  const alternateScope = current.gate.scope(path.join(directory, "profile-b"));
  const interrupted = { turnId: "turn-a", deviceId: "device-a" };
  const hold: ClaudeLoginHold = {
    generation: "hold-a",
    state: "held",
    sessions: [{ sessionId: target.id, workspaceId: target.workspaceId, interrupted }],
  };
  current.holds.set(scope, hold);
  expect(current.gate.resume(scope, hold.generation, target)).toBe(false);
  current.holds.set(scope, { ...hold, state: "resuming" });
  current.holds.set(alternateScope, { ...hold, state: "resuming" });
  expect(current.gate.resume(alternateScope, hold.generation, target)).toBe(false);
  expect(current.gate.resume(scope, "old-hold", target)).toBe(false);
  expect(current.gate.resume(scope, hold.generation, { ...target, id: "session-b" })).toBe(false);
  expect(
    current.gate.resume(scope, hold.generation, { ...target, workspaceId: "workspace-b" }),
  ).toBe(false);
  expect(current.host.resumeAfterLogin).not.toHaveBeenCalled();

  expect(current.gate.resume(scope, hold.generation, target)).toBe(true);
  expect(current.host.resumeAfterLogin).toHaveBeenCalledExactlyOnceWith(target.id, interrupted);
  expect(current.gate.blocked(target, "ordinary-item")).toBe(true);
  expect(current.gate.blocked(target, claudeLoginContinuationId(interrupted.turnId))).toBe(false);
});

it("settles only a continuation actually dispatched in the current hold generation", () => {
  const current = fixture();
  const scope = current.gate.scope(target.home);
  const interrupted = { turnId: "turn-a", deviceId: "device-a" };
  const hold: ClaudeLoginHold = {
    generation: "hold-a",
    state: "resuming",
    sessions: [{ sessionId: target.id, workspaceId: target.workspaceId, interrupted }],
  };
  current.holds.set(scope, hold);
  const id = claudeLoginContinuationId(interrupted.turnId);
  current.gate.recoveryDispatched(target, { id, requestId: "request-a" });
  current.holds.set(scope, { ...hold, generation: "hold-b" });
  current.gate.finished(target, "request-a", true);
  current.gate.finished(target, "request-not-dispatched", true);
  expect(current.observeLogin).not.toHaveBeenCalled();

  current.gate.recoveryDispatched(target, { id, requestId: "request-b" });
  current.gate.finished(target, "request-b", true);
  current.gate.finished(target, "request-b", true);
  expect(current.observeLogin).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      state: "continuation-finished",
      scope,
      holdGeneration: "hold-b",
      sessionId: target.id,
      turnId: interrupted.turnId,
      success: true,
    }),
  );
});
