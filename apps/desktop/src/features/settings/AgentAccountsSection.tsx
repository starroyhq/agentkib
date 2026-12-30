import { useEffect, useId, useMemo, useRef } from "react";
import {
  Check,
  CircleAlert,
  CircleHelp,
  ExternalLink,
  KeyRound,
  LoaderCircle,
  Lock,
  RefreshCw,
  TerminalSquare,
} from "lucide-react";
import type { LocalAgentAccountProvider } from "@agentkib/backend/local-runtime-ipc";
import { subscribeSessionForegroundRefresh, useDelayedBusy } from "@agentkib/session-ui";
import { Badge } from "@agentkib/ui/badge";
import { Button } from "@agentkib/ui/button";
import { AGENT_LABELS } from "@/core/agents";
import { hasDesktopConversation } from "@/core/conversation-bridge";
import type { ConversationSessionSummary } from "@/core/types";
import { useI18n } from "@/core/useI18n";
import { AgentIcon } from "@/features/agents/AgentIcon";
import { useDisabledLocalSessionProviders } from "@/features/agents/agent-provider-policy";
import { useHomeInstallations } from "@/features/home/home-query";
import { useConversationCatalog } from "@/features/sessions/conversation-catalog";
import { cn } from "cn";
import {
  AGENT_ACCOUNT_PROFILES,
  AGENT_ACCOUNT_PROVIDERS,
  hasDesktopAgentAccount,
  resolveAccountActionState,
  resolveUnavailableHintKey,
  useAgentAccountStatuses,
  type AgentAccountStatusSnapshot,
} from "./agent-account-query";
import { settingsTargetId } from "./components/SettingsLayout";
import { blockingDescription, useAgentAccountLogin } from "./useAgentAccountLogin";

const FOREGROUND_REFRESH_THROTTLE_MS = 2_000;

function hasDesktopAgentInstallations(): boolean {
  return typeof globalThis.window?.agentkibDesktop?.home?.agentInstallations === "function";
}

export function AgentAccountsSection({
  sessions: explicitSessions,
  disabledProviders: explicitDisabledProviders,
}: {
  sessions?: readonly ConversationSessionSummary[];
  disabledProviders?: ReadonlySet<string>;
} = {}) {
  const desktopAvailable = hasDesktopAgentAccount();
  if (!desktopAvailable) return null;
  return (
    <DesktopAgentAccountsSection
      explicitSessions={explicitSessions}
      explicitDisabledProviders={explicitDisabledProviders}
    />
  );
}

function DesktopAgentAccountsSection({
  explicitSessions,
  explicitDisabledProviders,
}: {
  explicitSessions?: readonly ConversationSessionSummary[];
  explicitDisabledProviders?: ReadonlySet<string>;
}) {
  const { tr } = useI18n();
  const shouldReadCatalog = explicitSessions === undefined && hasDesktopConversation();
  const catalog = useConversationCatalog(shouldReadCatalog, shouldReadCatalog);
  const sessions = explicitSessions ?? catalog.sessions;
  const policyDisabled = useDisabledLocalSessionProviders(explicitDisabledProviders === undefined);
  const disabledProviders = explicitDisabledProviders ?? policyDisabled;
  const installations = useHomeInstallations(hasDesktopAgentInstallations());
  const installedByAgent = useMemo(() => {
    const map = new Map<string, boolean>();
    for (const item of installations.data ?? []) {
      map.set(item.agent, item.installed);
    }
    return map;
  }, [installations.data]);

  const { byAgent, isFetchingAny, refreshAll } = useAgentAccountStatuses();
  const showRefreshing = useDelayedBusy(isFetchingAny);
  const pendingForegroundRefresh = useRef(false);
  const lastForegroundRefreshAt = useRef(0);

  const login = useAgentAccountLogin({
    sessions,
    disabledProviders,
    onLaunchRequested: () => {
      pendingForegroundRefresh.current = true;
    },
    onLaunched: () => {
      pendingForegroundRefresh.current = true;
    },
  });

  useEffect(() => {
    return subscribeSessionForegroundRefresh(() => {
      const now = Date.now();
      if (
        !pendingForegroundRefresh.current &&
        now - lastForegroundRefreshAt.current < FOREGROUND_REFRESH_THROTTLE_MS
      ) {
        return;
      }
      pendingForegroundRefresh.current = false;
      lastForegroundRefreshAt.current = now;
      void refreshAll();
    });
  }, [refreshAll]);

  return (
    <section
      id={settingsTargetId("tools-accounts")}
      tabIndex={-1}
      className="grid scroll-mt-6 gap-3 outline-none"
      aria-labelledby="agent-accounts-heading"
    >
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="grid gap-1">
          <h2 id="agent-accounts-heading" className="font-heading text-lg font-semibold">
            {tr("settings.accounts.title")}
          </h2>
          <p className="text-xs text-muted-foreground">{tr("settings.accounts.subtitle")}</p>
        </div>
        <Button
          type="button"
          variant="outline"
          disabled={isFetchingAny || login.launching.length > 0}
          onClick={() => void refreshAll()}
        >
          <RefreshCw className={showRefreshing ? "animate-spin" : undefined} size={15} />
          {tr("settings.accounts.refresh")}
        </Button>
      </div>

      <div
        className="overflow-hidden rounded-xl border border-border/70 bg-card"
        data-testid="agent-accounts-list"
      >
        {AGENT_ACCOUNT_PROVIDERS.map((agent) => {
          const entry = byAgent[agent];
          const failed = Boolean(entry?.isError);
          const status = failed ? undefined : entry?.data;
          const runningCount = login.runningCountFor(agent);
          const disabledByPolicy = disabledProviders.has(agent);
          const loading = Boolean(entry?.isPending || (entry?.isFetching && !status));
          const actionState = resolveAccountActionState({
            disabledByPolicy,
            runningCount,
            status,
            loading,
            failed,
          });
          return (
            <AgentAccountRow
              key={agent}
              agent={agent}
              status={status}
              installed={installedByAgent.get(agent)}
              loading={loading}
              failed={failed}
              actionState={actionState}
              launching={login.launching.includes(agent)}
              onSignIn={(trigger) =>
                login.requestLogin(agent, {
                  trigger,
                })
              }
            />
          );
        })}
      </div>

      {login.dialog}
    </section>
  );
}

function AgentAccountRow({
  agent,
  status,
  installed,
  loading,
  failed,
  actionState,
  launching,
  onSignIn,
}: {
  agent: LocalAgentAccountProvider;
  status?: AgentAccountStatusSnapshot;
  installed?: boolean;
  loading: boolean;
  failed: boolean;
  actionState: ReturnType<typeof resolveAccountActionState>;
  launching: boolean;
  onSignIn: (trigger?: HTMLElement) => void;
}) {
  const { tr } = useI18n();
  const subtextId = useId();
  const profile = AGENT_ACCOUNT_PROFILES[agent];
  const isApp = profile.launcher === "application";
  const showSpinner = useDelayedBusy(loading || launching);
  const badge = statusPresentation(agent, status, loading, failed, tr);
  const subtext = rowSubtext(agent, status, installed, actionState, tr);
  const blocked = actionState.kind === "blocked-running";
  const buttonDisabled = actionState.kind !== "ready" || launching;
  const actionLabel = isApp ? tr("settings.accounts.openApp") : tr("settings.accounts.signIn");

  return (
    <div
      data-agent-account-row={agent}
      data-account-guard={blocked ? "running" : undefined}
      className={cn(
        "grid min-h-16 grid-cols-[minmax(180px,1.4fr)_auto_auto] items-center gap-4 border-b border-border/60 px-5 py-3 last:border-b-0 max-[640px]:grid-cols-[minmax(0,1fr)_auto]",
        blocked && "bg-amber-500/5",
      )}
    >
      <div className="flex min-w-0 items-center gap-2.5">
        <span className="shrink-0 [&>div]:size-7 [&>div]:rounded-md [&>div]:p-0.5">
          <AgentIcon agent={agent} />
        </span>
        <span className="min-w-0">
          <h3 className="truncate font-heading text-sm font-semibold">{AGENT_LABELS[agent]}</h3>
          {subtext && (
            <p
              id={subtextId}
              className={cn(
                "truncate text-xs",
                blocked ? "text-amber-800 dark:text-amber-300" : "text-muted-foreground",
              )}
              title={subtext}
            >
              {subtext}
            </p>
          )}
        </span>
      </div>

      <Badge className={cn("gap-1 border px-2 py-0.5", badge.className)} variant="outline">
        <badge.Icon
          size={12}
          className={badge.spin && showSpinner ? "animate-spin" : undefined}
          aria-hidden
        />
        {badge.label}
      </Badge>

      <div className="flex items-center justify-end max-[640px]:col-span-2">
        <Button
          type="button"
          size="sm"
          className="h-8 px-2.5 text-xs"
          variant={status?.state === "signed-out" ? "default" : "outline"}
          disabled={buttonDisabled}
          aria-describedby={subtext ? subtextId : undefined}
          aria-label={tr("settings.accounts.actionAria", {
            action: actionLabel,
            agent: AGENT_LABELS[agent],
          })}
          onClick={(event) => onSignIn(event.currentTarget)}
        >
          {launching && showSpinner ? (
            <LoaderCircle size={13} className="animate-spin" aria-hidden />
          ) : blocked ? (
            <Lock size={13} aria-hidden />
          ) : isApp ? (
            <ExternalLink size={13} aria-hidden />
          ) : (
            <TerminalSquare size={13} aria-hidden />
          )}
          {actionLabel}
        </Button>
      </div>
    </div>
  );
}

function statusPresentation(
  agent: LocalAgentAccountProvider,
  status: AgentAccountStatusSnapshot | undefined,
  loading: boolean,
  failed: boolean,
  tr: ReturnType<typeof useI18n>["tr"],
) {
  if (loading && !status) {
    return {
      label: tr("settings.accounts.state.checking"),
      Icon: LoaderCircle,
      spin: true,
      className: "border-border bg-muted/50 text-muted-foreground",
    };
  }
  if (failed || !status) {
    return {
      label: tr("settings.accounts.state.unknown"),
      Icon: CircleHelp,
      spin: false,
      className: "border-border bg-muted/50 text-muted-foreground",
    };
  }
  const profile = AGENT_ACCOUNT_PROFILES[agent];
  if (profile.supportsAuthRoot && status.authRoot) {
    if (!status.authRoot.present) {
      return {
        label: tr("settings.accounts.state.authRootMissing"),
        Icon: CircleAlert,
        spin: false,
        className: "border-amber-500/35 bg-amber-500/8 text-amber-700 dark:text-amber-300",
      };
    }
    return {
      label: tr("settings.accounts.state.authRootReady"),
      Icon: TerminalSquare,
      spin: false,
      className: "border-border bg-muted/50 text-muted-foreground",
    };
  }
  switch (status.state) {
    case "signed-in":
      return {
        label: tr("settings.accounts.state.signedIn"),
        Icon: Check,
        spin: false,
        className: "border-emerald-500/35 bg-emerald-500/8 text-emerald-700 dark:text-emerald-300",
      };
    case "signed-out":
      return {
        label: tr("settings.accounts.state.signedOut"),
        Icon: CircleAlert,
        spin: false,
        className: "border-amber-500/35 bg-amber-500/8 text-amber-700 dark:text-amber-300",
      };
    case "external":
      return {
        label: tr("settings.accounts.state.external"),
        Icon: KeyRound,
        spin: false,
        className: "border-sky-500/35 bg-sky-500/8 text-sky-700 dark:text-sky-300",
      };
    case "unsupported":
      return {
        label: tr(profile.unsupportedStateKey),
        Icon: profile.launcher === "application" ? ExternalLink : TerminalSquare,
        spin: false,
        className: "border-border bg-muted/50 text-muted-foreground",
      };
    case "unknown":
    default:
      return {
        label: tr("settings.accounts.state.unknown"),
        Icon: CircleHelp,
        spin: false,
        className: "border-border bg-muted/50 text-muted-foreground",
      };
  }
}

function rowSubtext(
  agent: LocalAgentAccountProvider,
  status: AgentAccountStatusSnapshot | undefined,
  installed: boolean | undefined,
  actionState: ReturnType<typeof resolveAccountActionState>,
  tr: ReturnType<typeof useI18n>["tr"],
): string | undefined {
  const profile = AGENT_ACCOUNT_PROFILES[agent];
  if (actionState.kind === "disabled-policy") {
    return tr("settings.accounts.hint.disabled");
  }
  if (actionState.kind === "blocked-running") {
    return blockingDescription(actionState.reason, actionState.count, tr);
  }
  if (actionState.kind === "unavailable") {
    return tr(resolveUnavailableHintKey(agent, status, installed));
  }
  if (profile.idleHintKey) {
    return tr(profile.idleHintKey);
  }
  if (status?.state === "external") {
    return tr("settings.accounts.hint.external");
  }
  return undefined;
}
