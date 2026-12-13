import { useCallback, useMemo, useRef } from "react";
import { useQueries, type QueryClient } from "@tanstack/react-query";
import type {
  LocalAgentAccountLaunch,
  LocalAgentAccountProvider,
  LocalAgentAccountStatus,
} from "@agentkib/backend/local-runtime-ipc";
import { queryDefaults, useOptionalQueryClient } from "@/core/query-client";
import type { ConversationSessionSummary } from "@/core/types";
import { useOptionalSessionHub } from "@/features/sessions/SessionHubContext";
import { AGENT_ACCOUNT_PROVIDERS, isAgentAccountProvider } from "./agent-account-login-reasons";

export { AGENT_ACCOUNT_PROVIDERS, isAgentAccountProvider };

export type AgentAccountBlockingReason =
  | "running-turn"
  | "active-lease"
  | "intent-unsettled"
  | "codex-native-queue"
  | "login-in-progress";

/**
 * Extends the current origin/main IPC status with optional forward-compatible fields
 * for K5 Antigravity auth-root and authoritative host busy guards.
 */
export type AgentAccountStatusSnapshot = LocalAgentAccountStatus & {
  authRoot?: {
    present: boolean;
    source?: "default-gemini-dir" | "custom-gemini-dir";
    leaseState?: "none" | "intent" | "active" | "retired";
  };
  blocking?: {
    reason: AgentAccountBlockingReason;
    count?: number;
  };
};

export type RunningWorkSummary = {
  count: number;
  sessions: ReadonlyArray<{ id: string; title: string | null }>;
};

export type RunningWorkByAgent = Partial<Record<LocalAgentAccountProvider, RunningWorkSummary>>;

export type AccountActionState =
  | { kind: "disabled-policy" }
  | {
      kind: "blocked-running";
      reason: AgentAccountBlockingReason;
      count: number;
    }
  | { kind: "loading" }
  | { kind: "unavailable" }
  | { kind: "ready" };

const RUNNING_CONTINUATION_STATUSES = new Set([
  "running",
  "starting",
  "awaiting-approval",
  "waiting-input",
]);

export const agentAccountKeys = {
  root: ["settings", "agent-accounts"] as const,
  provider: (agent: LocalAgentAccountProvider) => ["settings", "agent-accounts", agent] as const,
};

export function hasDesktopAgentAccount(): boolean {
  return typeof globalThis.window?.agentkibDesktop?.home?.agentAccount === "function";
}

export async function readAgentAccountStatus(
  agent: LocalAgentAccountProvider,
): Promise<AgentAccountStatusSnapshot> {
  const invoke = globalThis.window?.agentkibDesktop?.home?.agentAccount;
  if (typeof invoke !== "function") {
    throw new Error("Desktop agent account bridge is unavailable");
  }
  const reply = await invoke({ agent, action: "status" });
  if (!reply || typeof reply !== "object" || !("state" in reply)) {
    throw new Error("Invalid agent account status response");
  }
  return reply as AgentAccountStatusSnapshot;
}

export async function launchAgentAccountLogin(
  agent: LocalAgentAccountProvider,
): Promise<LocalAgentAccountLaunch> {
  const invoke = globalThis.window?.agentkibDesktop?.home?.agentAccount;
  if (typeof invoke !== "function") {
    throw new Error("Desktop agent account bridge is unavailable");
  }
  const reply = await invoke({ agent, action: "login" });
  if (!reply || typeof reply !== "object" || !("started" in reply)) {
    throw new Error("Invalid agent account login response");
  }
  return reply as LocalAgentAccountLaunch;
}

export function isSessionActiveForAccountGuard(
  session: Pick<
    ConversationSessionSummary,
    "agent" | "remote" | "archived" | "continuation" | "externalTurn"
  >,
): boolean {
  if (session.remote || session.archived) return false;
  if (!isAgentAccountProvider(session.agent)) return false;
  const status = session.continuation?.status;
  if (status && RUNNING_CONTINUATION_STATUSES.has(status)) return true;
  if ((session.continuation?.backgroundTasks ?? 0) > 0) return true;
  if (session.externalTurn?.status === "running") return true;
  return false;
}

/** Collects local running sessions per Agent provider for hard-blocking login actions. */
export function runningWorkByAgent(
  sessions: readonly ConversationSessionSummary[],
): RunningWorkByAgent {
  const grouped: Partial<
    Record<LocalAgentAccountProvider, Map<string, { id: string; title: string | null }>>
  > = {};
  for (const session of sessions) {
    if (!isSessionActiveForAccountGuard(session)) continue;
    const provider = session.agent as LocalAgentAccountProvider;
    const bucket = grouped[provider] ?? new Map<string, { id: string; title: string | null }>();
    if (!bucket.has(session.id)) {
      bucket.set(session.id, { id: session.id, title: session.title ?? null });
    }
    grouped[provider] = bucket;
  }
  const result: RunningWorkByAgent = {};
  for (const [provider, bucket] of Object.entries(grouped)) {
    if (!bucket || bucket.size === 0) continue;
    result[provider as LocalAgentAccountProvider] = {
      count: bucket.size,
      sessions: [...bucket.values()],
    };
  }
  return result;
}

export function resolveAccountActionState({
  disabledByPolicy,
  runningCount,
  status,
  loading,
}: {
  disabledByPolicy: boolean;
  runningCount: number;
  status?: AgentAccountStatusSnapshot;
  loading: boolean;
}): AccountActionState {
  if (disabledByPolicy) return { kind: "disabled-policy" };
  if (runningCount > 0) {
    return { kind: "blocked-running", reason: "running-turn", count: runningCount };
  }
  if (status?.blocking) {
    return {
      kind: "blocked-running",
      reason: status.blocking.reason,
      count: status.blocking.count ?? 0,
    };
  }
  if (status?.authRoot?.leaseState === "active") {
    return { kind: "blocked-running", reason: "active-lease", count: 0 };
  }
  if (status?.authRoot?.leaseState === "intent") {
    return { kind: "blocked-running", reason: "intent-unsettled", count: 0 };
  }
  if (loading && !status) return { kind: "loading" };
  if (!status?.loginAvailable) return { kind: "unavailable" };
  return { kind: "ready" };
}

const EMPTY_SESSIONS: readonly ConversationSessionSummary[] = [];

/**
 * Reads local desktop sessions from explicit props or SessionHubContext so both
 * Settings and inline creation/assignment flows observe live running sessions.
 */
export function useObservedLocalSessions(
  explicitSessions?: readonly ConversationSessionSummary[],
): readonly ConversationSessionSummary[] {
  const hub = useOptionalSessionHub();
  return explicitSessions ?? hub?.sessions ?? EMPTY_SESSIONS;
}

export function useAgentAccountStatuses({
  enabled = true,
  providers = AGENT_ACCOUNT_PROVIDERS,
}: {
  enabled?: boolean;
  providers?: readonly LocalAgentAccountProvider[];
} = {}) {
  const queryClient = useOptionalQueryClient();
  const available = enabled && hasDesktopAgentAccount();
  const queries = useQueries(
    {
      queries: providers.map((agent) => ({
        ...queryDefaults,
        queryKey: agentAccountKeys.provider(agent),
        queryFn: () => readAgentAccountStatus(agent),
        enabled: available,
        staleTime: 0,
        retry: false,
      })),
    },
    queryClient,
  );

  const byAgent = useMemo(() => {
    const entries: Partial<
      Record<
        LocalAgentAccountProvider,
        {
          data?: AgentAccountStatusSnapshot;
          isPending: boolean;
          isFetching: boolean;
          isError: boolean;
          error: unknown;
        }
      >
    > = {};
    providers.forEach((agent, index) => {
      const query = queries[index];
      if (!query) return;
      entries[agent] = {
        data: query.data,
        isPending: query.isPending,
        isFetching: query.isFetching,
        isError: query.isError,
        error: query.error,
      };
    });
    return entries;
  }, [providers, queries]);

  const refreshingRef = useRef(false);
  const refreshAll = useCallback(async () => {
    if (!available || refreshingRef.current) return;
    refreshingRef.current = true;
    try {
      await Promise.allSettled(
        providers.map((agent) =>
          queryClient.refetchQueries(
            { queryKey: agentAccountKeys.provider(agent), exact: true },
            { cancelRefetch: false },
          ),
        ),
      );
    } finally {
      refreshingRef.current = false;
    }
  }, [available, providers, queryClient]);

  const refreshProvider = useCallback(
    async (agent: LocalAgentAccountProvider) => {
      if (!available) return;
      await queryClient.refetchQueries(
        { queryKey: agentAccountKeys.provider(agent), exact: true },
        { cancelRefetch: false },
      );
    },
    [available, queryClient],
  );

  const isFetchingAny = queries.some((query) => query.isFetching);

  return {
    available,
    byAgent,
    isFetchingAny,
    refreshAll,
    refreshProvider,
  };
}

export async function invalidateAgentAccountStatuses(
  queryClient: QueryClient,
  agent?: LocalAgentAccountProvider,
) {
  await queryClient.invalidateQueries({
    queryKey: agent ? agentAccountKeys.provider(agent) : agentAccountKeys.root,
  });
}
