import { useEffect, type CSSProperties } from "react";
import {
  createFileRoute,
  Outlet,
  useLocation,
  useNavigate,
  useSearch,
} from "@tanstack/react-router";
import { CircleAlert } from "lucide-react";
import { useI18n } from "@/core/useI18n";
import { AppSidebar } from "@/components/AppSidebar";
import { Button } from "@agentkib/ui/button";
import {
  DEFAULT_SETTINGS_SECTION,
  resolveSettingsDestination,
  SETTINGS_SIDEBAR_DEFAULT_WIDTH,
  SettingsSidebar,
  type CanonicalSettingsSection,
  type CanonicalSettingsTarget,
  type SettingsSection,
  type SettingsTarget,
} from "@/features/settings/SettingsSidebar";
import { useAppNavigationContext } from "@/features/app/AppNavigationContext";
import { SidebarResizeHandle } from "@/features/app/SidebarResizeHandle";
import { useRetainedScroll } from "@/features/app/useRetainedScroll";
import { useSidebarLayout } from "@/features/app/useSidebarLayout";
import { retainedScrollOffsets } from "@/features/app/retained-scroll-offsets";
import { WindowNavigationControls } from "@/features/app/WindowNavigationControls";
import {
  resolveSettingsSidebarWidth,
  useSidebarWidthStore,
} from "@/features/app/sidebar-width-store";
import { WindowToolbar } from "@/components/WindowToolbar";
import { cn } from "cn";
import { useQuotaSnapshot } from "@/features/quota/quota-query";

function SettingsLayout() {
  const { app, history, searchOpen, onOpenSearch } = useAppNavigationContext();
  const { tr } = useI18n();
  const quota = useQuotaSnapshot();
  const navigate = useNavigate();
  const locationKey = useLocation({ select: (location) => location.href });
  const search = useSearch({ strict: false }) as {
    settingsSection?: SettingsSection;
    settingsTarget?: SettingsTarget;
  };
  const sidebarWidth = useSidebarWidthStore();
  const { maxWidth, visibleWidth, canResize } = useSidebarLayout();
  const scrollRef = useRetainedScroll(locationKey, retainedScrollOffsets);
  const resolved = resolveSettingsDestination(search.settingsSection, search.settingsTarget);
  const section: CanonicalSettingsSection =
    resolved.kind === "settings" ? resolved.section : DEFAULT_SETTINGS_SECTION;
  const activeTarget = resolved.kind === "settings" ? resolved.target : undefined;

  useEffect(() => {
    if (resolved.kind === "catalog") {
      void navigate({
        to: "/catalog",
        replace: true,
        search: (current) =>
          ({
            ...current,
            assetSection: resolved.assetSection,
            catalogTarget: resolved.catalogTarget,
          }) as never,
      });
      return;
    }
    if (
      (search.settingsSection && search.settingsSection !== resolved.section) ||
      (search.settingsTarget && search.settingsTarget !== resolved.target)
    ) {
      void navigate({
        to: "/settings",
        replace: true,
        search: (current) =>
          ({
            ...current,
            settingsSection: resolved.section,
            settingsTarget: resolved.target,
          }) as never,
      });
    }
  }, [navigate, resolved, search.settingsSection, search.settingsTarget]);

  const setSettingsSection = (
    nextSection: CanonicalSettingsSection,
    target?: CanonicalSettingsTarget,
  ) => {
    void navigate({
      to: "/settings",
      search: (current) =>
        ({ ...current, settingsSection: nextSection, settingsTarget: target }) as never,
    });
  };
  const openMcpCatalog = () => {
    app.navigateGlobal("catalog", false, {
      assetSection: "mcp",
      catalogTarget: "mcp-network",
    });
  };
  const settingsSidebarWidth = resolveSettingsSidebarWidth(
    sidebarWidth,
    visibleWidth,
    maxWidth,
    SETTINGS_SIDEBAR_DEFAULT_WIDTH,
  );
  const sidebar = (
    <AppSidebar
      searchOpen={searchOpen}
      active="settings"
      collapsed={false}
      entries={app.navigation}
      quotaSnapshot={quota.data}
      onNavigate={app.navigateGlobal}
      onSettings={app.openSettings}
      onRemoteSettings={() => void app.openSettings("remote")}
      context={{ kind: "global" }}
      secondary={
        <SettingsSidebar
          active={section}
          activeTarget={activeTarget}
          onSelect={setSettingsSection}
          onOpenMcpCatalog={openMcpCatalog}
        />
      }
    />
  );

  return (
    <div
      style={{ "--sidebar-expanded-width": `${settingsSidebarWidth}px` } as CSSProperties}
      className={cn(
        "group app-shell app-shell-settings app-shell-headerless !grid !h-full !w-full !min-h-0 !overflow-hidden",
        // Below 1024px the docked settings sidebar keeps its icon bar on one row instead of
        // wrapping it into scattered icons, and its list scrolls so the current section stays
        // reachable. Kept here because styles.css is at its line budget.
        "max-[1023px]:[&_.app-sidebar-dual_.app-activity-bar]:!flex-nowrap max-[1023px]:[&_.app-sidebar-dual_.app-activity-bar]:!overflow-x-auto",
        "max-[1023px]:[&_.app-sidebar-dual_.activity-bar-navigation]:!flex-initial max-[1023px]:[&_.app-sidebar-dual_.activity-bar-navigation]:!flex-nowrap max-[1023px]:[&_.app-sidebar-dual_.activity-bar-navigation]:!order-none",
        "max-[1023px]:[&_.settings-sidebar-content]:!min-h-0 max-[1023px]:[&_.settings-sidebar-content]:!overflow-y-auto",
        sidebarWidth.dragging && "app-shell-sidebar-resizing",
      )}
    >
      <WindowToolbar />
      <WindowNavigationControls
        hasSidebarPanel
        sidebarFixed
        canGoBack={history.canGoBack}
        canGoForward={history.canGoForward}
        onBack={history.goBack}
        onForward={history.goForward}
        onOpenSearch={onOpenSearch}
      />
      {sidebar}
      {canResize && (
        <SidebarResizeHandle
          width={settingsSidebarWidth}
          maxWidth={maxWidth}
          defaultWidth={SETTINGS_SIDEBAR_DEFAULT_WIDTH}
        />
      )}
      {sidebarWidth.error && (
        <div className="sidebar-resize-error" role="alert">
          <span>{tr("sidebar.resizeSaveFailed")}</span>
          <Button variant="ghost" size="sm" onClick={sidebarWidth.clearError}>
            {tr("common.close")}
          </Button>
        </div>
      )}
      <main
        className={cn(
          "app-shell-main !flex !min-h-0 !min-w-0 !h-full !flex-col !overflow-hidden !text-sm",
          `settings-section-${section}`,
        )}
      >
        <div ref={scrollRef} className="page-scroll-container min-h-0 flex-1">
          {app.message && (
            <div className="mx-7 mt-10 flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive-text">
              <CircleAlert size={17} />
              {app.message}
            </div>
          )}
          <section className="settings-content mx-auto grid w-full gap-5 px-6 pb-10 pt-10 max-[640px]:px-4">
            <Outlet />
          </section>
        </div>
      </main>
    </div>
  );
}

export const Route = createFileRoute("/(settings)")({
  staticData: { appRoute: { kind: "settings" } },
  component: SettingsLayout,
});
