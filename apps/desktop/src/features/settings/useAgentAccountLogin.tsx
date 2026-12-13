import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
import type { ConversationSessionSummary } from "@/core/types";
import { useI18n } from "@/core/useI18n";
import { AgentIcon } from "@/features/agents/AgentIcon";
import {
  AGENT_ACCOUNT_PROFILES,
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

/**
 * Shared desktop sign-in flow used by both Tools & updates and inline session refusal entries.
 * Enforces running-session hard blocking (both before opening confirmation and again on confirm)
 * and displays an explicit idle confirmation dialog before starting any official CLI/app flow.
 */
export function useAgentAccountLogin({
  sessions: explicitSessions,
  onLaunched,
  onOutcome,
}: {
  sessions?: readonly ConversationSessionSummary[];
  onLaunched?: (
    agent: LocalAgentAccountProvider,
    launch: LocalAgentAccountLaunch,
  ) => void | Promise<void>;
  onOutcome?: (agent: LocalAgentAccountProvider, outcome: AgentAccountLoginOutcome) => void;
} = {}) {
  const { tr } = useI18n();
  const sessions = explicitSessions ?? EMPTY_LOCAL_SESSIONS;
  const runningByAgent = useMemo(() => runningWorkByAgent(sessions), [sessions]);
  const runningRef = useRef(runningByAgent);
  useLayoutEffect(() => {
    runningRef.current = runningByAgent;
  }, [runningByAgent]);

  const mountedRef = useRef(true);
  useEffect(
    () => () => {
      mountedRef.current = false;
    },
    [],
  );

  const [pending, setPending] = useState<PendingConfirmation | null>(null);
  const [launchingAgent, setLaunchingAgent] = useState<LocalAgentAccountProvider | null>(null);
  const launchingRef = useRef<LocalAgentAccountProvider | null>(null);

  const runningCountFor = useCallback(
    (agent: LocalAgentAccountProvider) => runningByAgent[agent]?.count ?? 0,
    [runningByAgent],
  );

  const requestLogin = useCallback(
    (
      agent: LocalAgentAccountProvider,
      options?: {
        currentState?: AgentAccountStatusSnapshot["state"];
        blockingReason?: AgentAccountBlockingReason;
        trigger?: HTMLElement;
      },
    ): boolean => {
      if (!hasDesktopAgentAccount()) return false;
      if (launchingRef.current === agent) return false;
      const runningCount = runningRef.current[agent]?.count ?? 0;
      if (runningCount > 0 || options?.blockingReason) {
        toast.warning(
          tr("settings.accounts.blockedRunningToast", {
            agent: AGENT_LABELS[agent],
          }),
        );
        onOutcome?.(agent, { status: "blocked-running", count: runningCount });
        return false;
      }
      setPending({
        agent,
        currentState: options?.currentState,
        trigger: options?.trigger,
      });
      return true;
    },
    [onOutcome, tr],
  );

  const confirmLogin = useCallback(async () => {
    if (!pending) return;
    const { agent } = pending;
    setPending(null);

    // Re-verify live running state at confirmation time in case a turn started while dialog was open.
    const runningCount = runningRef.current[agent]?.count ?? 0;
    if (runningCount > 0) {
      toast.warning(
        tr("settings.accounts.blockedRunningToast", {
          agent: AGENT_LABELS[agent],
        }),
      );
      onOutcome?.(agent, { status: "blocked-running", count: runningCount });
      return;
    }

    if (launchingRef.current === agent) return;
    launchingRef.current = agent;
    setLaunchingAgent(agent);
    try {
      const result = await launchAgentAccountLogin(agent);
      if (!mountedRef.current) return;
      toast.success(
        result.started === "application"
          ? tr("settings.accounts.launchedApplication", { agent: AGENT_LABELS[agent] })
          : tr("settings.accounts.launchedTerminal", { agent: AGENT_LABELS[agent] }),
      );
      onOutcome?.(agent, { status: "launched", started: result.started });
      await onLaunched?.(agent, result);
    } catch {
      if (!mountedRef.current) return;
      toast.error(tr("settings.accounts.launchFailed", { agent: AGENT_LABELS[agent] }));
      onOutcome?.(agent, { status: "failed" });
    } finally {
      launchingRef.current = null;
      if (mountedRef.current) setLaunchingAgent(null);
    }
  }, [onLaunched, onOutcome, pending, tr]);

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
    runningByAgent,
    runningCountFor,
    launchingAgent,
    pendingAgent: pending?.agent ?? null,
    requestLogin,
    dialog,
  };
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
