import { statSync } from "node:fs";
import { join } from "node:path";
import { REMOTE_ERROR_CODES, RUNTIME_METHODS } from "@agentkib/runtime-protocol";
import { recordLocalRuntimeTrace } from "../../local-runtime-activity";
import { LOCAL_RUNTIME_TRACE_WORKER_METHOD } from "../../local-runtime-trace";
import { CodexAppServerTimeout, type CodexAppServerSession } from "./codex-app-server";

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
  const result = await read().catch((error: unknown) => {
    if (!startupProbe || !(error instanceof CodexAppServerTimeout)) return null;
    recordLocalRuntimeTrace({
      kind: "request",
      method:
        startupProbe === "quit-work"
          ? RUNTIME_METHODS.quitWorkResume
          : LOCAL_RUNTIME_TRACE_WORKER_METHOD,
      stage: startupProbe === "quit-work" ? "quit-work-account-timeout" : "worker-account-timeout",
      durationMs: performance.now() - started,
      outcome: "failed",
      reason: CODEX_AUTH_UNAVAILABLE,
    });
    // Only a cold read timeout is retryable. Keep the original credential
    // evidence until the retry completes so an account switch cannot authorize it.
    if (version === undefined || !sameCredentials()) return null;
    return read(4_000).catch(() => null);
  });
  const account = result && typeof result === "object" && "account" in result && result.account;
  if (
    !account ||
    typeof account !== "object" ||
    Array.isArray(account) ||
    !("type" in account) ||
    typeof account.type !== "string" ||
    !account.type ||
    !sameCredentials()
  ) {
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
