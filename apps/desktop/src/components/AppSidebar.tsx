import { useDelayedBusy, useUserTodos } from "@agentkib/session-ui";
import { SkeletonListRows } from "@/components/ui/skeleton-layouts";
import { navigationStyles } from "@/components/navigationStyles";
import { Button } from "@agentkib/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useEffect, useId, useRef, useState, type ComponentType, type ReactNode } from "react";
import {
  Bot,
  ChevronRight,
  FolderGit2,
  GitCompareArrows,
  Menu,
  MonitorSmartphone,
  Settings,
  SlidersHorizontal,
  Split,
  Star,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "cn";
import { SidebarSearchButton } from "./SidebarSearchButton";
import { SettingsSolid } from "./SidebarActiveIcons";
import { useAppStore } from "@/stores/app-store";
import {
  ariaShortcut,
  currentAppPlatform,
  getShortcutDefinition,
  type ShortcutId,
} from "@/core/keyboard-shortcuts";
import type { QuotaSnapshot, WorkspaceSummary } from "@/core/types";
import { QuotaNavigationButton } from "@/features/quota/QuotaNavigationButton";
import type { GlobalPage, Page } from "@/features/app/app-route";
import { useRetainedScroll } from "@/features/app/useRetainedScroll";
import { SidebarPanelTarget } from "@/features/app/SidebarPanel";
import { useSidebarViewStore } from "@/features/app/sidebar-view-store";
import {
  workspaceTaskEntries,
  workspaceDevelopmentEntries,
} from "@/features/workspace/workspace-navigation";
import { workspaceTreeEntries, workspaceWorktreeLabel } from "@/features/workspace/workspace-tree";
import { SessionDirectory } from "@/features/sessions/SessionDirectory";
import { useSessionViewStore } from "@/features/sessions/session-view-store";
import { RemoteConnectionPanel } from "@/features/remote/RemoteConnectionPanel";
import logo from "../../resources/assets/agentkib-icon-mark.png";

export interface SidebarEntry<T extends string> {
  id: T;
  label: string;
  icon: ComponentType<{ size?: number }>;
  activeIcon?: ComponentType<{ size?: number }>;
  badge?: number;
  shortcut?: ShortcutId;
}

export type AgentFilter = "all" | "enabled" | "available";
export type AppSidebarContext =
  | { kind: "sessions" }
  | { kind: "global" }
  | { kind: "agents"; filter: AgentFilter; onFilterChange: (filter: AgentFilter) => void };

// 与 styles.css 中窄窗口抽屉的断点（max-width: 1023px）一致。
const DESKTOP_LAYOUT_QUERY = "(min-width: 1024px)";

const agentFilters: Array<[AgentFilter, string]> = [
  ["all", "agents.filter.all"],
  ["enabled", "agents.filter.enabled"],
  ["available", "agents.filter.available"],
];

export function AppSidebar(props: {
  active: GlobalPage | "settings";
  entries: SidebarEntry<GlobalPage>[];
  quotaSnapshot?: QuotaSnapshot;
  onNavigate: (page: GlobalPage) => void;
  onSettings: () => void;
  onRemoteSettings?: () => void;
  onOpenSearch?: () => void;
  searchOpen?: boolean;
  collapsed: boolean;
  context?: AppSidebarContext;
  workspaces?: WorkspaceSummary[];
  workspacesPending?: boolean;
  workspacesError?: string;
  onRetryWorkspaces?: () => void;
  favoriteWorkspaceIds?: string[];
  onOpenWorkspace?: (workspace: WorkspaceSummary, page?: Page) => void;
  onCollapsedChange?: (collapsed: boolean) => void;
  activeWorkspaceId?: string;
  workspacePage?: Page;
  changeCount?: number;
  onWorkspaceNavigate?: (page: Page) => void;
  secondary?: ReactNode;
  mobileDrawer?: { open: boolean; setOpen: (open: boolean) => void };
}) {
  const { t: tr } = useTranslation();
  const { active, context, collapsed } = props;
  const todos = useUserTodos();
  const homeBadge = todos?.summary ? (todos.attentionCount ?? 0) + todos.summary.count : undefined;
  const showWorkspaceLoading = useDelayedBusy(Boolean(props.workspacesPending));
  const hasPanel = ["workspaces", "sessions", "agents", "catalog", "settings"].includes(active);
  const [localMobileOpen, setLocalMobileOpen] = useState(false);
  const mobileOpen = props.mobileDrawer?.open ?? localMobileOpen;
  const setMobileOpen = props.mobileDrawer?.setOpen ?? setLocalMobileOpen;
  const [desktopLayout, setDesktopLayout] = useState(() =>
    typeof window.matchMedia === "function"
      ? window.matchMedia(DESKTOP_LAYOUT_QUERY).matches
      : window.innerWidth >= 1024,
  );
  const [remoteOpen, setRemoteOpen] = useState(false);
  const sidebarId = useId();
  const panelId = useId();
  const asideRef = useRef<HTMLElement>(null);
  const [scrollOffsets] = useState(() => new Map<string, number>());
  const scrollRef = useRetainedScroll(active, scrollOffsets);
  const setSidebarCollapsed = useAppStore((state) => state.setSidebarCollapsed);
  const workerDrawerFocusTick = useSessionViewStore((state) => state.workerDrawerFocusTick);
  const handledDrawerFocusTickRef = useRef(workerDrawerFocusTick);
  const pendingDrawerFocusRef = useRef<"idle" | "expanding" | "waiting">("idle");
  const expandedWorkspaces = useSidebarViewStore((state) => state.expandedWorkspaces);
  const setWorkspaceExpanded = useSidebarViewStore((state) => state.setWorkspaceExpanded);
  const platform = currentAppPlatform();

  useEffect(() => {
    if (props.searchOpen || active === "settings") setMobileOpen(false);
  }, [active, props.searchOpen, setMobileOpen]);
  useEffect(() => {
    if (
      props.activeWorkspaceId &&
      !(props.activeWorkspaceId in useSidebarViewStore.getState().expandedWorkspaces)
    )
      setWorkspaceExpanded(props.activeWorkspaceId, true);
  }, [props.activeWorkspaceId, setWorkspaceExpanded]);

  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const desktop = window.matchMedia(DESKTOP_LAYOUT_QUERY);
    const syncDesktopLayout = (event?: MediaQueryListEvent) => {
      const matches = event?.matches ?? desktop.matches;
      setDesktopLayout(matches);
      if (matches) setMobileOpen(false);
      const visible = matches ? !collapsed : mobileOpen;
      if (!visible && pendingDrawerFocusRef.current !== "idle") {
        pendingDrawerFocusRef.current = "idle";
      }
    };
    desktop.addEventListener("change", syncDesktopLayout);
    return () => desktop.removeEventListener("change", syncDesktopLayout);
  }, [collapsed, mobileOpen, setMobileOpen]);

  useEffect(() => {
    const aside = asideRef.current;
    const closeAfterSelection = (event: Event) => {
      if (
        event.target instanceof Element &&
        event.target.closest("[data-sidebar-navigate], [data-session-entry], [role=tab]")
      )
        setMobileOpen(false);
    };
    aside?.addEventListener("click", closeAfterSelection);
    return () => aside?.removeEventListener("click", closeAfterSelection);
  }, [setMobileOpen]);

  useEffect(() => {
    if (!mobileOpen) return;
    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const getButtons = () =>
      Array.from(
        asideRef.current?.querySelectorAll<HTMLElement>(
          'button:not(:disabled), input, [tabindex="0"], a[href]',
        ) ?? [],
      ).filter((element) => element.getClientRects().length > 0);
    const workerDrawerToggle =
      pendingDrawerFocusRef.current !== "idle"
        ? asideRef.current?.querySelector<HTMLElement>(
            "[data-worker-drawer] .worker-drawer-header-btn:not(:disabled)",
          )
        : null;
    if (workerDrawerToggle) {
      workerDrawerToggle.focus();
    } else {
      getButtons()[0]?.focus();
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setMobileOpen(false);
      }
      if (event.key !== "Tab" || event.defaultPrevented) return;
      const buttons = getButtons();
      const first = buttons[0];
      const last = buttons.at(-1);
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      previousFocus?.focus();
    };
  }, [mobileOpen, setMobileOpen]);

  const onCollapsedChange = props.onCollapsedChange;
  const expandPanel = () => {
    setSidebarCollapsed(false);
    onCollapsedChange?.(false);
  };

  useEffect(() => {
    if (workerDrawerFocusTick <= handledDrawerFocusTickRef.current) return;
    handledDrawerFocusTickRef.current = workerDrawerFocusTick;
    if (active !== "sessions") return;
    const isDesktop =
      typeof window.matchMedia === "function"
        ? window.matchMedia(DESKTOP_LAYOUT_QUERY).matches
        : window.innerWidth >= 1024;
    const needsExpand = isDesktop ? collapsed : !mobileOpen;
    pendingDrawerFocusRef.current = needsExpand ? "expanding" : "waiting";
    if (isDesktop) {
      if (collapsed) {
        setSidebarCollapsed(false);
        onCollapsedChange?.(false);
      }
    } else if (!mobileOpen) {
      setMobileOpen(true);
    }
  }, [
    workerDrawerFocusTick,
    active,
    collapsed,
    mobileOpen,
    onCollapsedChange,
    setMobileOpen,
    setSidebarCollapsed,
  ]);

  useEffect(() => {
    if (pendingDrawerFocusRef.current === "idle") return;
    if (active !== "sessions") {
      pendingDrawerFocusRef.current = "idle";
      return;
    }
    const isDesktop =
      typeof window.matchMedia === "function"
        ? window.matchMedia(DESKTOP_LAYOUT_QUERY).matches
        : desktopLayout;
    const sidebarVisible = isDesktop ? !collapsed : mobileOpen;
    if (!sidebarVisible) {
      if (pendingDrawerFocusRef.current === "waiting") {
        pendingDrawerFocusRef.current = "idle";
      }
      return;
    }
    pendingDrawerFocusRef.current = "waiting";

    let raf = 0;
    let cancelled = false;
    let attempts = 0;
    const MAX_ATTEMPTS = 12;

    const tryFocus = () => {
      if (cancelled || pendingDrawerFocusRef.current === "idle") return;
      const dialogOpen = Boolean(document.querySelector('[data-slot="dialog-content"]'));
      const target = asideRef.current?.querySelector<HTMLElement>(
        "[data-worker-drawer] .worker-drawer-header-btn:not(:disabled)",
      );
      if (!dialogOpen && !target) {
        pendingDrawerFocusRef.current = "idle";
        return;
      }
      if (!dialogOpen && target && !target.closest("[inert]")) {
        target.focus();
        if (document.activeElement === target) {
          pendingDrawerFocusRef.current = "idle";
          return;
        }
      }
      attempts += 1;
      if (attempts >= MAX_ATTEMPTS) {
        pendingDrawerFocusRef.current = "idle";
        return;
      }
      raf = requestAnimationFrame(tryFocus);
    };

    // Defer past the commit and closing Dialog's return-focus microtask / modal inert teardown.
    raf = requestAnimationFrame(tryFocus);
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
    };
  }, [workerDrawerFocusTick, collapsed, mobileOpen, active, desktopLayout]);
  const navigate = (page: GlobalPage) => {
    const needsPanel = ["workspaces", "sessions", "agents", "catalog"].includes(page);
    if (needsPanel && active !== "settings") {
      // 窄窗口抽屉里面板本来就展开；只有桌面布局才需要（并持久化）展开偏好，
      // 否则在抽屉里点一下会悄悄改掉桌面端的折叠设置。
      if (window.matchMedia(DESKTOP_LAYOUT_QUERY).matches) expandPanel();
    } else setMobileOpen(false);
    props.onNavigate(page);
  };
  const panelTitle =
    active === "settings"
      ? tr("nav.settings")
      : tr(props.entries.find((entry) => entry.id === active)?.label ?? "nav.workspaces");
  const renderWorkspaceEntry = ({
    page,
    label,
    icon: Icon,
  }: (typeof workspaceTaskEntries)[number] | (typeof workspaceDevelopmentEntries)[number]) => (
    <Button
      key={page}
      variant="bare"
      size="content"
      data-sidebar-navigate
      className={cn(
        navigationStyles.appSidebarItem,
        "workspace-sidebar-child min-h-[34px] gap-2 py-[7px] px-2 text-xs!",
        props.workspacePage === page && navigationStyles.appSidebarItemActive,
      )}
      aria-current={props.workspacePage === page ? "page" : undefined}
      onClick={() => props.onWorkspaceNavigate?.(page)}
    >
      <Icon size={15} />
      <span className="truncate">{tr(label)}</span>
    </Button>
  );
  const renderActivityEntry = ({
    id,
    label,
    icon,
    activeIcon,
    badge,
    shortcut,
  }: SidebarEntry<GlobalPage>) => {
    const translatedLabel = tr(label);
    const shownBadge = id === "home" ? (homeBadge ?? badge) : badge;
    if (id === "quota")
      return (
        <QuotaNavigationButton
          key={id}
          snapshot={props.quotaSnapshot}
          label={translatedLabel}
          active={active === id}
          shortcut={shortcut ? ariaShortcut(getShortcutDefinition(shortcut), platform) : undefined}
          onClick={() => navigate(id)}
        />
      );
    const Icon = active === id && activeIcon ? activeIcon : icon;
    return (
      <Tooltip key={id}>
        <TooltipTrigger
          render={
            <Button
              variant="bare"
              size="content"
              className={cn(
                "activity-bar-item",
                id === "home" && "activity-bar-brand group/brand",
                active === id && "activity-bar-item-active",
              )}
              aria-label={translatedLabel}
              aria-description={
                id === "home" && shownBadge
                  ? tr("home.itemCount", { count: shownBadge })
                  : undefined
              }
              aria-current={active === id ? "page" : undefined}
              aria-keyshortcuts={
                shortcut ? ariaShortcut(getShortcutDefinition(shortcut), platform) : undefined
              }
              aria-controls={
                ["workspaces", "sessions", "agents", "catalog"].includes(id) ? panelId : undefined
              }
              onClick={() => navigate(id)}
            >
              {id === "home" ? (
                <>
                  <img
                    src={logo}
                    alt=""
                    aria-hidden="true"
                    className="size-7 object-contain transition-opacity duration-150 group-hover/brand:opacity-0 group-focus-visible/brand:opacity-0 motion-reduce:transition-none"
                  />
                  <span
                    aria-hidden="true"
                    className="absolute inset-0 grid place-items-center opacity-0 transition-opacity duration-150 group-hover/brand:opacity-100 group-focus-visible/brand:opacity-100 motion-reduce:transition-none"
                  >
                    <Icon size={20} />
                  </span>
                </>
              ) : (
                <Icon size={20} />
              )}
              <span className="sr-only">{translatedLabel}</span>
              {!!shownBadge && (
                <em
                  className={cn(
                    "activity-bar-badge absolute top-px right-0 min-w-[15px] h-[15px] px-[3px] rounded-[8px] text-[9px] leading-[15px] not-italic",
                    id === "catalog"
                      ? "bg-warning text-white"
                      : "bg-sidebar-primary text-sidebar-primary-foreground",
                  )}
                >
                  {shownBadge}
                </em>
              )}
            </Button>
          }
        />
        <TooltipContent side="right">{translatedLabel}</TooltipContent>
      </Tooltip>
    );
  };

  return (
    <>
      <Button
        variant="bare"
        size="content"
        className={cn("sidebar-mobile-trigger", mobileOpen && "invisible")}
        type="button"
        aria-expanded={mobileOpen}
        aria-controls={sidebarId}
        aria-label={tr("common.primaryNavigation")}
        data-sidebar-mobile-trigger=""
        onClick={() => setMobileOpen(true)}
      >
        <Menu size={19} />
      </Button>
      {mobileOpen && (
        <Button
          variant="bare"
          size="content"
          className="sidebar-mobile-backdrop"
          type="button"
          aria-label={tr("common.close")}
          onClick={() => setMobileOpen(false)}
        />
      )}
      <aside
        id={sidebarId}
        ref={asideRef}
        role={mobileOpen ? "dialog" : undefined}
        aria-modal={mobileOpen || undefined}
        // 只有作为抽屉对话框时才需要名称；否则内部的 <nav> 已经叫"主导航"，
        // 再给 aside 同名会出现两个同名地标。
        aria-label={mobileOpen ? tr("common.primaryNavigation") : undefined}
        className={cn(
          "app-sidebar app-sidebar-dual",
          active === "sessions" && "app-sidebar-sessions",
          collapsed && "app-sidebar-panel-collapsed",
          !hasPanel && "app-sidebar-no-panel",
          mobileOpen && "app-sidebar-open",
        )}
      >
        <div className="app-activity-bar">
          {props.entries.some(({ id }) => id === "home") ? (
            props.entries.filter(({ id }) => id === "home").map(renderActivityEntry)
          ) : (
            <div className="activity-bar-brand grid size-[38px] place-items-center [&_img]:size-7 [&_img]:object-contain">
              <img src={logo} alt="" aria-hidden="true" />
              <span className="sr-only">AgentKib</span>
            </div>
          )}
          {props.onOpenSearch && (
            <SidebarSearchButton
              onOpenSearch={props.onOpenSearch}
              className="activity-bar-search"
            />
          )}
          <nav
            className="activity-bar-navigation flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto [scrollbar-width:none]"
            aria-label={tr("common.primaryNavigation")}
          >
            {props.entries
              .filter(({ id }) => id !== "quota" && id !== "home")
              .map(renderActivityEntry)}
          </nav>
          <div className="activity-bar-footer flex flex-col gap-1.5">
            {props.entries.filter(({ id }) => id === "quota").map(renderActivityEntry)}
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="bare"
                    size="content"
                    className="activity-bar-item"
                    aria-label={tr("sessions.remote")}
                    onClick={() => {
                      setMobileOpen(false);
                      setRemoteOpen(true);
                    }}
                  >
                    <MonitorSmartphone size={19} />
                    <span className="sr-only">{tr("sessions.remote")}</span>
                  </Button>
                }
              />
              <TooltipContent side="right">{tr("sessions.remote")}</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="bare"
                    size="content"
                    className={cn(
                      "activity-bar-item",
                      active === "settings" && "activity-bar-item-active",
                    )}
                    aria-label={tr("nav.settings")}
                    aria-current={active === "settings" ? "page" : undefined}
                    aria-keyshortcuts={ariaShortcut(
                      getShortcutDefinition("open-settings"),
                      platform,
                    )}
                    onClick={() => {
                      setMobileOpen(false);
                      props.onSettings();
                    }}
                  >
                    {active === "settings" ? <SettingsSolid size={20} /> : <Settings size={20} />}
                    <span className="sr-only">{tr("nav.settings")}</span>
                  </Button>
                }
              />
              <TooltipContent side="right">{tr("nav.settings")}</TooltipContent>
            </Tooltip>
            <Button
              variant="bare"
              size="content"
              className="activity-bar-item activity-bar-mobile-close"
              aria-label={tr("common.close")}
              onClick={() => setMobileOpen(false)}
            >
              <X size={19} />
            </Button>
          </div>
        </div>
        <div
          id={panelId}
          className="app-context-sidebar"
          inert={!hasPanel || (collapsed && !mobileOpen)}
        >
          <div className="app-sidebar-content">
            {active !== "sessions" && (
              <div className="app-sidebar-header">
                <h2 className="context-sidebar-title m-0 px-2 text-[14px] font-[650] text-sidebar-foreground">
                  {panelTitle}
                </h2>
              </div>
            )}
            <div
              ref={scrollRef}
              className={cn(
                "context-sidebar-scroll",
                active === "sessions" && "flex flex-col !overflow-hidden !px-0",
              )}
            >
              {active === "workspaces" && (
                <nav
                  className="workspace-sidebar-directory grid gap-1.5"
                  aria-label={tr("sidebar.allWorkspaces")}
                >
                  {workspaceTreeEntries(props.workspaces ?? []).map(({ workspace, primary }) => {
                    const selected = props.activeWorkspaceId === workspace.id;
                    const expanded = expandedWorkspaces[workspace.id] ?? selected;
                    // A worktree sits under its main checkout and says whose it is.
                    const worktreeText = workspaceWorktreeLabel(workspace, primary, tr);
                    return (
                      <div
                        key={workspace.id}
                        className={cn("workspace-sidebar-group", primary && "ml-4")}
                        data-worktree-of={primary?.id}
                      >
                        <div
                          className={cn(
                            "workspace-sidebar-row flex items-center rounded-[8px]",
                            selected &&
                              "workspace-sidebar-row-active bg-[color-mix(in_srgb,var(--sidebar-accent)_50%,transparent)]",
                          )}
                        >
                          <Button
                            variant="bare"
                            size="content"
                            className="workspace-sidebar-toggle grid w-[22px] h-9 flex-[0_0_22px] place-items-center text-muted-foreground rounded-[6px] [&_svg]:transition-transform [&_svg]:duration-160 [&_svg]:ease-[ease] motion-reduce:[&_svg]:transition-none"
                            aria-label={tr(
                              expanded ? "sidebar.collapseWorkspace" : "sidebar.expandWorkspace",
                              { name: workspace.name },
                            )}
                            aria-expanded={expanded}
                            onClick={() => setWorkspaceExpanded(workspace.id, !expanded)}
                          >
                            <ChevronRight size={14} className={cn(expanded && "rotate-90")} />
                          </Button>
                          <Button
                            variant="bare"
                            size="content"
                            className={cn(
                              navigationStyles.appSidebarItem,
                              "workspace-sidebar-name min-w-0 gap-[7px] pl-0.5 pr-1.5",
                            )}
                            data-sidebar-navigate
                            title={
                              worktreeText ? `${workspace.name}\n${worktreeText}` : workspace.name
                            }
                            aria-description={worktreeText ?? undefined}
                            onClick={() => {
                              setWorkspaceExpanded(workspace.id, selected ? !expanded : true);
                              if (!selected) props.onOpenWorkspace?.(workspace);
                            }}
                          >
                            {worktreeText ? (
                              <Split
                                size={16}
                                aria-hidden="true"
                                className={cn(
                                  workspace.checkout?.status === "deleted" && "opacity-45",
                                )}
                              />
                            ) : (
                              <FolderGit2 size={16} />
                            )}
                            <span className="min-w-0 flex-1 truncate text-left">
                              {workspace.name}
                            </span>
                            {workspace.status === "attention" && (
                              <span
                                className="app-sidebar-status-dot size-[0.4375rem] shrink-0 rounded-full bg-[var(--amber)]"
                                aria-label={tr("status.workspace.attention")}
                              />
                            )}
                            {props.favoriteWorkspaceIds?.includes(workspace.id) && (
                              <Star size={12} className="fill-current opacity-60" />
                            )}
                          </Button>
                        </div>
                        {expanded && (
                          <div className="workspace-sidebar-children grid gap-0.5 mt-1 mb-2 ml-2.5 pl-2.5 border-l border-sidebar-border">
                            {selected ? (
                              <>
                                {workspaceTaskEntries.map(renderWorkspaceEntry)}
                                <div className="workspace-sidebar-divider mx-2 my-1 border-t border-sidebar-border" />
                                {workspaceDevelopmentEntries.map(renderWorkspaceEntry)}
                                {(!!props.changeCount || props.workspacePage === "changes") && (
                                  <Button
                                    variant="bare"
                                    size="content"
                                    data-sidebar-navigate
                                    className={cn(
                                      navigationStyles.appSidebarItem,
                                      "workspace-sidebar-child min-h-[34px] gap-2 py-[7px] px-2 text-xs!",
                                      props.workspacePage === "changes" &&
                                        navigationStyles.appSidebarItemActive,
                                    )}
                                    aria-current={
                                      props.workspacePage === "changes" ? "page" : undefined
                                    }
                                    onClick={() => props.onWorkspaceNavigate?.("changes")}
                                  >
                                    <GitCompareArrows size={15} />
                                    <span>{tr("nav.changes")}</span>
                                    {!!props.changeCount && (
                                      <em className="app-sidebar-item-badge grid min-w-5 h-5 place-items-center rounded-[0.4375rem] bg-sidebar-primary px-[0.3rem] text-sidebar-primary-foreground text-[0.6875rem] tabular-nums font-[650] leading-none">
                                        {props.changeCount}
                                      </em>
                                    )}
                                  </Button>
                                )}
                              </>
                            ) : (
                              [...workspaceTaskEntries, ...workspaceDevelopmentEntries].map(
                                ({ page, label, icon: Icon }) => (
                                  <Button
                                    key={page}
                                    variant="bare"
                                    size="content"
                                    data-sidebar-navigate
                                    className={cn(
                                      navigationStyles.appSidebarItem,
                                      "workspace-sidebar-child min-h-[34px] gap-2 py-[7px] px-2 text-xs!",
                                    )}
                                    onClick={() => props.onOpenWorkspace?.(workspace, page)}
                                  >
                                    <Icon size={15} />
                                    {tr(label)}
                                  </Button>
                                ),
                              )
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                  {!props.workspaces?.length && showWorkspaceLoading && (
                    <div role="status" aria-label={tr("common.loading")}>
                      <SkeletonListRows count={4} compact />
                    </div>
                  )}
                  {!props.workspaces?.length && props.workspacesError && (
                    <div className="grid justify-items-start gap-2 px-3 py-4">
                      <p role="alert" className="text-sm text-destructive-text">
                        {props.workspacesError}
                      </p>
                      <Button
                        variant="outline"
                        size="sm"
                        type="button"
                        onClick={props.onRetryWorkspaces}
                      >
                        {tr("errors.retryPage")}
                      </Button>
                    </div>
                  )}
                  {!props.workspaces?.length &&
                    !props.workspacesPending &&
                    !props.workspacesError && (
                      <p className="px-3 py-6 text-sm text-muted-foreground">
                        {tr("sidebar.noWorkspaces")}
                      </p>
                    )}
                </nav>
              )}
              {context?.kind === "agents" && (
                <div className="app-sidebar-group grid gap-0.5 agent-sidebar-filters mb-3">
                  {agentFilters.map(([id, label]) => (
                    <Button
                      key={id}
                      variant="bare"
                      size="content"
                      className={cn(
                        navigationStyles.appSidebarItem,
                        context.filter === id && navigationStyles.appSidebarItemActive,
                      )}
                      aria-pressed={context.filter === id}
                      onClick={() => context.onFilterChange(id)}
                    >
                      <span className={navigationStyles.appSidebarItemIcon}>
                        {id === "all" ? <Bot size={16} /> : <SlidersHorizontal size={16} />}
                      </span>
                      {tr(label)}
                    </Button>
                  ))}
                </div>
              )}
              {active === "sessions" && (
                <div className="app-sidebar-session-directory min-h-0 flex flex-1 flex-col mt-0 border-t-0">
                  <SessionDirectory />
                </div>
              )}
              {(active === "agents" || active === "catalog") && <SidebarPanelTarget />}
              {props.secondary}
            </div>
          </div>
        </div>
      </aside>
      {remoteOpen && (
        <RemoteConnectionPanel
          open={remoteOpen}
          onOpenChange={setRemoteOpen}
          onSettings={() => {
            setRemoteOpen(false);
            (props.onRemoteSettings ?? props.onSettings)();
          }}
        />
      )}
    </>
  );
}
