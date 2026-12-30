import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useMutationState } from "@tanstack/react-query";
import { subscribeSessionForegroundRefresh } from "@agentkib/session-ui";
import { Button } from "@agentkib/ui/button";
import { useOptionalQueryClient } from "@/core/query-client";
import { toast } from "sonner";
import type {
  LocalAgentAccountLaunch,
  LocalAgentAccountProvider,
} from "@agentkib/backend/local-runtime-ipc";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { AGENT_LABELS } from "@/core/agents";
import type { AgentInstallation, ConversationSessionSummary } from "@/core/types";
import { useI18n } from "@/core/useI18n";
import { AgentIcon } from "@/features/agents/AgentIcon";
import { homeKeys } from "@/features/home/home-query";
import {
  AGENT_ACCOUNT_PROFILES,
  AccountLoginScope,
  invalidateAgentAccountStatuses,
  readCachedAccountQuery,
  resolveAccountActionState,
  resolveUnavailableHintKey,
  useAgentAccountStatuses,
  EMPTY_LOCAL_SESSIONS,
  hasDesktopAgentAccount,
  launchAgentAccountLogin,
  runningWorkByAgent,
  type AgentAccountBlockingReason,
  type AgentAccountStatusSnapshot,
} from "./agent-account-query";

export type AgentAccountLoginOutcome =
  | { status: "launched"; started: LocalAgentAccountLaunch["started"] }
  | { status: "blocked-running"; count: number }
  | { status: "failed" };

interface PendingConfirmation {
  agent: LocalAgentAccountProvider;
  currentState?: AgentAccountStatusSnapshot["state"];
  trigger?: HTMLElement;
}

export function blockingDescription(
  reason: AgentAccountBlockingReason,
  count: number,
  tr: ReturnType<typeof useI18n>["tr"],
) {
  if (reason === "active-lease") return tr("settings.accounts.blocked.activeLease");
  if (reason === "intent-unsettled") return tr("settings.accounts.blocked.intentUnsettled");
  if (reason === "codex-native-queue") return tr("settings.accounts.blocked.codexQueue");
  if (reason === "login-in-progress") return tr("settings.accounts.blocked.loginInProgress");
  return count > 0
    ? tr("settings.accounts.blocked.runningCount", { count })
    : tr("settings.accounts.blocked.running");
}

const launchKey = ["agent-account-login"] as const;

// The IPC bridge can wrap a host refusal. Never display an untrusted error message.
function refusalReason(error: unknown): AgentAccountBlockingReason | undefined {
  if (!(error instanceof Error)) return;
  const code = error.message.split(": ").at(-1);
  switch (code) {
    case "active-lease":
    case "intent-unsettled":
    case "codex-native-queue":
    case "running-turn":
    case "login-in-progress":
      return code;
  }
}

export function useAgentAccountLogin({
  sessions: explicitSessions,
  disabledProviders,
  onLaunchRequested,
  onLaunched,
  onOutcome,
}: {
  sessions?: readonly ConversationSessionSummary[];
  disabledProviders?: ReadonlySet<string>;
  onLaunchRequested?: (agent: LocalAgentAccountProvider) => void;
  onLaunched?: (
    agent: LocalAgentAccountProvider,
    launch: LocalAgentAccountLaunch,
  ) => void | Promise<void>;
  onOutcome?: (agent: LocalAgentAccountProvider, outcome: AgentAccountLoginOutcome) => void;
} = {}) {
  const { tr } = useI18n();
  const client = useOptionalQueryClient();
  const scope = useContext(AccountLoginScope);
  const sessions = scope?.sessions ?? explicitSessions ?? EMPTY_LOCAL_SESSIONS;
  const disabled = disabledProviders ?? scope?.disabled;
  const runningByAgent = useMemo(() => runningWorkByAgent(sessions), [sessions]);
  const runningCountFor = (agent: LocalAgentAccountProvider) => runningByAgent[agent]?.count ?? 0;
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [pending, setPending] = useState<PendingConfirmation | null>(null);
  const launch = useMutation(
    {
      mutationKey: launchKey,
      mutationFn: launchAgentAccountLogin,
      networkMode: "always",
      retry: false,
    },
    client,
  );
  const launching = useMutationState(
    {
      filters: { mutationKey: launchKey, status: "pending" },
      select: (mutation) => mutation.state.variables,
    },
    client,
  );

  // Re-read the cache on both clicks. It may change before React delivers
  // notifications to the row or while the confirmation dialog is open.
  function canLaunch(agent: LocalAgentAccountProvider) {
    if (
      !hasDesktopAgentAccount() ||
      client.isMutating({
        mutationKey: launchKey,
        predicate: (m) => m.state.variables === agent,
      })
    )
      return false;
    const { status, failed } = readCachedAccountQuery(client, agent);
    const action = resolveAccountActionState({
      disabledByPolicy: !!disabled?.has(agent),
      runningCount: runningCountFor(agent),
      status,
      loading: false,
      failed,
    });
    const installations = client.getQueryData<AgentInstallation[]>(homeKeys.installations());
    const installed = installations?.find((item) => item.agent === agent)?.installed;
    if (action.kind === "ready") return true;
    if (action.kind === "blocked-running") {
      toast.warning(blockingDescription(action.reason, action.count, tr));
      onOutcome?.(agent, { status: "blocked-running", count: action.count });
    } else {
      toast.warning(
        tr(
          action.kind === "disabled-policy"
            ? "settings.accounts.hint.disabled"
            : resolveUnavailableHintKey(agent, status, installed),
        ),
      );
    }
    return false;
  }

  function requestLogin(agent: LocalAgentAccountProvider, options?: { trigger?: HTMLElement }) {
    if (!canLaunch(agent)) return;
    const { status } = readCachedAccountQuery(client, agent);
    setPending({ agent, currentState: status?.state, trigger: options?.trigger });
  }

  async function confirmLogin() {
    if (!pending) return;
    const { agent } = pending;
    setPending(null);
    if (!canLaunch(agent)) return;
    // External login can take focus or unmount the composer before the launch settles.
    onLaunchRequested?.(agent);
    let result: LocalAgentAccountLaunch;
    try {
      result = await launch.mutateAsync(agent);
    } catch (error) {
      const reason = refusalReason(error);
      void invalidateAgentAccountStatuses(client, agent);
      if (!mountedRef.current) return;
      toast.error(
        reason
          ? blockingDescription(reason, 0, tr)
          : tr("settings.accounts.launchFailed", { agent: AGENT_LABELS[agent] }),
      );
      onOutcome?.(agent, { status: "failed" });
      return;
    }
    if (!mountedRef.current) return;
    toast.success(
      result.started === "application"
        ? tr("settings.accounts.launchedApplication", { agent: AGENT_LABELS[agent] })
        : tr("settings.accounts.launchedTerminal", { agent: AGENT_LABELS[agent] }),
    );
    onOutcome?.(agent, { status: "launched", started: result.started });
    await onLaunched?.(agent, result);
  }

  const dialog = pending ? (
    <AgentAccountConfirmDialog
      key={pending.agent}
      agent={pending.agent}
      currentState={pending.currentState}
      trigger={pending.trigger}
      onCancel={() => setPending(null)}
      onConfirm={() => void confirmLogin()}
    />
  ) : null;

  return {
    available: hasDesktopAgentAccount(),
    disabled,
    runningCountFor,
    launching,
    requestLogin,
    dialog,
  };
}

export function InlineAccountLoginButton({
  login,
  agent,
  busy = false,
}: {
  login: ReturnType<typeof useAgentAccountLogin>;
  agent: LocalAgentAccountProvider;
  busy?: boolean;
}) {
  const { tr } = useI18n();
  const client = useOptionalQueryClient();
  const runningCount = login.runningCountFor(agent);
  const disabledByPolicy = !!login.disabled?.has(agent);
  const providers = useMemo(() => [agent], [agent]);
  const enabled = !runningCount && !disabledByPolicy;
  const { byAgent, refreshProvider } = useAgentAccountStatuses({ providers, enabled });
  useEffect(
    () => subscribeSessionForegroundRefresh(() => void refreshProvider(agent)),
    [refreshProvider, agent],
  );
  const entry = byAgent[agent];
  const failed = Boolean(entry?.isError);
  const currentStatus = failed ? undefined : entry?.data;
  const installations = client.getQueryData<AgentInstallation[]>(homeKeys.installations());
  const installed = installations?.find((item) => item.agent === agent)?.installed;
  const action = resolveAccountActionState({
    runningCount,
    disabledByPolicy,
    status: currentStatus,
    loading: !!entry?.isPending,
    failed,
  });
  const profile = AGENT_ACCOUNT_PROFILES[agent];
  const label =
    profile.launcher === "application"
      ? tr("settings.accounts.openApp")
      : tr("settings.accounts.signIn");
  const blocked = action.kind === "blocked-running";
  const reason = blocked
    ? blockingDescription(action.reason, action.count, tr)
    : action.kind === "unavailable"
      ? tr(resolveUnavailableHintKey(agent, currentStatus, installed))
      : action.kind === "disabled-policy"
        ? tr("settings.accounts.hint.disabled")
        : undefined;
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="shrink-0"
      data-account-guard={blocked ? "running" : undefined}
      disabled={busy || action.kind !== "ready" || login.launching.includes(agent)}
      title={reason}
      aria-description={reason}
      aria-label={tr("settings.accounts.actionAria", { action: label, agent: AGENT_LABELS[agent] })}
      onClick={(event) => login.requestLogin(agent, { trigger: event.currentTarget })}
    >
      {label}
    </Button>
  );
}

function AgentAccountConfirmDialog({
  agent,
  currentState,
  trigger,
  onCancel,
  onConfirm,
}: {
  agent: LocalAgentAccountProvider;
  currentState?: AgentAccountStatusSnapshot["state"];
  trigger?: HTMLElement;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { tr } = useI18n();
  const profile = AGENT_ACCOUNT_PROFILES[agent];
  const isApp = profile.launcher === "application";
  const agentLabel = AGENT_LABELS[agent];

  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <AlertDialogContent finalFocus={trigger ? () => trigger : undefined}>
        <AlertDialogHeader>
          <AlertDialogTitle className="flex items-center gap-2">
            <AgentIcon agent={agent} compact />
            <span>
              {isApp
                ? tr("settings.accounts.confirm.titleApp", { agent: agentLabel })
                : tr("settings.accounts.confirm.titleTerminal", { agent: agentLabel })}
            </span>
          </AlertDialogTitle>
          <AlertDialogDescription>
            {isApp
              ? tr("settings.accounts.confirm.descriptionApp", { agent: agentLabel })
              : tr("settings.accounts.confirm.descriptionTerminal", { agent: agentLabel })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <ul className="grid gap-1.5 rounded-lg border border-border/70 bg-muted/30 px-3.5 py-2.5 text-xs leading-relaxed text-muted-foreground">
          <li>{tr("settings.accounts.confirm.noCredentials")}</li>
          <li>
            {currentState === "signed-in"
              ? tr("settings.accounts.confirm.sharedScopeSignedIn", { agent: agentLabel })
              : tr("settings.accounts.confirm.sharedScope", { agent: agentLabel })}
          </li>
          {profile.terminalExcludesHost && (
            <li className="text-amber-800 dark:text-amber-300">
              {tr("settings.accounts.confirm.antigravityExclusion")}
            </li>
          )}
        </ul>
        <AlertDialogFooter>
          <AlertDialogCancel onClick={onCancel}>{tr("common.cancel")}</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm}>
            {isApp
              ? tr("settings.accounts.confirm.openApp")
              : tr("settings.accounts.confirm.openTerminal")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
