import type {
  Access,
  ConversationSessionSummary,
  ConversationWorkspaceSummary,
  Live,
  WebClient,
} from "@agentkib/web-client";
import { useEffect, useState, type ReactNode } from "react";
import { catalogCopyForSurface, type catalogCopy } from "../../catalog-copy";
import { useDelayedBusy } from "../../delayed-busy";
import type { InteractionLocale } from "../../interaction-model";
import { useSessionPlatform } from "../../session-platform";
import {
  CopyField,
  OperationDisclosure,
  OperationGroup,
  OperationRow,
} from "../sessions/operation-layout";
import { webLayoutCopy } from "../sessions/web-layout-copy";

type NativeContext = {
  available: boolean;
  cwd?: string;
  projectId?: string | null;
  branchAtCreation?: string | null;
  sourceFile?: string | null;
};
type SessionDetails = {
  t: Readonly<
    Record<
      "close" | "metadata" | "agent" | "workspaceId" | "sessionId" | "status" | "unknown" | "scope",
      string
    >
  >;
  c: (typeof catalogCopy)[keyof typeof catalogCopy];
  current?: ConversationSessionSummary;
  currentWorkspace?: ConversationWorkspaceSummary;
  formatCatalogTime(value?: string | null): string;
  sourceTitle(id: string): string;
  online: boolean;
  liveText: string;
  live?: Live;
  client: WebClient;
  access?: Access | null;
};

type SessionInfoInput = {
  locale: InteractionLocale;
  t?: Readonly<
    Partial<Record<"agent" | "workspaceId" | "sessionId" | "status" | "unknown" | "scope", string>>
  >;
  c?: (typeof catalogCopy)[keyof typeof catalogCopy];
  current?: ConversationSessionSummary;
  currentWorkspace?: ConversationWorkspaceSummary;
  formatCatalogTime?: (value?: string | null) => string;
  sourceTitle?: (id: string) => string;
  online?: boolean;
  liveText?: string;
  live?: Live;
  client?: Pick<WebClient, "request">;
  access?: Access | null;
};

function useSessionNativeContext({
  current,
  client,
  access,
  active,
  summaryOnly = false,
}: {
  current?: ConversationSessionSummary;
  client?: Pick<WebClient, "request">;
  access?: Access | null;
  active: boolean;
  summaryOnly?: boolean;
}) {
  const [context, setContext] = useState<{ key: string; value?: NativeContext }>();
  const hasCreationBranchContext = current?.agent === "codex";
  const hasNativeContext = hasCreationBranchContext || current?.agent === "claude-code";
  const shouldFetch = active && (hasCreationBranchContext || !summaryOnly);
  const contextKey = `${access?.device?.id ?? ""}:${current?.id ?? ""}`;
  const hasRequest = typeof client?.request === "function";
  useEffect(() => {
    if (
      !shouldFetch ||
      !hasNativeContext ||
      !current?.id ||
      access?.status !== "approved" ||
      !hasRequest
    )
      return;
    const abort = new AbortController();
    const key = `${access.device?.id ?? ""}:${current.id}`;
    void client!
      .request<NativeContext>(
        `managed/context?sessionId=${encodeURIComponent(current.id)}`,
        undefined,
        abort.signal,
      )
      .then((value) => {
        if (!abort.signal.aborted) setContext({ key, value });
      })
      .catch(() => {
        if (!abort.signal.aborted) setContext({ key, value: { available: false } });
      });
    return () => abort.abort();
  }, [
    shouldFetch,
    client,
    hasRequest,
    current?.id,
    hasNativeContext,
    access?.status,
    access?.device?.id,
  ]);
  const nativeContext =
    shouldFetch && access?.status === "approved" && context?.key === contextKey
      ? context.value
      : undefined;
  const loadingContext =
    shouldFetch &&
    hasRequest &&
    hasNativeContext &&
    access?.status === "approved" &&
    !nativeContext;
  const showContextSkeleton = useDelayedBusy(loadingContext);
  return {
    hasCreationBranchContext,
    hasNativeContext,
    nativeContext,
    loadingContext,
    showContextSkeleton,
  };
}

function NativeCreationContextFields({
  c,
  native,
  showBranch,
  compact = false,
}: {
  c: (typeof catalogCopy)[keyof typeof catalogCopy];
  native: ReturnType<typeof useSessionNativeContext>;
  showBranch: boolean;
  compact?: boolean;
}) {
  const dtClass = compact ? "text-muted-foreground" : undefined;
  const ddMonoClass = compact ? "mb-0 min-w-0 break-all font-mono text-foreground" : "break-all";
  const ddClass = compact ? "mb-0 min-w-0 break-all text-foreground" : "break-all";
  return (
    <>
      <dt className={dtClass}>{c.executionDirectory}</dt>
      <dd className={ddMonoClass}>{renderNativeValue(c, native, native.nativeContext?.cwd)}</dd>
      <dt className={dtClass}>{c.codexProjectId}</dt>
      <dd className={ddMonoClass}>
        {renderNativeValue(c, native, native.nativeContext?.projectId)}
      </dd>
      {showBranch && (
        <>
          <dt className={dtClass}>{c.branchAtCreation}</dt>
          <dd className={ddClass}>
            {renderNativeValue(c, native, native.nativeContext?.branchAtCreation)}
          </dd>
        </>
      )}
    </>
  );
}

function NativeCreationContextNote({
  c,
  className,
}: {
  c: (typeof catalogCopy)[keyof typeof catalogCopy];
  className?: string;
}) {
  return <p className={className}>{c.codexContextNote}</p>;
}

function renderNativeValue(
  c: (typeof catalogCopy)[keyof typeof catalogCopy],
  state: ReturnType<typeof useSessionNativeContext>,
  value?: string | null,
  unavailable: string = c.contextUnavailable,
): ReactNode {
  if (state.loadingContext) {
    return (
      <span aria-busy className="inline-flex h-4 items-center">
        {state.showContextSkeleton && (
          <span
            role="status"
            aria-label={c.contextLoading}
            className="h-2.5 w-24 animate-pulse rounded bg-muted motion-reduce:animate-none"
          />
        )}
      </span>
    );
  }
  if (state.nativeContext) {
    return state.nativeContext.available ? value || c.unknown : unavailable;
  }
  return c.unknown;
}

/**
 * Inlined read-only session metadata card inside Session Actions, replacing the nested info modal.
 */
export function SessionInfoGroup({
  session,
  active = true,
  agentName: resolveAgentName,
}: {
  session: SessionInfoInput;
  active?: boolean;
  agentName?: (agent?: string) => string;
}) {
  const {
    kind,
    components: { agentMark },
    historySearch,
  } = useSessionPlatform();
  const {
    locale,
    t,
    current,
    currentWorkspace,
    formatCatalogTime,
    sourceTitle,
    online,
    liveText,
    live,
    client,
    access,
  } = session;
  const [moreDetailsOpen, setMoreDetailsOpen] = useState(false);
  const layout = webLayoutCopy[locale];
  const c = session.c ?? catalogCopyForSurface(locale, kind);
  const native = useSessionNativeContext({
    current,
    client,
    access,
    active,
    summaryOnly: !moreDetailsOpen,
  });
  if (!current?.id) return null;

  const currentLive = live?.sessionId === current.id ? live : undefined;
  const agentLabel =
    resolveAgentName?.(current.agent) ??
    (current.agent ? historySearch.agentName(current.agent) : c.unknown);
  const cliVersion = currentLive?.cliVersion?.trim();
  const model = currentLive?.model?.trim();
  const workspacePath = currentWorkspace?.path?.trim();
  const workspaceName = currentWorkspace?.name?.trim();
  const branchValue = native.hasCreationBranchContext
    ? native.nativeContext?.available
      ? native.nativeContext.branchAtCreation?.trim()
      : undefined
    : current.git_branch?.trim();
  const showBranchRow =
    Boolean(branchValue) || (native.hasCreationBranchContext && native.loadingContext);
  const originText =
    current.origin === "auxiliary"
      ? c.auxiliarySource
      : current.origin === "interactive"
        ? c.interactive
        : c.unknown;
  const formatTime = (value?: string | null) =>
    formatCatalogTime ? formatCatalogTime(value) : value || c.unknown;

  return (
    <OperationGroup title={layout.sessionInfo}>
      <OperationRow className="min-h-11 justify-between gap-3 py-2.5">
        <span className="shrink-0 text-sm text-muted-foreground">{t?.agent ?? c.agent}</span>
        <span className="flex min-w-0 items-center gap-1.5 text-sm font-medium text-foreground">
          {current.agent && agentMark ? (
            <span className="inline-flex size-4 shrink-0 items-center justify-center">
              {agentMark(current.agent, 16)}
            </span>
          ) : null}
          <span className="truncate">
            {cliVersion ? `${agentLabel} · ${cliVersion}` : agentLabel}
          </span>
        </span>
      </OperationRow>
      {model && (
        <OperationRow className="min-h-11 justify-between gap-3 py-2.5">
          <span className="shrink-0 text-sm text-muted-foreground">{c.model}</span>
          <span className="min-w-0 truncate text-right text-sm text-foreground" title={model}>
            {model}
          </span>
        </OperationRow>
      )}
      {(workspacePath || workspaceName) && (
        <OperationRow className="min-h-11 justify-between gap-3 py-2.5">
          <span className="shrink-0 text-sm text-muted-foreground">{layout.workspace}</span>
          {workspacePath ? (
            <div className="min-w-0 max-w-[70%]">
              <CopyField
                value={workspacePath}
                label={`${layout.copy} ${layout.workspace}`}
                copiedLabel={layout.copied}
              />
            </div>
          ) : (
            <span className="min-w-0 truncate text-right text-sm text-foreground">
              {workspaceName}
            </span>
          )}
        </OperationRow>
      )}
      {showBranchRow && (
        <OperationRow className="min-h-11 justify-between gap-3 py-2.5">
          <span className="shrink-0 text-sm text-muted-foreground">
            {native.hasCreationBranchContext ? c.branchAtCreation : c.branch}
          </span>
          <span className="min-w-0 truncate text-right font-mono text-xs text-foreground">
            {native.hasCreationBranchContext
              ? renderNativeValue(c, native, native.nativeContext?.branchAtCreation)
              : branchValue}
          </span>
        </OperationRow>
      )}
      <OperationRow className="min-h-11 justify-between gap-3 py-2.5">
        <span className="shrink-0 text-sm text-muted-foreground">
          {t?.sessionId ?? "Session ID"}
        </span>
        <div className="min-w-0 max-w-[70%]">
          <CopyField
            value={current.id}
            label={`${layout.copy} ${t?.sessionId ?? "Session ID"}`}
            copiedLabel={layout.copied}
          />
        </div>
      </OperationRow>
      <OperationDisclosure title={layout.moreDetails} onOpenChange={setMoreDetailsOpen}>
        <dl className="grid grid-cols-[minmax(5.5rem,auto)_1fr] gap-x-4 gap-y-2 text-xs leading-5">
          <dt className="text-muted-foreground">{c.clientVersion}</dt>
          <dd className="mb-0 min-w-0 break-all text-foreground">{cliVersion || c.unknown}</dd>
          {!model && (
            <>
              <dt className="text-muted-foreground">{c.model}</dt>
              <dd className="mb-0 min-w-0 break-all text-foreground">{c.unknown}</dd>
            </>
          )}
          <dt className="text-muted-foreground">{c.project}</dt>
          <dd className="mb-0 min-w-0 break-words text-foreground">{workspaceName || c.missing}</dd>
          {native.hasNativeContext && (
            <>
              <dt className="text-muted-foreground">{c.sourceFile}</dt>
              <dd className="mb-0 min-w-0 break-all font-mono text-foreground">
                {renderNativeValue(c, native, native.nativeContext?.sourceFile?.trim(), c.unknown)}
              </dd>
            </>
          )}
          {native.hasCreationBranchContext && (
            <NativeCreationContextFields
              c={c}
              native={native}
              showBranch={!showBranchRow}
              compact
            />
          )}
          {current.workspace_id && (
            <>
              <dt className="text-muted-foreground">{t?.workspaceId ?? layout.workspace}</dt>
              <dd className="mb-0 min-w-0 break-all font-mono text-foreground">
                {current.workspace_id}
              </dd>
            </>
          )}
          <dt className="text-muted-foreground">{c.updated}</dt>
          <dd className="mb-0 min-w-0 tabular-nums text-foreground">
            {formatTime(current.updated_at)}
          </dd>
          <dt className="text-muted-foreground">{c.created}</dt>
          <dd className="mb-0 min-w-0 tabular-nums text-foreground">
            {formatTime(current.created_at)}
          </dd>
          <dt className="text-muted-foreground">{c.source}</dt>
          <dd className="mb-0 min-w-0 text-foreground">{originText}</dd>
          {current.forked_from_session_id && sourceTitle && (
            <>
              <dt className="text-muted-foreground">{c.fork}</dt>
              <dd className="mb-0 min-w-0 break-words text-foreground">
                {sourceTitle(current.forked_from_session_id)}
              </dd>
            </>
          )}
          {current.spawned_by_session_id && sourceTitle && (
            <>
              <dt className="text-muted-foreground">{c.spawned}</dt>
              <dd className="mb-0 min-w-0 break-words text-foreground">
                {sourceTitle(current.spawned_by_session_id)}
              </dd>
            </>
          )}
          {liveText !== undefined && (
            <>
              <dt className="text-muted-foreground">{t?.status ?? c.unknown}</dt>
              <dd className="mb-0 min-w-0 text-foreground">
                {online ? liveText : (t?.unknown ?? c.unknown)}
              </dd>
            </>
          )}
        </dl>
        {native.hasCreationBranchContext && (
          <NativeCreationContextNote c={c} className="text-xs leading-5 text-muted-foreground" />
        )}
        {t?.scope && <p className="text-xs leading-5 text-muted-foreground">{t.scope}</p>}
      </OperationDisclosure>
    </OperationGroup>
  );
}

export function SessionDetailsDialog({
  session,
  onClose,
  agentName,
}: {
  session: SessionDetails;
  onClose(): void;
  agentName(agent?: string): string;
}) {
  const {
    components: { SessionDialog },
    kind,
  } = useSessionPlatform();
  const {
    t,
    c,
    current,
    currentWorkspace,
    formatCatalogTime,
    sourceTitle,
    online,
    liveText,
    live,
    client,
    access,
  } = session;
  const currentLive = current?.id && live?.sessionId === current.id ? live : undefined;
  const native = useSessionNativeContext({ current, client, access, active: true });
  const nativeValue = (value?: string | null, unavailable: string = c.contextUnavailable) =>
    renderNativeValue(c, native, value, unavailable);
  return (
    <SessionDialog
      closeLabel={t.close}
      title={t.metadata}
      onClose={onClose}
      panel={kind === "desktop"}
    >
      <dl>
        <dt>{t.agent}</dt>
        <dd>{agentName(current?.agent)}</dd>
        <dt>{c.clientVersion}</dt>
        <dd className="break-all">{currentLive?.cliVersion?.trim() || c.unknown}</dd>
        <dt>{c.model}</dt>
        <dd className="break-all">{currentLive?.model?.trim() || c.unknown}</dd>
        <dt>{c.sourceFile}</dt>
        <dd className="break-all">
          {native.hasNativeContext
            ? nativeValue(native.nativeContext?.sourceFile?.trim(), c.unknown)
            : c.unknown}
        </dd>
        <dt>{c.project}</dt>
        <dd>{currentWorkspace?.name || c.missing}</dd>
        <dt>{c.path}</dt>
        <dd>{currentWorkspace?.path || c.unknown}</dd>
        <dt>{c.updated}</dt>
        <dd>{formatCatalogTime(current?.updated_at)}</dd>
        <dt>{c.created}</dt>
        <dd>{formatCatalogTime(current?.created_at)}</dd>
        {native.hasCreationBranchContext ? (
          <NativeCreationContextFields c={c} native={native} showBranch />
        ) : (
          <>
            <dt>{c.branch}</dt>
            <dd>{current?.git_branch || c.unknown}</dd>
          </>
        )}
        <dt>{c.source}</dt>
        <dd>
          {current?.origin === "auxiliary"
            ? c.auxiliarySource
            : current?.origin === "interactive"
              ? c.interactive
              : c.unknown}
        </dd>
        {current?.forked_from_session_id && (
          <>
            <dt>{c.fork}</dt>
            <dd>{sourceTitle(current.forked_from_session_id)}</dd>
          </>
        )}
        {current?.spawned_by_session_id && (
          <>
            <dt>{c.spawned}</dt>
            <dd>{sourceTitle(current.spawned_by_session_id)}</dd>
          </>
        )}
        <dt>{t.workspaceId}</dt>
        <dd>{current?.workspace_id}</dd>
        <dt>{t.sessionId}</dt>
        <dd>{current?.id}</dd>
        <dt>{t.status}</dt>
        <dd>{online ? liveText : t.unknown}</dd>
      </dl>
      {native.hasCreationBranchContext && <NativeCreationContextNote c={c} />}
      <p>{t.scope}</p>
    </SessionDialog>
  );
}
