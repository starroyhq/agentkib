import { statSync, type BigIntStats } from "node:fs";
import { join } from "node:path";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { recordLocalRuntimeTrace } from "../../local-runtime-activity";
import type { CodexAccountReadFailure } from "../../local-runtime-trace";
import { pathIdentity } from "../../paths";
import { observeReadDeliveryFile } from "../../sessions/read-delivery-executable";
import {
  CodexAppServerDisconnected,
  CodexAppServerError,
  CodexAppServerTimeout,
  codexAccountUpdateChangesIdentity,
  type CodexAppServerSession,
} from "./codex-app-server";

export const CODEX_AUTH_UNAVAILABLE = REMOTE_ERROR_CODES.accountUnavailable;
export const CODEX_ACCOUNT_READ = "account/read";
export const CODEX_ACCOUNT_READ_PARAMS = { refreshToken: false };

export type CodexAccountStartupProbe = "quit-work" | "worker-send";

export function codexCredentialVersionForStat(home: string, file?: BigIntStats): string {
  return [home, file?.dev, file?.ino, file?.mtimeNs, file?.ctimeNs, file?.size].join("\0");
}

export type CodexCredentialSample = Partial<ReturnType<typeof observeReadDeliveryFile>>;
type CredentialObserver = (sample: CodexCredentialSample) => void;
const credentialObservers = new Map<string, Set<CredentialObserver>>();

export function watchCodexCredentialSamples(home: string, observe: CredentialObserver): () => void {
  const key = pathIdentity(home);
  const observers = credentialObservers.get(key) ?? new Set<CredentialObserver>();
  observers.add(observe);
  credentialObservers.set(key, observers);
  return () => {
    observers.delete(observe);
    if (!observers.size) credentialObservers.delete(key);
  };
}

export function sampleCodexCredentialFile(
  home: string,
  observers = credentialObservers.get(pathIdentity(home)),
): CodexCredentialSample {
  let sample: CodexCredentialSample;
  try {
    sample = observeReadDeliveryFile(join(home, "auth.json"));
  } catch {
    // The missing comparison must never be treated as a known account change.
    sample = {};
  }
  for (const observe of observers ?? []) observe(sample);
  return sample;
}

export function codexCredentialSampleVersion(
  home: string,
  sample: CodexCredentialSample,
): string | undefined {
  if (sample.absent || sample.stat) return codexCredentialVersionForStat(home, sample.stat);
}

export function codexCredentialVersion(home: string): string | undefined {
  const observers = credentialObservers.size
    ? credentialObservers.get(pathIdentity(home))
    : undefined;
  // Existing quota, catalog and send reads publish the very sample they consumed.
  if (observers)
    return codexCredentialSampleVersion(home, sampleCodexCredentialFile(home, observers));
  try {
    return codexCredentialVersionForStat(
      home,
      statSync(join(home, "auth.json"), { bigint: true, throwIfNoEntry: false }),
    );
  } catch {
    return undefined;
  }
}

const verified = new WeakMap<object, { version: string; until: number }>();
const generations = new WeakMap<object, object>();

export function captureCodexSendAccountGeneration(scope: object): () => boolean {
  const generation = generations.get(scope);
  return () => generations.get(scope) === generation;
}

export function invalidateCodexSendAccount(scope: object, reason?: unknown) {
  verified.delete(scope);
  // Codex emits this after discovering routing for the same authenticated owner.
  if (codexAccountUpdateChangesIdentity(reason)) generations.set(scope, {});
}

type AccountRead = "external" | CodexAccountReadFailure | undefined;

async function readCodexAccount(
  read: () => Promise<unknown>,
  allowExternal: boolean,
): Promise<AccountRead> {
  let result: unknown;
  try {
    result = await read();
  } catch (error) {
    if (error instanceof CodexAppServerTimeout) return { reason: "timeout" };
    if (error instanceof CodexAppServerDisconnected) return { reason: "disconnected" };
    if (error instanceof CodexAppServerError) return { reason: "rpc-error", rpcCode: error.code };
    return { reason: "read-error" };
  }
  if (!result || typeof result !== "object" || Array.isArray(result) || !("account" in result))
    return { reason: "invalid-response" };
  const { account } = result;
  if (account === null)
    return allowExternal && "requiresOpenaiAuth" in result && result.requiresOpenaiAuth === false
      ? "external"
      : { reason: "not-logged-in" };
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

async function verifyCodexSendAccount(
  scope: object,
  home: string,
  read: (timeoutMs?: number) => Promise<unknown>,
  startupProbe?: CodexAccountStartupProbe,
  allowExternal = false,
  acceptObservation?: (value: unknown) => void,
  noteFailure?: (failure: CodexAccountReadFailure) => void,
): Promise<void> {
  const version = codexCredentialVersion(home);
  const cached = verified.get(scope);
  if (
    !acceptObservation &&
    cached &&
    cached.version === version &&
    cached.until > performance.now()
  )
    return;
  verified.delete(scope);
  const currentGeneration = captureCodexSendAccountGeneration(scope);
  const sameCredentials = () => version === codexCredentialVersion(home) && currentGeneration();
  const checkCredentials = (account: AccountRead): AccountRead =>
    (!account || account === "external") && !sameCredentials()
      ? { reason: "credentials-changed" }
      : account;
  let rejectedObservation: { error: unknown } | undefined;
  const readWithObservation = async (...args: Parameters<typeof read>) => {
    const value = await read(...args);
    if (acceptObservation && sameCredentials()) {
      try {
        acceptObservation(value);
      } catch (error) {
        // A trusted suitability check can reject an otherwise successful account read.
        rejectedObservation = { error };
      }
    }
    return value;
  };
  const started = performance.now();
  let account = await readCodexAccount(readWithObservation, allowExternal);
  const trace = { kind: "codex-account-read" as const, startupProbe };
  // Only a cold read timeout is retryable. Keep the original credential
  // evidence until the retry completes so an account switch cannot authorize it.
  if (
    account &&
    account !== "external" &&
    account.reason === "timeout" &&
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
    account = checkCredentials(
      await readCodexAccount(() => readWithObservation(4_000), allowExternal),
    );
    recordLocalRuntimeTrace({
      ...trace,
      durationMs: performance.now() - retriedAt,
      attempt: 2,
      ...(account && account !== "external"
        ? ({ outcome: "failed", ...account } as const)
        : ({ outcome: "recovered" } as const)),
    });
  } else {
    account = checkCredentials(account);
    if (account && account !== "external")
      recordLocalRuntimeTrace({
        ...trace,
        durationMs: performance.now() - started,
        attempt: 1,
        outcome: "failed",
        ...account,
      });
  }
  if (account && account !== "external") {
    invalidateCodexSendAccount(scope);
    noteFailure?.(account);
    throw new Error(CODEX_AUTH_UNAVAILABLE);
  }
  if (rejectedObservation) throw rejectedObservation.error;
  // An external provider's exemption applies to this read of the writer.
  if (account === undefined && version !== undefined)
    verified.set(scope, { version, until: performance.now() + 2_000 });
}

/** Only successful official reads are reusable. Keychain changes may have no file watermark. */
export async function assertCodexSendAccount(
  scope: object,
  home: string,
  read: (timeoutMs?: number) => Promise<unknown>,
  startupProbe?: CodexAccountStartupProbe,
  allowExternal = false,
): Promise<void> {
  return verifyCodexSendAccount(scope, home, read, startupProbe, allowExternal);
}

export type CodexStartupAccountCheck = {
  startupProbe?: CodexAccountStartupProbe;
  allowExternal?: boolean;
  quitWitness?: boolean;
};

export async function readFreshCodexRunnerAccount(
  session: Pick<CodexAppServerSession, "request">,
  home: string,
  options: CodexStartupAccountCheck,
  note: (value: unknown) => void,
  noteFailure?: (failure: CodexAccountReadFailure) => void,
): Promise<unknown> {
  let observation: unknown;
  await verifyCodexSendAccount(
    session,
    home,
    (timeout = 2_500) =>
      session.request(CODEX_ACCOUNT_READ, CODEX_ACCOUNT_READ_PARAMS, undefined, timeout),
    options.startupProbe,
    options.allowExternal,
    (value) => {
      observation = value;
      note(value);
    },
    noteFailure,
  );
  return observation;
}

export function assertCodexRunnerAccount(
  session: Pick<CodexAppServerSession, "request">,
  home: string,
  options: CodexStartupAccountCheck = {},
  observation?: { read: (value: unknown) => void; fail: () => void },
): Promise<void> {
  return verifyCodexSendAccount(
    session,
    home,
    (timeoutMs = 2_500) =>
      session.request(CODEX_ACCOUNT_READ, CODEX_ACCOUNT_READ_PARAMS, undefined, timeoutMs),
    options.startupProbe,
    options.allowExternal,
    observation?.read,
  ).catch((error: unknown) => {
    observation?.fail();
    throw error;
  });
}
