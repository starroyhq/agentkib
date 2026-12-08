import { statSync } from "node:fs";
import { join } from "node:path";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";

export const CODEX_AUTH_UNAVAILABLE = REMOTE_ERROR_CODES.accountUnavailable;
export const CODEX_ACCOUNT_READ = "account/read";
export const CODEX_ACCOUNT_READ_PARAMS = { refreshToken: false };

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
  read: () => Promise<unknown>,
): Promise<void> {
  const version = codexCredentialVersion(home);
  const cached = verified.get(scope);
  if (cached && cached.version === version && cached.until > performance.now()) return;
  verified.delete(scope);
  const generation = generations.get(scope);
  const result = await read().catch(() => null);
  const account = result && typeof result === "object" && "account" in result && result.account;
  if (
    !account ||
    typeof account !== "object" ||
    Array.isArray(account) ||
    !("type" in account) ||
    typeof account.type !== "string" ||
    !account.type ||
    version !== codexCredentialVersion(home) ||
    generations.get(scope) !== generation
  ) {
    invalidateCodexSendAccount(scope);
    throw new Error(CODEX_AUTH_UNAVAILABLE);
  }
  if (version !== undefined) verified.set(scope, { version, until: performance.now() + 2_000 });
}
