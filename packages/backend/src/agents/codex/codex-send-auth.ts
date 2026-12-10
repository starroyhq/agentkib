import { statSync } from "node:fs";
import { join } from "node:path";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { recordLocalRuntimeTrace } from "../../local-runtime-activity";
import type { CodexAccountReadFailure } from "../../local-runtime-trace";
import {
  CodexAppServerDisconnected,
  CodexAppServerError,
  CodexAppServerTimeout,
  type CodexAppServerSession,
} from "./codex-app-server";

export const CODEX_AUTH_UNAVAILABLE = REMOTE_ERROR_CODES.accountUnavailable;
export const CODEX_ACCOUNT_READ = "account/read";
export const CODEX_ACCOUNT_READ_PARAMS = { refreshToken: false };

export type CodexAccountStartupProbe = "quit-work" | "worker-send";

export function codexCredentialVersion(home: string): string | undefined {
  try {
    const file = statSync(join(home, "auth.json"), { bigint: true, throwIfNoEntry: false });
    return [home, file?.dev, file?.ino, file?.mtimeNs, file?.ctimeNs, file?.size].join("\0");
  } catch {
    return undefined;
  }
}

const verified = new WeakMap<object, { version: string; until: number }>();
const generations = new WeakMap<object, object>();

export function invalidateCodexSendAccount(scope: object) {
  verified.delete(scope);
  generations.set(scope, {});
}

async function accountReadFailure(
  read: () => Promise<unknown>,
): Promise<CodexAccountReadFailure | undefined> {
  let result: unknown;
  try {
    result = await read();
  } catch (error) {
    if (error instanceof CodexAppServerTimeout) return { reason: "timeout" };
    if (error instanceof CodexAppServerDisconnected) return { reason: "disconnected" };
    if (error instanceof CodexAppServerError) return { reason: "rpc-error", rpcCode: error.code };
    return { reason: "read-error" };
  }
  if (!result || typeof result !== "object" || !("account" in result))
    return { reason: "invalid-response" };
  const { account } = result;
  if (account === null) return { reason: "not-logged-in" };
  if (
    !account ||
    typeof account !== "object" ||
    Array.isArray(account) ||
    !("type" in account) ||
    typeof account.type !== "string" ||
    !account.type
  )
    return { reason: "invalid-response" };
}

/** Only successful official reads are reusable. Keychain changes may have no file watermark. */
export async function assertCodexSendAccount(
  scope: object,
  home: string,
  read: (timeoutMs?: number) => Promise<unknown>,
  startupProbe?: CodexAccountStartupProbe,
): Promise<void> {
  const version = codexCredentialVersion(home);
  const cached = verified.get(scope);
  if (cached && cached.version === version && cached.until > performance.now()) return;
  verified.delete(scope);
  const generation = generations.get(scope);
  const sameCredentials = () =>
    version === codexCredentialVersion(home) && generations.get(scope) === generation;
  const started = performance.now();
  let failure = await accountReadFailure(read);
  const trace = { kind: "codex-account-read" as const, startupProbe };
  // Only a cold read timeout is retryable. Keep the original credential
  // evidence until the retry completes so an account switch cannot authorize it.
  if (
    failure?.reason === "timeout" &&
    startupProbe !== undefined &&
    version !== undefined &&
    sameCredentials()
  ) {
    recordLocalRuntimeTrace({
      ...trace,
      durationMs: performance.now() - started,
      attempt: 1,
      outcome: "retrying",
      reason: "timeout",
    });
    const retriedAt = performance.now();
    failure = await accountReadFailure(() => read(4_000));
    if (!failure && !sameCredentials()) failure = { reason: "credentials-changed" };
    recordLocalRuntimeTrace({
      ...trace,
      durationMs: performance.now() - retriedAt,
      attempt: 2,
      ...(failure
        ? ({ outcome: "failed", ...failure } as const)
        : ({ outcome: "recovered" } as const)),
    });
  } else {
    if (!failure && !sameCredentials()) failure = { reason: "credentials-changed" };
    if (failure)
      recordLocalRuntimeTrace({
        ...trace,
        durationMs: performance.now() - started,
        attempt: 1,
        outcome: "failed",
        ...failure,
      });
  }
  if (failure) {
    invalidateCodexSendAccount(scope);
    throw new Error(CODEX_AUTH_UNAVAILABLE);
  }
  if (version !== undefined) verified.set(scope, { version, until: performance.now() + 2_000 });
}

export function assertCodexRunnerAccount(
  session: Pick<CodexAppServerSession, "request">,
  home: string,
  startupProbe?: CodexAccountStartupProbe,
): Promise<void> {
  return assertCodexSendAccount(
    session,
    home,
    (timeoutMs = 2_500) =>
      session.request(CODEX_ACCOUNT_READ, CODEX_ACCOUNT_READ_PARAMS, undefined, timeoutMs),
    startupProbe,
  );
}
