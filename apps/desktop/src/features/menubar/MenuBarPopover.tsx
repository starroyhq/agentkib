import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { Button } from "@agentkib/ui/button";
import { useQueryClient } from "@tanstack/react-query";
import { Check, ExternalLink, MoreHorizontal, Plus, Power, Settings } from "lucide-react";
import { SESSION_COLLECTIONS } from "@agentkib/runtime-protocol";
import {
  homeSessionCopy,
  publishUserTodoUpdate,
  useUserTodos,
  type HomeListGroups,
} from "@agentkib/session-ui";
import type { UserTodoEntry } from "@agentkib/web-client";
import { cn } from "cn";
import { Skeleton } from "@/components/ui/skeleton";
import { hasDesktopConversation } from "@/core/conversation-bridge";
import { desktopApi } from "@/core/desktop";
import type { AppNavigationRequest, ConversationSessionSummary } from "@/core/types";
import { useI18n } from "@/core/useI18n";
import { continuationIndexingEnabled } from "@/features/home/home-continuations";
import { homeKeys, useHomeRemoteStatus, useHomeWorkspaces } from "@/features/home/home-query";
import { useHomeReplies } from "@/features/home/home-replies";
import { homeSessionGroups } from "@/features/home/home-sessions";
import {
  DEFAULT_QUOTA_PREFERENCES,
  useQuotaPreferences,
  useQuotaQueryEvents,
  useQuotaRefreshJob,
  useQuotaRefreshMutation,
  useQuotaSnapshot,
} from "@/features/quota/quota-query";
import { useConversationCatalog } from "@/features/sessions/conversation-catalog";
import { useDesktopConversationWindow } from "@/features/sessions/DesktopConversationWindow";
import { sessionGroupLabels } from "@/features/sessions/session-catalog";
import { sessionTitlePreview } from "@/features/sessions/session-preview-titles";
import { displaySessionTitle } from "@/features/workspace/session-title";
import { QuotaPanel, QuotaRing, quotaRingProviders } from "./menubar-quota";
import { MenuBarRemoteMenuItem, MenuBarRemotePill, useMenuBarRemote } from "./menubar-remote";
import {
  allocateMenuBarPriorityItems,
  filterMenuBarReview,
  MenuBarSessions,
} from "./menubar-sessions";
import { selectMenuBarTodos, type MenuBarTodosModel } from "./menubar-todos";
import {
  usePopoverHeight,
  usePopoverMaterial,
  usePopoverOpen,
  usePopoverRuntime,
} from "./use-popover";
import "./menubar-popover.css";

type Session = ConversationSessionSummary;

const EMPTY_SESSION_GROUPS: HomeListGroups<Session> = {
  needsYou: [],
  unconfirmed: [],
  approvalUnavailable: [],
  running: [],
  review: [],
  recent: [],
};

const openMain = (request?: AppNavigationRequest) =>
  void desktopApi()
    .shell.openMain(request)
    .catch(() => undefined);

export type ScrollFade = "none" | "top" | "bottom" | "both";

export function computeScrollFade({
  scrollTop,
  clientHeight,
  scrollHeight,
}: {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
}): ScrollFade {
  if (clientHeight <= 0 || scrollHeight <= clientHeight + 1) return "none";
  const top = scrollTop > 1;
  const bottom = scrollTop + clientHeight < scrollHeight - 1;
  if (top && bottom) return "both";
  if (top) return "top";
  if (bottom) return "bottom";
  return "none";
}

function useScrollFade(
  scrollRef: RefObject<HTMLDivElement | null>,
  contentRef: RefObject<HTMLDivElement | null>,
  opened: number,
): ScrollFade {
  const [fade, setFade] = useState<ScrollFade>("none");

  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const sync = () => {
      const next = computeScrollFade(scroller);
      setFade((current) => (current === next ? current : next));
    };
    sync();
    scroller.addEventListener("scroll", sync, { passive: true });
    window.addEventListener("resize", sync);
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(sync) : undefined;
    observer?.observe(scroller);
    if (contentRef.current) observer?.observe(contentRef.current);
    return () => {
      scroller.removeEventListener("scroll", sync);
      window.removeEventListener("resize", sync);
      observer?.disconnect();
    };
  }, [scrollRef, contentRef, opened]);

  return fade;
}

/**
 * Slim menu bar popover (P24 Option 1 + D26):
 * header with quota percentage pills, compact remote status capsule and `⋯` menu;
 * in-place approvals, 1-line collapsed running summary, denoised review list (max 3);
 * single-row footer with `Open AgentKib` and `+ New`.
 */
export function MenuBarPopover() {
  const { locale, tr, formatRelativeTime, localizeMessage } = useI18n();
  const t = homeSessionCopy(locale);
  const material = usePopoverMaterial();
  const { open, opened } = usePopoverOpen();
  const runtime = usePopoverRuntime(open);
  const indexEnabled = continuationIndexingEnabled(runtime);
  const controlled = hasDesktopConversation();
  const catalog = useConversationCatalog(open && indexEnabled, indexEnabled);
  const replies = useHomeReplies(catalog.sessions);
  const userTodos = useUserTodos();
  const windowClient = useDesktopConversationWindow()?.client;
  const queryClient = useQueryClient();
  const workspacesQuery = useHomeWorkspaces();
  const workspaces = useMemo(() => workspacesQuery.data ?? [], [workspacesQuery.data]);
  const remoteQuery = useHomeRemoteStatus();
  const snapshot = useQuotaSnapshot().data;
  const preferences = useQuotaPreferences().data ?? DEFAULT_QUOTA_PREFERENCES;
  const refreshJob = useQuotaRefreshJob().data;
  const refreshQuota = useQuotaRefreshMutation();
  const [quotaError, setQuotaError] = useState<string>();
  const [quotaOpen, setQuotaOpen] = useState<{ opened: number; id: string | undefined }>();
  const [menuState, setMenuState] = useState<{ opened: number; open: boolean }>();
  const [runningState, setRunningState] = useState<{ opened: number; open: boolean }>();
  useQuotaQueryEvents();

  const shownQuotaId = quotaOpen?.opened === opened ? quotaOpen.id : undefined;
  const menuOpen = menuState?.opened === opened ? menuState.open : false;
  const runningExpanded = runningState?.opened === opened ? runningState.open : false;

  const setMenuOpen = (next: boolean) => setMenuState({ opened, open: next });
  const closeMenu = () => setMenuState({ opened, open: false });

  const remote = useMenuBarRemote(
    remoteQuery.data,
    () => void queryClient.invalidateQueries({ queryKey: homeKeys.remoteStatus() }),
    () => {
      closeMenu();
      openMain({ page: "settings", settings_section: "remote", configure_popover: false });
    },
  );

  // Each opening reads workspaces, remote status, and user todos again; sessions follow the catalog while open.
  useEffect(() => {
    if (!open) return;
    void queryClient.invalidateQueries({ queryKey: homeKeys.workspaces() });
    void queryClient.invalidateQueries({ queryKey: homeKeys.remoteStatus() });
    if (windowClient) publishUserTodoUpdate(windowClient, "refresh");
  }, [open, queryClient, windowClient]);

  // Escape closes nested overlays (`⋯` menu, then quota panel) before hiding the popover.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (menuOpen) {
        event.preventDefault();
        setMenuState({ opened, open: false });
        return;
      }
      if (shownQuotaId) {
        event.preventDefault();
        setQuotaOpen({ opened, id: undefined });
        return;
      }
      void desktopApi().shell.hideWindow();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [menuOpen, opened, shownQuotaId]);

  const menuRef = useRef<HTMLDivElement>(null);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  const remotePillRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (
        menuRef.current?.contains(target) ||
        menuTriggerRef.current?.contains(target) ||
        remotePillRef.current?.contains(target)
      ) {
        return;
      }
      setMenuState({ opened, open: false });
    };
    window.addEventListener("mousedown", onPointerDown);
    return () => window.removeEventListener("mousedown", onPointerDown);
  }, [menuOpen, opened]);

  const groups = useMemo(() => {
    const value = homeSessionGroups(catalog.sessions, {
      recent: 0,
      unconfirmed: replies.unconfirmed,
    });
    // An answered request stays off the list until the catalog reports the session again.
    return replies.answered.size
      ? {
          ...value,
          needsYou: value.needsYou.filter(
            ({ session, need }) =>
              (need !== "approval" && need !== "question") || !replies.answered.has(session.id),
          ),
        }
      : value;
  }, [catalog.sessions, replies.unconfirmed, replies.answered]);

  const filteredReview = useMemo(() => filterMenuBarReview(groups.review), [groups.review]);
  const activeTodos = useMemo(
    () => selectMenuBarTodos(userTodos?.summary?.entries ?? []),
    [userTodos?.summary?.entries],
  );

  const labels = useMemo(
    () =>
      sessionGroupLabels(catalog.sessions, [
        ...workspaces,
        ...Object.entries(SESSION_COLLECTIONS).map(([kind, id]) => ({
          id,
          name: tr(kind === "projectless" ? "sessions.projectless" : "sessions.unclassified"),
          path: "",
        })),
      ]),
    [catalog.sessions, workspaces, tr],
  );
  const sessionNotice: ReactNode = !indexEnabled ? (
    <Notice text={tr("menubar.indexOff")} />
  ) : !catalog.usable ? (
    catalog.error !== undefined && !catalog.refreshing ? (
      <Notice text={localizeMessage(catalog.error) || tr("home.continuationsError")} />
    ) : (
      <Placeholder />
    )
  ) : undefined;

  // The first visible approval (below pinned todos) opens as a card each time the popover opens,
  // until the person folds it or opens another; a choice holds for the opening it was made in.
  const [expanded, setExpanded] = useState<{ opened: number; id: string | undefined }>();
  const manualExpanded = expanded?.opened === opened ? expanded.id : undefined;
  const visibleGroups = sessionNotice ? EMPTY_SESSION_GROUPS : groups;
  const { visibleNeedsYou: popoverVisibleNeedsYou } = allocateMenuBarPriorityItems(
    activeTodos,
    visibleGroups.needsYou,
    manualExpanded,
  );
  const firstApproval = popoverVisibleNeedsYou.find(({ need }) => need === "approval")?.session.id;
  const shownExpanded = expanded?.opened === opened ? expanded.id : firstApproval;
  const describe = (session: Session) => ({
    title: displaySessionTitle(session.title, tr, sessionTitlePreview(session.id)),
    workspace:
      labels.get(session.id) ?? workspaces.find(({ id }) => id === session.workspace_id)?.name,
    time: session.updated_at ? formatRelativeTime(session.updated_at) : undefined,
  });

  const providers = quotaRingProviders(snapshot, preferences);
  const quotaProvider = providers.find((provider) => provider.id === shownQuotaId);
  const quotaBusy = refreshJob?.state === "queued" || refreshJob?.state === "running";

  const top = useRef<HTMLDivElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const bottom = useRef<HTMLElement>(null);
  usePopoverHeight(top, list, bottom, menuRef, menuOpen);
  const scrollFade = useScrollFade(scroll, list, opened);
  const effectiveScrollFade: ScrollFade = material === "solid" ? "none" : scrollFade;

  const openSession = (session: Session) =>
    openMain({ page: "sessions", session_id: session.id, configure_popover: false });
  const openTodoSource = (todo: UserTodoEntry) => {
    if (todo.source.state !== "deleted" && todo.source.sessionId) {
      const turnId = todo.source.turnId?.trim();
      openMain({
        page: "sessions",
        session_id: todo.source.sessionId,
        ...(turnId ? { turn_id: turnId } : {}),
        configure_popover: false,
      });
      return;
    }
    openMain({ page: "home", configure_popover: false });
  };
  const todosModel: MenuBarTodosModel | undefined =
    userTodos && activeTodos.length > 0
      ? {
          entries: activeTodos,
          canWrite: userTodos.canWrite,
          busy: userTodos.busy,
          feedback: userTodos.feedback,
          sourceSession: (todo) =>
            todo.source.sessionId
              ? catalog.sessions.find(({ id }) => id === todo.source.sessionId)
              : undefined,
          workspaceName: (todo) => workspaces.find(({ id }) => id === todo.workspaceId)?.name,
          onChoose: (todo, optionId) => {
            void userTodos.mutate(todo, { action: "choose", optionId });
          },
          onOpenSource: openTodoSource,
        }
      : undefined;
  const attention =
    groups.needsYou.length + activeTodos.length + groups.running.length + filteredReview.length;

  let content: ReactNode;
  if (!runtime) content = <Placeholder />;
  else if (sessionNotice && !todosModel) content = sessionNotice;
  else if (
    !sessionNotice &&
    !attention &&
    !groups.unconfirmed.length &&
    !groups.approvalUnavailable.length
  )
    content = (
      <div className="grid justify-items-center gap-2 px-6 py-5 text-center">
        <span className="menubar-badge-success grid size-9 place-items-center rounded-full">
          <Check aria-hidden="true" size={18} strokeWidth={2.5} />
        </span>
        <h2 className="text-sm font-semibold text-[var(--mb-ink)]">{t.allClear}</h2>
      </div>
    );
  else
    content = (
      <>
        <MenuBarSessions
          groups={visibleGroups}
          todos={todosModel}
          describe={describe}
          replies={controlled ? replies : undefined}
          workspacePath={(session) =>
            workspaces.find(({ id }) => id === session.workspace_id)?.path
          }
          expanded={shownExpanded}
          runningExpanded={runningExpanded}
          onToggleRunning={() => setRunningState({ opened, open: !runningExpanded })}
          onExpand={(id) => setExpanded({ opened, id })}
          onOpen={openSession}
          onOpenHome={() => openMain({ page: "home", configure_popover: false })}
        />
        {sessionNotice}
      </>
    );

  const canCreateNewSession = indexEnabled && controlled;

  return (
    <main
      data-material={material}
      className="menubar-popover relative flex h-screen flex-col overflow-hidden"
    >
      <div ref={top} className="flex flex-col gap-2 pb-1 pt-[var(--mb-pad-y)]">
        <header className="flex items-center gap-1.5 px-[var(--mb-pad-x)]">
          <h1 className="mr-auto truncate text-[14px] font-semibold tracking-[-0.01em]">
            AgentKib
          </h1>
          {providers.map((provider) => (
            <QuotaRing
              key={provider.id}
              provider={provider}
              selected={provider.id === shownQuotaId}
              onClick={() => {
                closeMenu();
                setQuotaError(undefined);
                setQuotaOpen({
                  opened,
                  id: shownQuotaId === provider.id ? undefined : provider.id,
                });
              }}
            />
          ))}
          {remote.configured ? (
            <div
              ref={remotePillRef}
              data-menubar-capsule="overflow"
              className={cn(
                "menubar-header-capsule inline-flex h-7 shrink-0 items-center overflow-hidden rounded-full",
                menuOpen && "is-open",
              )}
            >
              <MenuBarRemotePill
                remote={remote}
                segmented
                onClick={() => {
                  setQuotaOpen({ opened, id: undefined });
                  setMenuOpen(!menuOpen);
                }}
              />
              <span
                aria-hidden="true"
                className="menubar-header-capsule-divider h-3.5 w-px shrink-0"
              />
              <Button
                ref={menuTriggerRef}
                variant="bare"
                size="content"
                aria-label={tr("common.moreActions")}
                aria-expanded={menuOpen}
                aria-haspopup="menu"
                className="menubar-header-capsule-segment grid h-full w-7 shrink-0 place-items-center rounded-none text-[var(--mb-ink-muted)] outline-none hover:text-[var(--mb-ink)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60"
                onClick={() => {
                  setQuotaOpen({ opened, id: undefined });
                  setMenuOpen(!menuOpen);
                }}
              >
                <MoreHorizontal aria-hidden="true" className="size-4" />
              </Button>
            </div>
          ) : (
            <Button
              ref={menuTriggerRef}
              variant="bare"
              size="content"
              aria-label={tr("common.moreActions")}
              aria-expanded={menuOpen}
              aria-haspopup="menu"
              className={cn(
                "menubar-pill grid size-7 shrink-0 place-items-center rounded-full text-[var(--mb-ink-muted)] outline-none hover:text-[var(--mb-ink)] focus-visible:ring-2 focus-visible:ring-ring/60",
                menuOpen &&
                  "border-[var(--mb-ink)]/35 bg-[var(--mb-pill-hover)] text-[var(--mb-ink)]",
              )}
              onClick={() => {
                setQuotaOpen({ opened, id: undefined });
                setMenuOpen(!menuOpen);
              }}
            >
              <MoreHorizontal aria-hidden="true" className="size-4" />
            </Button>
          )}
        </header>
        {quotaProvider && snapshot && (
          <QuotaPanel
            provider={quotaProvider}
            snapshot={snapshot}
            preferences={preferences}
            refreshing={quotaBusy || refreshQuota.isPending}
            error={quotaError}
            onRefresh={() => {
              setQuotaError(undefined);
              void refreshQuota
                .mutateAsync()
                .catch((reason: unknown) => setQuotaError(localizeMessage(reason)));
            }}
            onOpen={() =>
              openMain({ page: "quota", provider: quotaProvider.id, configure_popover: false })
            }
          />
        )}
      </div>

      {menuOpen && (
        <div
          ref={menuRef}
          role="menu"
          aria-label={tr("common.moreActions")}
          className="menubar-menu absolute right-[var(--mb-pad-x)] top-[calc(var(--mb-pad-y)+34px)] z-30 w-60 rounded-xl p-1"
        >
          {remote.configured && (
            <>
              <MenuBarRemoteMenuItem
                remote={remote}
                onOpenSettings={() => {
                  closeMenu();
                  openMain({
                    page: "settings",
                    settings_section: "remote",
                    configure_popover: false,
                  });
                }}
              />
              <div role="separator" className="my-1 h-px bg-[var(--mb-divider)]" />
            </>
          )}
          <MenuActionButton
            onClick={() => {
              closeMenu();
              openMain({ page: "settings", settings_section: "general", configure_popover: false });
            }}
          >
            <Settings aria-hidden="true" className="size-4 text-[var(--mb-ink-muted)]" />
            <span>{tr("menubar.settings")}</span>
          </MenuActionButton>
          <div role="separator" className="my-1 h-px bg-[var(--mb-divider)]" />
          <MenuActionButton
            destructive
            onClick={() => {
              closeMenu();
              void desktopApi().shell.quit();
            }}
          >
            <Power aria-hidden="true" className="size-4" />
            <span>{tr("menubar.quit")}</span>
          </MenuActionButton>
        </div>
      )}

      <div
        ref={scroll}
        data-scroll-fade={effectiveScrollFade}
        className="menubar-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain"
      >
        <div ref={list}>{content}</div>
      </div>

      <footer
        ref={bottom}
        className="menubar-footer flex items-center gap-2 px-[var(--mb-pad-x)] pb-[var(--mb-pad-y)] pt-1"
      >
        <Button
          variant="bare"
          size="content"
          className="menubar-pill inline-flex h-[34px] min-w-0 flex-1 items-center justify-center gap-1.5 rounded-full px-3.5 text-[13px] font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
          onClick={() =>
            openMain(indexEnabled ? undefined : { page: "home", configure_popover: false })
          }
        >
          <ExternalLink aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="truncate">{tr("menubar.openApp")}</span>
        </Button>
        <Button
          variant="bare"
          size="content"
          disabled={!canCreateNewSession}
          className="menubar-primary-button inline-flex h-[34px] shrink-0 items-center justify-center gap-1 rounded-full px-4 text-[13px] font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring/60 disabled:opacity-100"
          onClick={() => openMain({ page: "home", configure_popover: false })}
        >
          <Plus aria-hidden="true" className="size-4 shrink-0" strokeWidth={2.25} />
          <span>{tr("menubar.new")}</span>
        </Button>
      </footer>
    </main>
  );
}

function MenuActionButton({
  destructive = false,
  onClick,
  children,
}: {
  destructive?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Button
      variant="bare"
      size="content"
      role="menuitem"
      className={cn(
        "menubar-row-button flex h-8 w-full items-center justify-start gap-2.5 rounded-lg px-2.5 text-left text-[13px] font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
        destructive ? "text-[var(--mb-danger-fg)]" : "text-[var(--mb-ink)]",
      )}
      onClick={onClick}
    >
      {children}
    </Button>
  );
}

function Notice({ text }: { text: string }) {
  return (
    <div className="grid justify-items-center px-6 py-7 text-center">
      <p className="text-sm font-medium text-[var(--mb-ink-muted)]">{text}</p>
    </div>
  );
}

/** Rows standing in while the first catalog read is on its way; never a "loading" card. */
function Placeholder() {
  return (
    <div aria-busy="true" className="grid gap-2 px-[var(--mb-pad-x)] py-2">
      <div className="menubar-tile grid gap-2 p-2.5">
        {[0, 1].map((row) => (
          <div key={row} className="flex items-center gap-2.5 py-1">
            <Skeleton className="size-8 rounded-[9px]" />
            <div className="grid flex-1 gap-1.5">
              <Skeleton className="h-3.5 w-3/5" />
              <Skeleton className="h-3 w-2/5" />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
