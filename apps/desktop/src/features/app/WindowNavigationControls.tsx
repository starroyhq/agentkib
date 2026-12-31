import { useI18n } from "@/core/useI18n";
import { Button } from "@agentkib/ui/button";
import {
  ariaShortcut,
  currentAppPlatform,
  formatShortcut,
  getShortcutDefinition,
} from "@/core/keyboard-shortcuts";
import { cn } from "cn";
import { useAppStore } from "@/stores/app-store";
import { ArrowLeft, ArrowRight, PanelLeftClose, PanelLeftOpen, Search } from "lucide-react";

const historyButtonClassName =
  "focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-ring focus-visible:-outline-offset-2 motion-reduce:transition-none";

export function WindowNavigationControls({
  canGoBack = false,
  canGoForward = false,
  onBack,
  onForward,
  onOpenSearch,
  hasSidebarPanel = true,
  sidebarFixed = false,
}: {
  hasSidebarPanel?: boolean;
  sidebarFixed?: boolean;
  canGoBack?: boolean;
  canGoForward?: boolean;
  onBack?: void | (() => void);
  onForward?: void | (() => void);
  onOpenSearch?: void | (() => void);
}) {
  const { tr } = useI18n();
  const storedSidebarCollapsed = useAppStore((state) => state.sidebarCollapsed);
  const sidebarCollapsed = !sidebarFixed && storedSidebarCollapsed;
  const setSidebarCollapsed = useAppStore((state) => state.setSidebarCollapsed);
  const platform = currentAppPlatform();
  const backShortcut = getShortcutDefinition("history-back");
  const forwardShortcut = getShortcutDefinition("history-forward");
  const searchShortcut = getShortcutDefinition("open-search");

  return (
    <div className="app-window-navigation-controls">
      <Button
        variant="bare"
        size="content"
        className="app-sidebar-collapse-button app-nav-circle max-lg:hidden pointer-events-auto [-webkit-app-region:no-drag] focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2 motion-reduce:transition-none"
        type="button"
        aria-label={tr(sidebarCollapsed ? "common.expandSidebar" : "common.collapseSidebar")}
        aria-keyshortcuts={ariaShortcut(getShortcutDefinition("toggle-sidebar"), platform)}
        aria-expanded={!sidebarCollapsed}
        data-collapsed={sidebarCollapsed}
        disabled={!hasSidebarPanel || sidebarFixed}
        title={tr(sidebarCollapsed ? "common.expandSidebar" : "common.collapseSidebar")}
        onClick={() => setSidebarCollapsed(!sidebarCollapsed)}
      >
        <span className="app-sidebar-collapse-icon" aria-hidden="true">
          <PanelLeftClose
            className={cn("app-sidebar-collapse-icon-close", sidebarCollapsed && "is-hidden")}
            size={16}
          />
          <PanelLeftOpen
            className={cn("app-sidebar-collapse-icon-open", !sidebarCollapsed && "is-hidden")}
            size={16}
          />
        </span>
      </Button>
      <div className="app-history-capsule" data-toolbar-capsule="history">
        <Button
          variant="bare"
          size="content"
          className={cn("app-history-button", historyButtonClassName)}
          type="button"
          disabled={!canGoBack}
          aria-label={tr("shortcuts.back")}
          aria-keyshortcuts={ariaShortcut(backShortcut, platform)}
          title={tr("shortcuts.back")}
          onClick={onBack || undefined}
        >
          <ArrowLeft size={16} aria-hidden="true" />
        </Button>
        <Button
          variant="bare"
          size="content"
          className={cn("app-history-button", historyButtonClassName)}
          type="button"
          disabled={!canGoForward}
          aria-label={tr("shortcuts.forward")}
          aria-keyshortcuts={ariaShortcut(forwardShortcut, platform)}
          title={tr("shortcuts.forward")}
          onClick={onForward || undefined}
        >
          <ArrowRight size={16} aria-hidden="true" />
        </Button>
      </div>
      {onOpenSearch ? (
        <Button
          variant="bare"
          size="content"
          className="app-global-search-button app-nav-circle focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2 motion-reduce:transition-none"
          type="button"
          data-global-search-trigger
          aria-label={tr("search.open")}
          aria-keyshortcuts={ariaShortcut(searchShortcut, platform)}
          title={`${tr("search.open")} (${formatShortcut(searchShortcut)})`}
          onClick={onOpenSearch}
        >
          <Search size={16} aria-hidden="true" />
        </Button>
      ) : null}
    </div>
  );
}
