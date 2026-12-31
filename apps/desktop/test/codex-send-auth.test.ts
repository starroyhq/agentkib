import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
  CodexAppServerDisconnected,
  CodexAppServerError,
  CodexAppServerTimeout,
} from "../../../packages/backend/src/agents/codex/codex-app-server";
import {
  assertCodexRunnerAccount,
  assertCodexSendAccount,
  invalidateCodexSendAccount,
} from "../../../packages/backend/src/agents/codex/codex-send-auth";
import * as runtimeActivity from "../../../packages/backend/src/local-runtime-activity";
import { parseLocalRuntimeTraceRow } from "../../../packages/backend/src/local-runtime-trace";

const account = { account: { type: "chatgpt", email: "private-email" } };

async function probe() {
  const home = await mkdtemp(path.join(tmpdir(), "ak-codex-account-read-"));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const trace = vi.spyOn(runtimeActivity, "recordLocalRuntimeTrace");
  const rows = () =>
    trace.mock.calls.map(([event]) => parseLocalRuntimeTraceRow({ v: 1, at: 1, ...event }));
  return { home, rows };
}

afterEach(() => vi.restoreAllMocks());

it.each([
  ["rpc-error", new CodexAppServerError({ code: -32603, message: "private-message" }), -32603],
  ["read-error", new Error("private-message"), undefined],
  ["disconnected", new CodexAppServerDisconnected("private-connection-detail"), undefined],
  ["not-logged-in", { account: null }, undefined],
  ["not-logged-in", { account: null, requiresOpenaiAuth: false }, undefined],
  ["invalid-response", { account: { email: "private-email" } }, undefined],
] as const)(
  "classifies a non-retryable Codex account read as %s",
  async (reason, value, rpcCode) => {
    const { home, rows } = await probe();
    const read = vi.fn(async () => {
      if (value instanceof Error) throw value;
      return value;
    });
    await expect(assertCodexSendAccount({}, home, read, "worker-send")).rejects.toThrow(
      "account_unavailable",
    );
    expect(read).toHaveBeenCalledOnce();
    expect(rows()).toEqual([
      expect.objectContaining({
        kind: "codex-account-read",
        attempt: 1,
        outcome: "failed",
        reason,
        ...(rpcCode !== undefined && { rpcCode }),
      }),
    ]);
    expect(JSON.stringify(rows())).not.toMatch(/private|ak-codex-account-read-/);
  },
);

it.each([true, false])(
  "records a timed-out Codex probe and checks the retry result (recovers %s)",
  async (recovers) => {
    const { home, rows } = await probe();
    const read = vi
      .fn<(timeout?: number) => Promise<unknown>>()
      .mockRejectedValueOnce(new CodexAppServerTimeout());
    if (recovers) read.mockResolvedValueOnce(account);
    else read.mockRejectedValueOnce(new CodexAppServerTimeout());
    const result = assertCodexSendAccount({}, home, read, "quit-work");
    if (recovers) await expect(result).resolves.toBeUndefined();
    else await expect(result).rejects.toThrow("account_unavailable");
    expect(read.mock.calls).toEqual([[], [4_000]]);
    expect(rows()).toEqual([
      expect.objectContaining({
        kind: "codex-account-read",
        attempt: 1,
        outcome: "retrying",
        reason: "timeout",
        startupProbe: "quit-work",
      }),
      expect.objectContaining({
        kind: "codex-account-read",
        attempt: 2,
        outcome: recovers ? "recovered" : "failed",
        ...(!recovers && { reason: "timeout" }),
      }),
    ]);
  },
);

it("logs changed Codex credentials on ordinary reads without retrying", async () => {
  const { home, rows } = await probe();
  const read = vi.fn(async () => {
    await writeFile(path.join(home, "auth.json"), "private-value");
    return account;
  });
  await expect(assertCodexSendAccount({}, home, read)).rejects.toThrow("account_unavailable");
  expect(read).toHaveBeenCalledOnce();
  expect(rows()).toEqual([
    expect.objectContaining({
      kind: "codex-account-read",
      attempt: 1,
      outcome: "failed",
      reason: "credentials-changed",
    }),
  ]);
});

it("refuses a successful retry when the credential file changes during the read", async () => {
  const { home, rows } = await probe();
  await writeFile(path.join(home, "auth.json"), "private-initial");
  const read = vi.fn(async (timeout?: number) => {
    if (timeout === undefined) throw new CodexAppServerTimeout();
    await writeFile(path.join(home, "auth.json"), "private-replacement");
    return account;
  });
  await expect(assertCodexSendAccount({}, home, read, "worker-send")).rejects.toThrow(
    "account_unavailable",
  );
  expect(read.mock.calls).toEqual([[], [4_000]]);
  expect(rows()).toMatchObject([
    { attempt: 1, outcome: "retrying", reason: "timeout", startupProbe: "worker-send" },
    { attempt: 2, outcome: "failed", reason: "credentials-changed", startupProbe: "worker-send" },
  ]);
});

it("requires a fresh external-provider observation for each managed dispatch", async () => {
  const { home, rows } = await probe();
  const session = {
    request: vi
      .fn()
      .mockResolvedValueOnce({ account: null, requiresOpenaiAuth: false })
      .mockResolvedValueOnce({ account: null, requiresOpenaiAuth: true }),
  };
  const authorize = () => assertCodexRunnerAccount(session, home, { allowExternal: true });
  await expect(authorize()).resolves.toBeUndefined();
  await expect(authorize()).rejects.toThrow("account_unavailable");
  expect(session.request).toHaveBeenCalledTimes(2);
  expect(rows()).toMatchObject([{ attempt: 1, outcome: "failed", reason: "not-logged-in" }]);
});

it("clears the cached account when workspace routing becomes ready", async () => {
  const { home } = await probe();
  const scope = {};
  const read = vi.fn().mockResolvedValueOnce(account).mockResolvedValueOnce({ account: null });
  await assertCodexSendAccount(scope, home, read);
  await assertCodexSendAccount(scope, home, read);
  expect(read).toHaveBeenCalledOnce();

  invalidateCodexSendAccount(scope, "workspaceRoutingReady");

  await expect(assertCodexSendAccount(scope, home, read)).rejects.toThrow("account_unavailable");
  expect(read).toHaveBeenCalledTimes(2);
});

it("preserves a model observation refusal after a successful runner login read", async () => {
  const { home, rows } = await probe();
  const runner = {
    request: vi
      .fn()
      .mockResolvedValueOnce(account)
      .mockResolvedValueOnce(account)
      .mockResolvedValueOnce({
        account: null,
        requiresOpenaiAuth: true,
      }),
  };
  const rejectObservation = vi.fn(() => {
    throw new Error("model-unverified");
  });
  const observeFailure = vi.fn();
  // A populated login cache must not skip a check that has its own model evidence.
  await assertCodexRunnerAccount(runner, home);
  await expect(
    assertCodexRunnerAccount(
      runner,
      home,
      { startupProbe: "quit-work" },
      {
        read: rejectObservation,
        fail: observeFailure,
      },
    ),
  ).rejects.toThrow("model-unverified");
  expect(rows()).toEqual([]);
  await expect(assertCodexRunnerAccount(runner, home)).rejects.toThrow("account_unavailable");
  expect(runner.request).toHaveBeenCalledTimes(3);
  expect(rejectObservation).toHaveBeenCalledExactlyOnceWith(account);
  expect(observeFailure).toHaveBeenCalledTimes(1);
});
