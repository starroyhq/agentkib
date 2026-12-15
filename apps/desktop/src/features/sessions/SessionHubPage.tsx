import { useI18n } from "@/core/useI18n";
import { isLiveSessionAgent } from "@agentkib/web-client";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Bot, CircleAlert, Database, Monitor } from "lucide-react";
import {
  MetadataOnlySessionHistory,
  composerAttachmentDraftKey,
  consumeSessionContinuation,
  continueFromMetadataOnlyHistory,
  openSessionContinuation,
  readSessionContinuation,
  sessionContinuationToken,
  DelayedSpinner,
  EmbeddedSessionLoading,
  hasMetadataOnlySessionHistory,
  sessionDegradationAuthority,
  sessionDegradationEntry,
  SessionPlatformProvider,
  type SessionDegradationDraft,
} from "@agentkib/session-ui";
import { Button } from "@agentkib/ui/button";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { getShortcutDefinition, matchesShortcut } from "@/core/keyboard-shortcuts";
import { api } from "@/core/api";
import { useOptionalAppNavigationContext } from "@/features/app/AppNavigationContext";
import { useAppStore } from "@/stores/app-store";
import { useSessionHub } from "./SessionHubContext";
import { useSessionViewStore } from "./session-view-store";
import { useSessionHistory } from "./useSessionHistory";
import { withAsyncCleanup } from "@/lib/utils";
import { hasDesktopConversation } from "@/core/conversation-bridge";
import { DesktopConversationPane } from "./DesktopConversationPane";
import { useDesktopConversationWindow } from "./DesktopConversationWindow";
import { NewSessionPane } from "./new-session/NewSessionPane";
import { WorkbenchOverview } from "@/features/home/WorkbenchOverview";
import { SessionNotice as Notice } from "./SessionNotice";
import {
  isNewSessionWorkspace,
  startDesktopNewSession,
  useDesktopNewSessionEntry,
} from "./new-session/desktop-new-session-entry";
import { SessionHistoryContent } from "./SessionHistoryContent";
import { SessionHistoryContinuationDialog } from "./SessionHistoryContinuationDialog";
import { useSessionHistoryScroll } from "./useSessionHistoryScroll";
import { useDesktopSessionPlatform } from "./conversation/session-platform";

export function SessionHubPage() {
  const { locale, localizeMessage, tr } = useI18n();
  const hub = useSessionHub();
  const appNav = useOptionalAppNavigationContext();
  const navigate = useNavigate();
  const entry = useDesktopNewSessionEntry(hub);
  const platform = useDesktopSessionPlatform(entry.client);
  const windowConversation = useDesktopConversationWindow();
  const client = windowConversation?.client ?? entry.client;
  const creating = useSessionViewStore((state) => state.creatingConversation);
  const selected = hub.selected;
  const continuedEntry = useLocation({ select: (location) => location.state.continuation });
  const source = continuedEntry && hub.sessions.find(({ id }) => id === continuedEntry.sourceId);
  const access = entry.access ?? undefined;
  const continuingAgent = sessionDegradationEntry(selected?.agent)?.agent;
  const sourceAgent = sessionDegradationEntry(source?.agent)?.agent;
  const mayContinue = access?.experimentalEnabled && access.device?.manage && access.device.send;
  const continuationScope = mayContinue ? sessionDegradationAuthority(access) : undefined;
  const continuedDraft =
    continuationScope &&
    continuedEntry &&
    sourceAgent &&
    entry.installed.has(sourceAgent) &&
    !entry.disabled?.[sourceAgent] &&
    hub.workspaces.some(
      (workspace) => workspace.id === source?.workspace_id && isNewSessionWorkspace(workspace),
    )
      ? readSessionContinuation(client, source, access, continuedEntry.token)
      : undefined;
  const showNewSession = entry.state === "ready" && (creating || !!continuedDraft);
  const continuationKey =
    entry.state === "ready" &&
    continuationScope &&
    selected &&
    continuingAgent &&
    entry.installed.has(continuingAgent) &&
    !entry.disabled?.[continuingAgent] &&
    !selected.remote &&
    hub.workspaces.some(
      (workspace) => workspace.id === selected.workspace_id && isNewSessionWorkspace(workspace),
    )
      ? JSON.stringify([continuationScope, selected.id, selected.workspace_id, continuingAgent])
      : undefined;
  const continuationKeyRef = useRef(continuationKey);
  continuationKeyRef.current = continuationKey;
  const continueInNewSession =
    selected && continuationKey
      ? (draft: SessionDegradationDraft, rejectedRequestId?: string) => {
          const selection = hub.selectionVersion();
          let store: ReturnType<typeof openSessionContinuation>;
          startDesktopNewSession({
            selected,
            guard: (next) => {
              const apply = () => {
                if (
                  hub.selectionVersion() !== selection ||
                  continuationKeyRef.current !== continuationKey
                )
                  return;
                store = openSessionContinuation(client, selected, access, draft, rejectedRequestId);
                if (store) next();
              };
              return appNav?.app.leaveWorkspaceIfActive
                ? appNav.app.leaveWorkspaceIfActive(apply)
                : apply();
            },
            select: () => {
              if (!store) return;
              hub.select(undefined, false, {
                sourceId: selected.id,
                token: sessionContinuationToken(store),
              });
            },
          });
        }
      : undefined;
  useEffect(() => {
    const key = getShortcutDefinition("new-session");
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.repeat ||
        entry.state !== "ready" ||
        !matchesShortcut(event, key) ||
        document.querySelector('[aria-modal="true"]')
      )
        return;
      event.preventDefault();
      startDesktopNewSession({
        selected,
        select: hub.select,
        guard: appNav?.app.leaveWorkspaceIfActive,
      });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [entry.state, selected, hub.select, appNav]);
  const continuation = useSessionViewStore((state) => state.historyContinuation);
  const continuationDialog = continuation ? (
    <SessionHistoryContinuationDialog request={continuation} />
  ) : null;
  const interactive =
    hasDesktopConversation() &&
    !hub.selected?.remote &&
    hub.selected?.availability === "readable" &&
    isLiveSessionAgent(hub.selected.agent);
  const metadataOnly = selected && !selected.remote && hasMetadataOnlySessionHistory(selected);
  const history = useSessionHistory(
    hub.selected,
    hub.enabled && !interactive && !metadataOnly && !showNewSession,
    hub.historyRevision,
  );
  const [enabling, setEnabling] = useState(false);
  const [enableError, setEnableError] = useState("");
  const enableLock = useRef(false);
  const sessionKey = JSON.stringify([
    hub.selected?.remote?.host_id,
    hub.selected?.workspace_id,
    hub.selected?.id,
  ]);
  const { historyRef, loadEarlier } = useSessionHistoryScroll(
    sessionKey,
    history,
    hub.selected?.remote ? undefined : hub.selected?.id,
  );
  const viewingSession =
    hub.runtimeReady &&
    !hub.workspacesLoading &&
    hub.enabled &&
    !creating &&
    !metadataOnly &&
    !hub.selected?.remote
      ? hub.selected?.id
      : undefined;
  useLayoutEffect(() => {
    const notifications = globalThis.window?.agentkibDesktop?.notifications;
    if (!viewingSession || !notifications) return;
    void notifications.observeSession(viewingSession).catch(() => undefined);
    return () => void notifications.observeSession(null).catch(() => undefined);
  }, [viewingSession]);

  const enable = async () => {
    if (enableLock.current) return;
    enableLock.current = true;
    setEnabling(true);
    setEnableError("");
    await withAsyncCleanup(
      async () => {
        try {
          useAppStore.getState().setRuntime(await api.setSessionIndexEnabled(true));
        } catch (error) {
          setEnableError(localizeMessage(error));
        }
      },
      () => {
        enableLock.current = false;
        setEnabling(false);
      },
    );
  };

  if (!hub.runtimeReady || hub.workspacesLoading)
    return <EmbeddedSessionLoading label={tr("sessions.loading")} />;
  if (entry.state === "index-disabled" || (!selected && entry.state === "remote-only")) {
    const remoteOnly = entry.state === "remote-only";
    return (
      <SessionEntryState
        icon={remoteOnly ? Monitor : Database}
        title={tr(remoteOnly ? "sessions.remoteReadOnly" : "conversations.indexDisabled")}
      >
        {enableError && <Notice error>{enableError}</Notice>}
        {(!remoteOnly || hasDesktopConversation()) && (
          <Button disabled={enabling} aria-busy={enabling} onClick={() => void enable()}>
            <span className="grid size-3.5 place-items-center" aria-hidden>
              <DelayedSpinner active={enabling} />
            </span>
            {tr(remoteOnly ? "sessions.enableLocalIndex" : "conversations.enable")}
          </Button>
        )}
      </SessionEntryState>
    );
  }

  return (
    <div className="session-hub-page flex min-w-0 min-h-0 flex-1 flex-col text-sm">
      {continuationDialog}
      {hub.hiddenSessionNotice && !creating && <Notice>{tr("sessions.hiddenRecord")}</Notice>}
      {showNewSession ? (
        <NewSessionPane
          notInstalled={entry.notInstalled}
          disabled={entry.disabled}
          continuedDraft={continuedDraft}
          onContinuedDraftConsumed={
            continuedDraft &&
            source &&
            (() => {
              if (!consumeSessionContinuation(client, continuedDraft)) return;
              windowConversation?.setDraft(source.id, "");
              windowConversation?.attachmentDrafts.take(
                composerAttachmentDraftKey(source.id, source.workspace_id, access),
              );
            })
          }
        />
      ) : interactive ? (
        <DesktopConversationPane
          sessionId={selected?.id}
          onContinueInNewSession={continueInNewSession}
        />
      ) : metadataOnly ? (
        <SessionPlatformProvider platform={platform}>
          <MetadataOnlySessionHistory
            agent={selected.agent}
            locale={locale}
            onNewSession={
              continueInNewSession &&
              (() =>
                continueFromMetadataOnlyHistory(client, selected, access, continueInNewSession))
            }
          />
        </SessionPlatformProvider>
      ) : selected ? (
        <div
          className="session-hub-body min-h-0 flex-1 overflow-auto overscroll-contain p-6 px-7 pb-8 [overflow-anchor:none] max-[600px]:p-4"
          ref={historyRef}
          tabIndex={0}
        >
          <SessionHistoryContent
            selected={selected}
            history={history}
            sessionKey={sessionKey}
            loadEarlier={loadEarlier}
            viewportRef={historyRef}
          />
        </div>
      ) : creating && entry.state === "workspaces-unavailable" ? (
        <SessionEntryState icon={CircleAlert} title={tr("sessions.directoryNotUpdated")}>
          <Button onClick={hub.retryWorkspaces}>{tr("sessions.retry")}</Button>
        </SessionEntryState>
      ) : creating && entry.state === "no-agent" ? (
        <SessionEntryState icon={Bot} title={tr("sessions.noAvailableAgent")}>
          {hasDesktopConversation() && (
            <Button
              onClick={() =>
                void navigate({ to: "/settings", search: { settingsSection: "tools" } })
              }
            >
              {tr("nav.settings")}
            </Button>
          )}
        </SessionEntryState>
      ) : creating ? (
        <EmbeddedSessionLoading label={tr("sessions.loading")} />
      ) : (
        <div className="session-hub-body min-h-0 flex-1 overflow-auto overscroll-contain">
          <div className="mx-auto w-full max-w-[1500px] px-6 pb-10 pt-5 max-[640px]:px-4">
            <WorkbenchOverview hub={hub} />
          </div>
        </div>
      )}
    </div>
  );
}

function SessionEntryState({
  icon: Icon,
  title,
  children,
}: {
  icon: typeof Database;
  title: string;
  children?: ReactNode;
}) {
  return (
    <div className="session-state flex min-w-0 flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
      <Icon size={28} aria-hidden />
      <h1 className="text-lg font-semibold">{title}</h1>
      {children}
    </div>
  );
}
