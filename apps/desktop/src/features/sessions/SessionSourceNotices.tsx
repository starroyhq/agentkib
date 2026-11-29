import type {
  AgentKind,
  ConversationIndexStatus,
  ConversationSessionSummary,
  WorkspaceSummary,
} from "@/core/types";
import type { ConversationCatalogSourceIssue } from "@agentkib/web-client";
import {
  catalogIncompletePhrase,
  lookupRegisteredReasonPhrase,
  presentCatalogNotUpdated,
  presentCatalogSourceReason,
  reasonCodeActionLabel,
  type ReasonCodeActionKind,
} from "@agentkib/session-ui";
import type { ReactNode } from "react";
import { useHomeInstallations } from "@/features/home/home-query";
import { RemoteErrorDetails } from "@/features/remote/RemoteErrorDetails";
import { useSessionViewStore } from "./session-view-store";
import { useSessionHub } from "./SessionHubContext";
import { Button } from "@agentkib/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { useI18n } from "@/core/useI18n";
import { AGENT_LABELS } from "@/core/agents";
import { catalogReadErrorPresentation } from "./catalog-read-error";
import { sessionSourceNeedsAttention, sessionSourceWasUsed } from "./session-source-status";

const issueReasonKeys: Readonly<Record<string, string>> = {
  "antigravity-database-record": "sessions.sourceReason.databaseRecord",
  "antigravity-summary-record": "sessions.sourceReason.summaryRecord",
  "antigravity-trajectory-record": "sessions.sourceReason.trajectoryRecord",
  "antigravity-database-source": "sessions.sourceReason.database",
  "antigravity-summary-source": "sessions.sourceReason.summary",
  "antigravity-local-limit": "sessions.sourceReason.localLimit",
  "antigravity-acp-list": "sessions.sourceReason.acpList",
  "antigravity-acp-record": "sessions.sourceReason.acpRecord",
  "antigravity-native-list": "sessions.sourceReason.nativeList",
};

type ParsedSourceIssue = { kind: "key"; value: string } | { kind: "code"; value: string };

function sourceIssueEntries(detail: string | undefined): ParsedSourceIssue[] {
  if (!detail?.startsWith("[") || detail.length > 2048) return [];
  try {
    const issues: unknown = JSON.parse(detail);
    if (Array.isArray(issues))
      return issues.flatMap((code): ParsedSourceIssue[] => {
        if (typeof code !== "string") return [];
        if (Object.hasOwn(issueReasonKeys, code))
          return [{ kind: "key", value: issueReasonKeys[code] }];
        if (code !== "antigravity-acp-disabled" && lookupRegisteredReasonPhrase(code, "en-US"))
          return [{ kind: "code", value: code }];
        return [];
      });
  } catch {
    // Older hosts and unknown details use the generic localized fallback.
  }
  return [];
}

interface DirectoryNoticeDetail {
  key: string;
  label?: string;
  content: ReactNode;
}

export function SessionSourceNotices({
  statuses,
  sessions,
  workspaces,
  installedAgents,
  refreshing,
  onRetry,
  directorySummary,
  directoryDetails = [],
  actionKind = "retry",
}: {
  statuses: ConversationIndexStatus[];
  sessions: ConversationSessionSummary[];
  workspaces?: Pick<WorkspaceSummary, "id" | "name">[];
  installedAgents?: AgentKind[];
  refreshing: boolean;
  onRetry: () => unknown;
  directorySummary?: string;
  directoryDetails?: DirectoryNoticeDetail[];
  actionKind?: ReasonCodeActionKind;
}) {
  const { locale, tr } = useI18n();
  const failures = statuses.filter((status) =>
    sessionSourceNeedsAttention(status, installedAgents),
  );
  const agents = [...new Set(failures.map((status) => status.agent))];
  if (!agents.length && !directoryDetails.length && !directorySummary) return null;
  const warning = failures.some((status) => sessionSourceWasUsed(status, sessions));
  const separator = locale === "en-US" ? ", " : "、";
  const names = agents.map((agent) => AGENT_LABELS[agent]).join(separator);
  const workspaceNames = new Map(workspaces?.map((workspace) => [workspace.id, workspace.name]));
  const unavailable = tr("errors.conversations.sourceUnavailable");
  const details = new Map<string, { agent: AgentKind; text: string; workspaces: Set<string> }>();
  for (const status of failures) {
    const issues = sourceIssueEntries(status.error_detail);
    const fallback =
      status.error_detail ===
      "Some conversation sources could not be read; previous records were retained"
        ? "sessions.sourcePartialRead"
        : (status.error_key ?? "errors.conversations.sourceUnavailable");
    const entries: ParsedSourceIssue[] = issues.length
      ? issues
      : [{ kind: "key", value: fallback }];
    for (const entry of entries) {
      const text =
        entry.kind === "code"
          ? (lookupRegisteredReasonPhrase(entry.value, locale) ?? unavailable)
          : tr(entry.value, { defaultValue: unavailable });
      const key = JSON.stringify([
        status.agent,
        entry.kind,
        entry.value,
        issues.length ? null : status.workspace_id,
      ]);
      const detail = details.get(key) ?? { agent: status.agent, text, workspaces: new Set() };
      const workspaceName = workspaceNames.get(status.workspace_id);
      if (workspaceName) detail.workspaces.add(workspaceName);
      details.set(key, detail);
    }
  }
  const hasDetails = details.size > 0 || directoryDetails.length > 0;
  const effectiveAction: ReasonCodeActionKind =
    agents.length > 0 && actionKind === "none" ? "retry" : actionKind;
  const actionLabel =
    effectiveAction === "retry"
      ? tr("sessions.retry")
      : reasonCodeActionLabel(effectiveAction, locale);
  return (
    <Collapsible className="min-w-0 px-3 py-1.5 text-xs leading-relaxed">
      <div
        role={warning ? "alert" : "status"}
        className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-2.5 py-2 ${
          warning
            ? "border-amber-500/30 bg-amber-500/8 text-warning"
            : "border-border/80 bg-card/70 text-muted-foreground"
        }`}
      >
        <span className="min-w-0 flex-1 whitespace-normal break-words">
          {directorySummary ?? tr("sessions.sourceUnavailable", { agent: names })}
        </span>
        {(actionLabel || hasDetails) && (
          <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap">
            {actionLabel && (
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="h-[26px] rounded-[7px] px-2.5 text-xs font-medium"
                disabled={refreshing}
                onClick={() => void onRetry()}
              >
                {actionLabel}
              </Button>
            )}
            {hasDetails && (
              <CollapsibleTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="h-[26px] rounded-[7px] px-2 text-xs font-medium text-muted-foreground hover:text-foreground"
                  />
                }
              >
                {tr("common.details")}
              </CollapsibleTrigger>
            )}
          </span>
        )}
      </div>
      {hasDetails && (
        <CollapsibleContent>
          <ul className="mt-2 max-h-40 overflow-y-auto overscroll-contain divide-y divide-border rounded-md border border-border bg-muted/40 text-muted-foreground">
            {[...details].map(([key, detail]) => {
              const workspaceNames = [...detail.workspaces].join(separator);
              return (
                <li className="px-2.5 py-1.5 [overflow-wrap:anywhere]" key={key}>
                  <span className="font-medium text-foreground">
                    {workspaceNames ? `${workspaceNames} · ` : ""}
                    {AGENT_LABELS[detail.agent]}
                  </span>
                  <p>{detail.text}</p>
                </li>
              );
            })}
            {directoryDetails.map(({ key, label, content }) => (
              <li className="px-2.5 py-1.5 [overflow-wrap:anywhere]" key={key}>
                {label && <span className="font-medium text-foreground">{label}</span>}
                {content}
              </li>
            ))}
          </ul>
        </CollapsibleContent>
      )}
    </Collapsible>
  );
}

function sourceIssueAgentLabel(agent: string): string {
  return Object.hasOwn(AGENT_LABELS, agent) ? AGENT_LABELS[agent as AgentKind] : agent;
}

export function SessionDirectoryNotices() {
  const hub = useSessionHub();
  const { locale, tr } = useI18n();
  const installations = useHomeInstallations();
  const agent = useSessionViewStore((state) => state.agent);
  const host = useSessionViewStore((state) => state.host);
  const installedAgents = (installations.data ?? [])
    .filter((item) => item.installed)
    .map((item) => item.agent);
  const workspaces = new Map(hub.workspaces.map((workspace) => [workspace.id, workspace]));
  const statuses = (hub.statuses ?? []).filter((status) => {
    const workspace = workspaces.get(status.workspace_id);
    return (
      workspace &&
      (host === "all" || host === (workspace.remote?.host_id ?? "local")) &&
      (agent === "all" || agent === status.agent) &&
      sessionSourceNeedsAttention(status, installedAgents)
    );
  });
  const showLocal = host === "all" || host === "local";
  const catalogError = showLocal ? hub.catalogError : "";
  const staleCatalog = showLocal && hub.catalogRefreshStale;
  const catalogFailure = staleCatalog
    ? presentCatalogNotUpdated(locale)
    : showLocal && hub.catalogErrorRaw !== undefined
      ? catalogReadErrorPresentation(hub.catalogErrorRaw, locale, tr)
      : catalogError
        ? {
            phrase: catalogError,
            action: (catalogError === tr("sessions.catalogReadTooLarge")
              ? "none"
              : "retry") as ReasonCodeActionKind,
          }
        : undefined;
  const workspaceError = showLocal ? hub.workspacesError : "";
  const scanErrors = showLocal ? Object.entries(hub.errors).filter(([, error]) => !!error) : [];
  const visibleSourceIssues: ConversationCatalogSourceIssue[] = showLocal
    ? (hub.sourceIssues ?? []).filter(
        (issue) => (agent === "all" || agent === issue.agent) && workspaces.has(issue.workspaceId),
      )
    : [];
  const groupedIssues = new Map<
    string,
    { agent: string; phrase: string; action: ReasonCodeActionKind; workspaces: Set<string> }
  >();
  for (const issue of visibleSourceIssues) {
    const workspaceName = workspaces.get(issue.workspaceId)?.name;
    for (const reason of issue.reasons) {
      const presented = presentCatalogSourceReason(reason, locale);
      if (!presented) continue;
      const key = `${issue.agent}:${reason}`;
      const existing = groupedIssues.get(key) ?? {
        agent: issue.agent,
        phrase: presented.phrase,
        action: presented.action,
        workspaces: new Set<string>(),
      };
      if (workspaceName) existing.workspaces.add(workspaceName);
      groupedIssues.set(key, existing);
    }
  }
  const remoteNotices = (hub.remoteHosts ?? []).filter(
    (remote) =>
      (host === "all" || host === remote.id) &&
      (remote.status !== "online" || hub.remoteErrors?.[remote.id]),
  );
  const soleCatalogFailure =
    catalogFailure &&
    !statuses.length &&
    !workspaceError &&
    !scanErrors.length &&
    groupedIssues.size === 0 &&
    !remoteNotices.length
      ? catalogFailure
      : undefined;
  const catalogSummary = staleCatalog ? catalogFailure : soleCatalogFailure;
  const errors = new Map<string, Set<string>>();
  for (const error of [catalogSummary ? "" : (catalogFailure?.phrase ?? ""), workspaceError]) {
    if (error) errors.set(error, new Set());
  }
  for (const [id, error] of scanErrors) {
    const names = errors.get(error) ?? new Set<string>();
    const name = workspaces.get(id)?.name;
    if (name) names.add(name);
    errors.set(error, names);
  }
  const separator = locale === "en-US" ? ", " : "、";
  const directoryDetails: DirectoryNoticeDetail[] = [...errors].map(([error, names]) => ({
    key: `local:${error}`,
    label: [...names].join(separator),
    content: <p>{error}</p>,
  }));
  for (const [key, item] of groupedIssues) {
    const names = [...item.workspaces].join(separator);
    directoryDetails.push({
      key: `issue:${key}`,
      label: `${names ? `${names} · ` : ""}${sourceIssueAgentLabel(item.agent)}`,
      content: <p>{item.phrase}</p>,
    });
  }
  for (const remote of remoteNotices) {
    const error = hub.remoteErrors?.[remote.id];
    directoryDetails.push({
      key: `remote:${remote.id}`,
      label: `${remote.name} · ${tr(`remote.state.${remote.status}`)}`,
      content: error && <RemoteErrorDetails error={error} showDiagnostics={false} />,
    });
  }
  const hasRetryableOtherErrors =
    statuses.length > 0 || !!workspaceError || scanErrors.length > 0 || remoteNotices.length > 0;
  const hasOtherErrors = hasRetryableOtherErrors || !!catalogFailure;
  const incompleteWithoutDetails =
    showLocal && hub.catalogComplete === false && !hasOtherErrors && groupedIssues.size === 0;
  const issueActions: ReasonCodeActionKind[] = [
    ...[...groupedIssues.values()].map((item) => item.action),
    ...(catalogFailure ? [catalogFailure.action] : []),
  ];
  const actionKind: ReasonCodeActionKind = hasRetryableOtherErrors
    ? "retry"
    : incompleteWithoutDetails
      ? "refresh"
      : issueActions.some((item) => item === "retry")
        ? "retry"
        : issueActions.some((item) => item === "refresh")
          ? "refresh"
          : "none";
  const singleIssuePhrase =
    !hasOtherErrors && groupedIssues.size === 1 ? [...groupedIssues.values()][0].phrase : undefined;
  const directorySummary = catalogSummary
    ? catalogSummary.phrase
    : scanErrors.length
      ? tr("sessions.partialFailure", { count: scanErrors.length })
      : incompleteWithoutDetails
        ? catalogIncompletePhrase(locale)
        : singleIssuePhrase
          ? singleIssuePhrase
          : directoryDetails.length
            ? tr("sessions.catalogReadIncomplete")
            : undefined;
  const retryCatalog = catalogFailure?.action === "retry";
  return (
    <SessionSourceNotices
      statuses={statuses}
      sessions={hub.sessions}
      workspaces={hub.workspaces}
      installedAgents={installedAgents}
      refreshing={retryCatalog ? hub.catalogRefreshing : hub.refreshing || hub.workspacesLoading}
      directorySummary={directorySummary}
      directoryDetails={directoryDetails}
      actionKind={actionKind}
      onRetry={() => {
        if (workspaceError) hub.retryWorkspaces();
        if (retryCatalog) {
          const read = hub.retryCatalogRead();
          if (statuses.length || scanErrors.length || groupedIssues.size || remoteNotices.length)
            return Promise.all([read, hub.refresh({ skipCatalogRead: true })]);
          return read;
        }
        if (
          !workspaceError ||
          statuses.length ||
          catalogError ||
          scanErrors.length ||
          groupedIssues.size ||
          incompleteWithoutDetails ||
          remoteNotices.length
        )
          return hub.refresh();
      }}
    />
  );
}
