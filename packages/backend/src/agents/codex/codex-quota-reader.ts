import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import type { NativeQuotaReader, NativeQuotaSample, NativeQuotaWindow } from "../../native-quota";
import type { LocalAgentAccountStatus } from "../../local-runtime-ipc";
import { CodexAppServerError, CodexAppServerSession } from "./codex-app-server";
import { codexExecutable } from "./codex-executable";
import { codexSessionHome } from "./codex-sessions";
import { CODEX_ACCOUNT_LIMIT_METHOD, CODEX_ACCOUNT_LIMIT_PARAMS } from "./usage-limits";

const account = z.object({
  account: z
    .object({
      type: z.string(),
      email: z.string().nullish(),
      planType: z.string().nullish(),
      workspaceName: z.string().nullish(),
    })
    .nullable(),
});
const accountState = account.extend({ requiresOpenaiAuth: z.boolean().optional() });
const window = z.object({
  usedPercent: z.number(),
  windowDurationMins: z.number().int().positive().nullish(),
  resetsAt: z.number().positive().nullish(),
});
const limits = z.object({
  limitId: z.string().nullish(),
  limitName: z.string().nullish(),
  primary: window.nullish(),
  secondary: window.nullish(),
  credits: z.object({ balance: z.string().nullish(), unlimited: z.boolean() }).nullish(),
});
const rateLimits = z.object({
  rateLimits: limits,
  rateLimitsByLimitId: z.record(z.string(), limits).nullish(),
  accountId: z.string().nullish(),
});
const sessions = z.object({
  activeSessionId: z.string().nullish(),
  sessions: z.array(
    z.object({
      sessionId: z.string(),
      selectedWorkspaceAccountId: z.string().nullish(),
    }),
  ),
});

async function activeAccount(server: Pick<CodexAppServerSession, "request">) {
  const { account: profile } = account.parse(
    await server.request("account/read", { refreshToken: false }),
  );
  if (profile?.type !== "chatgpt") return { profile, workspace: null };
  try {
    const { activeSessionId, sessions: profiles } = sessions.parse(
      await server.request("accountSession/list", {}),
    );
    const selected = profiles.find(({ sessionId }) => sessionId === activeSessionId);
    return { profile, workspace: selected?.selectedWorkspaceAccountId ?? null, activeSessionId };
  } catch (error) {
    // Compatibility: Older app-servers can read an account without accountSession/list.
    if (error instanceof CodexAppServerError && error.code === -32601)
      return { profile, workspace: null };
    throw error;
  }
}

function quotaWindows(snapshot: z.infer<typeof limits>, scope?: string): NativeQuotaWindow[] {
  return [snapshot.primary, snapshot.secondary].flatMap((entry, index) =>
    entry
      ? [
          {
            kind: scope ? "weekly_scoped" : index === 0 ? "session" : "weekly",
            ...(scope && { scope }),
            ...(entry.windowDurationMins && { durationMinutes: entry.windowDurationMins }),
            usedPercent: entry.usedPercent,
            resetAtMs: entry.resetsAt == null ? null : entry.resetsAt * 1000,
          },
        ]
      : [],
  );
}

export async function readCodexQuota(
  server: Pick<CodexAppServerSession, "request">,
  signal: AbortSignal,
): ReturnType<NativeQuotaReader> {
  try {
    signal.throwIfAborted();
    const before = await activeAccount(server);
    if (!before.profile) return { state: "unavailable", reason: "not-signed-in" };
    if (before.profile.type !== "chatgpt") return { state: "unavailable", reason: "unsupported" };
    const read = rateLimits.parse(
      await server.request(CODEX_ACCOUNT_LIMIT_METHOD, CODEX_ACCOUNT_LIMIT_PARAMS),
    );
    const sampledAtMs = Date.now();
    const after = await activeAccount(server);
    signal.throwIfAborted();
    if (!after.profile) return { state: "unavailable", reason: "not-signed-in" };
    if (after.profile.type !== "chatgpt") return { state: "unavailable", reason: "unsupported" };
    if (
      JSON.stringify(before) !== JSON.stringify(after) ||
      (read.accountId && after.workspace && read.accountId !== after.workspace)
    )
      return { state: "unavailable", reason: "read-failed" };
    const primary = read.rateLimitsByLimitId?.codex ?? read.rateLimits;
    const windows = quotaWindows(primary);
    for (const [id, bucket] of Object.entries(read.rateLimitsByLimitId ?? {})) {
      if (id !== "codex" && id !== primary.limitId)
        windows.push(...quotaWindows(bucket, bucket.limitName || id));
    }
    const credits = primary.credits ?? read.rateLimits.credits;
    const remaining = credits?.balance?.trim() ? Number(credits.balance) : NaN;
    const sample: NativeQuotaSample = {
      sampledAtMs,
      accountKey: null,
      identity: {
        ...(after.profile.email && { accountEmail: after.profile.email }),
        ...(after.profile.planType && { plan: after.profile.planType }),
      },
      windows,
      ...(credits && {
        credits: {
          remaining: Number.isFinite(remaining) ? remaining : null,
          unlimited: credits.unlimited,
        },
      }),
    };
    return { state: "ready", sample };
  } catch (error) {
    return {
      state: "unavailable",
      reason:
        !signal.aborted && error instanceof CodexAppServerError && error.code === -32601
          ? "unsupported"
          : "read-failed",
    };
  }
}

export async function withCodexAccountServer<T>(
  executable: string,
  environment: NodeJS.ProcessEnv,
  signal: AbortSignal,
  read: (server: CodexAppServerSession) => Promise<T>,
  onCloseError?: (error: unknown) => void,
): Promise<T> {
  let directory: string | undefined;
  let server: CodexAppServerSession | undefined;
  const stop = () => void server?.close().catch(() => undefined);
  try {
    signal.throwIfAborted();
    directory = await mkdtemp(path.join(tmpdir(), "agentkib-codex-quota-"));
    signal.throwIfAborted();
    signal.addEventListener("abort", stop, { once: true });
    server = await CodexAppServerSession.start(
      executable,
      directory,
      codexSessionHome(environment),
      environment,
      undefined,
      (started) => {
        server = started;
      },
    );
    return await read(server);
  } finally {
    signal.removeEventListener("abort", stop);
    await server?.close().catch((error: unknown) => onCloseError?.(error));
    if (directory) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}

export function createCodexQuotaReader(environment: NodeJS.ProcessEnv): NativeQuotaReader {
  return async (cancel) => {
    const signal = AbortSignal.any([cancel, AbortSignal.timeout(15_000)]);
    const executable = codexExecutable(environment);
    if (!executable) return { state: "unavailable", reason: "not-installed" };
    return withCodexAccountServer(executable, environment, signal, (server) =>
      readCodexQuota(server, signal),
    ).catch(() => ({ state: "unavailable", reason: "read-failed" }));
  };
}

/** Account-only desktop probe. Do not read limits, workspace selections or return account details. */
export async function readCodexAccountState(
  executable: string,
  environment: NodeJS.ProcessEnv,
): Promise<LocalAgentAccountStatus["state"]> {
  const signal = AbortSignal.timeout(5_000);
  return withCodexAccountServer(executable, environment, signal, async (server) => {
    const { account: profile, requiresOpenaiAuth } = accountState.parse(
      await server.request("account/read", { refreshToken: false }),
    );
    signal.throwIfAborted();
    if (profile === null) return requiresOpenaiAuth === false ? "external" : "signed-out";
    return profile.type === "chatgpt" ? "signed-in" : "external";
  }).catch(() => "unknown");
}
