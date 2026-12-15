import { useTranslation } from "react-i18next";
import { Button } from "@agentkib/ui/button";
import { Input } from "@agentkib/ui/input";
import { useDelayedBusy } from "@agentkib/session-ui";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type KeyboardEvent,
} from "react";
import {
  ArrowUpRight,
  Bell,
  Bot,
  Check,
  CircleAlert,
  Download,
  FolderKanban,
  Keyboard,
  LoaderCircle,
  MessagesSquare,
  MonitorSmartphone,
  Palette,
  Search,
  Stethoscope,
  X,
} from "lucide-react";
import { api } from "@/core/api";
import { tr } from "@/core/i18n";
import { cn } from "cn";
import { useOptionalAppNavigationContext } from "@/features/app/AppNavigationContext";
import { useSidebarViewStore } from "@/features/app/sidebar-view-store";
import { focusSettingsTarget } from "./components/SettingsLayout";
import {
  ALL_SETTINGS_SECTIONS,
  CANONICAL_SETTINGS_SECTIONS,
  DEFAULT_SETTINGS_SECTION,
  resolveSettingsDestination,
  SETTINGS_EXPORT_SEARCH_ALIASES,
  SETTINGS_MCP_SEARCH_ALIASES,
  SETTINGS_SEARCH_ENTRIES,
  SETTINGS_SIDEBAR_DEFAULT_WIDTH,
  SETTINGS_SIDEBAR_GROUPS,
  settingsTargets,
  type CanonicalSettingsSection,
  type CanonicalSettingsTarget,
  type SettingsDestination,
  type SettingsSection,
  type SettingsTarget,
} from "./settings-navigation";
import "./settings-redesign.css";

export {
  ALL_SETTINGS_SECTIONS,
  CANONICAL_SETTINGS_SECTIONS,
  DEFAULT_SETTINGS_SECTION,
  resolveSettingsDestination,
  SETTINGS_SIDEBAR_DEFAULT_WIDTH,
  SETTINGS_SIDEBAR_GROUPS,
  settingsTargets,
};
export type {
  CanonicalSettingsSection,
  CanonicalSettingsTarget,
  SettingsDestination,
  SettingsSection,
  SettingsTarget,
};

const SECTION_ICONS: Record<CanonicalSettingsSection, ComponentType<{ size?: number }>> = {
  agents: Bot,
  sessions: MessagesSquare,
  workspaces: FolderKanban,
  notifications: Bell,
  remote: MonitorSmartphone,
  appearance: Palette,
  shortcuts: Keyboard,
  diagnostics: Stethoscope,
};

const EXPORT_RECEIPT_MS = 2800;

function confirmedDiagnosticsExport(result: unknown): boolean {
  return (
    result === true ||
    (typeof result === "object" &&
      result !== null &&
      "exported" in result &&
      (result as { exported?: unknown }).exported === true)
  );
}

function matchesSearchQuery(haystack: string, normalizedQuery: string, tokens: string[]): boolean {
  if (haystack.includes(normalizedQuery)) return true;
  return tokens.length > 1 && tokens.every((token) => haystack.includes(token));
}

type FlatSearchAction =
  | {
      id: string;
      kind: "section-target";
      section: CanonicalSettingsSection;
      target: CanonicalSettingsTarget;
      label: string;
    }
  | {
      id: string;
      kind: "mcp-catalog";
      label: string;
    }
  | {
      id: string;
      kind: "export-diagnostics";
      label: string;
    };

export function SettingsSidebar(props: {
  active: SettingsSection;
  activeTarget?: SettingsTarget;
  onSelect: (section: CanonicalSettingsSection, target?: CanonicalSettingsTarget) => void;
  onOpenMcpCatalog?: () => void;
}) {
  const { t: tr } = useTranslation();
  const { onSelect, onOpenMcpCatalog } = props;
  const navigation = useOptionalAppNavigationContext();
  const resolvedActive = resolveSettingsDestination(props.active, props.activeTarget);
  const active: CanonicalSettingsSection =
    resolvedActive.kind === "settings" ? resolvedActive.section : DEFAULT_SETTINGS_SECTION;
  const activeTarget = resolvedActive.kind === "settings" ? resolvedActive.target : undefined;

  const query = useSidebarViewStore((state) => state.settingsQuery);
  const setQuery = useSidebarViewStore((state) => state.setSettingsQuery);
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const [highlightScrollTick, setHighlightScrollTick] = useState(0);
  const [exporting, setExporting] = useState(false);
  const [exportStatus, setExportStatus] = useState<"idle" | "exported" | "failed">("idle");
  const showExportSpinner = useDelayedBusy(exporting);
  const receiptTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const searchListId = useId();
  const contentRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    return () => {
      if (receiptTimerRef.current !== undefined) {
        clearTimeout(receiptTimerRef.current);
      }
    };
  }, []);

  const triggerExportDiagnostics = useCallback(async () => {
    if (exporting) return;
    if (receiptTimerRef.current !== undefined) {
      clearTimeout(receiptTimerRef.current);
      receiptTimerRef.current = undefined;
    }
    setExporting(true);
    setExportStatus("idle");
    try {
      const result: unknown = await api.exportDiagnostics();
      if (confirmedDiagnosticsExport(result)) {
        setExportStatus("exported");
        receiptTimerRef.current = setTimeout(() => {
          setExportStatus("idle");
          receiptTimerRef.current = undefined;
        }, EXPORT_RECEIPT_MS);
      }
    } catch {
      setExportStatus("failed");
    } finally {
      setExporting(false);
    }
  }, [exporting]);

  const select = useCallback(
    (section: CanonicalSettingsSection, target?: CanonicalSettingsTarget) => {
      if (section === active && target && target === activeTarget) {
        focusSettingsTarget(target);
        return;
      }
      onSelect(section, target);
    },
    [active, activeTarget, onSelect],
  );

  useEffect(() => {
    contentRef.current
      ?.querySelector<HTMLElement>('[aria-current="page"]')
      ?.scrollIntoView?.({ block: "nearest" });
  }, [active]);

  const normalizedQuery = query.trim().replace(/\s+/g, " ").toLocaleLowerCase();

  const { groupedResults, quickActions, flatResults } = useMemo(() => {
    if (!normalizedQuery) {
      return {
        groupedResults: [] as Array<{
          section: CanonicalSettingsSection;
          items: Array<Extract<FlatSearchAction, { kind: "section-target" }>>;
        }>,
        quickActions: [] as Array<
          Extract<FlatSearchAction, { kind: "mcp-catalog" | "export-diagnostics" }>
        >,
        flatResults: [] as FlatSearchAction[],
      };
    }

    const tokens = normalizedQuery.split(" ").filter(Boolean);
    const resolveKey = (key: string) => {
      const translated = tr(key);
      return translated === key ? "" : translated;
    };

    const matchedEntries: Array<Extract<FlatSearchAction, { kind: "section-target" }>> = [];
    for (const entry of SETTINGS_SEARCH_ENTRIES) {
      const resolvedLabel = resolveKey(entry.labelKey);
      const haystack = [
        resolveKey(`settings.section.${entry.section}`),
        resolvedLabel,
        ...entry.keywordKeys.map((key) => resolveKey(key)),
        ...entry.aliases,
      ]
        .filter(Boolean)
        .join(" ")
        .toLocaleLowerCase();
      if (matchesSearchQuery(haystack, normalizedQuery, tokens)) {
        matchedEntries.push({
          id: entry.id,
          kind: "section-target",
          section: entry.section,
          target: entry.target,
          label: resolvedLabel || resolveKey(`settings.section.${entry.section}`),
        });
      }
    }

    const groups: Array<{
      section: CanonicalSettingsSection;
      items: Array<Extract<FlatSearchAction, { kind: "section-target" }>>;
    }> = [];
    for (const sectionId of CANONICAL_SETTINGS_SECTIONS) {
      const items = matchedEntries.filter((item) => item.section === sectionId);
      if (items.length > 0) {
        groups.push({ section: sectionId, items });
      }
    }

    const actions: Array<
      Extract<FlatSearchAction, { kind: "mcp-catalog" | "export-diagnostics" }>
    > = [];
    const mcpHaystack = [
      resolveKey("settings.search.mcpCatalog"),
      resolveKey("settings.search.localService"),
      ...SETTINGS_MCP_SEARCH_ALIASES,
    ]
      .filter(Boolean)
      .join(" ")
      .toLocaleLowerCase();
    if (matchesSearchQuery(mcpHaystack, normalizedQuery, tokens)) {
      actions.push({
        id: "quick-mcp-catalog",
        kind: "mcp-catalog",
        label: tr("settings.search.mcpCatalog"),
      });
    }

    const exportHaystack = [
      resolveKey("settings.search.exportNow"),
      resolveKey("settings.diagnostics.export"),
      ...SETTINGS_EXPORT_SEARCH_ALIASES,
    ]
      .filter(Boolean)
      .join(" ")
      .toLocaleLowerCase();
    if (matchesSearchQuery(exportHaystack, normalizedQuery, tokens)) {
      actions.push({
        id: "quick-export-diagnostics",
        kind: "export-diagnostics",
        label: tr("settings.search.exportNow"),
      });
    }

    const flat: FlatSearchAction[] = [...groups.flatMap((group) => group.items), ...actions];
    return { groupedResults: groups, quickActions: actions, flatResults: flat };
  }, [normalizedQuery, tr]);

  const effectiveHighlight =
    flatResults.length > 0 ? Math.min(highlightedIndex, flatResults.length - 1) : -1;
  const activeOptionId =
    normalizedQuery && effectiveHighlight >= 0 && flatResults[effectiveHighlight]
      ? `${searchListId}-${flatResults[effectiveHighlight]!.id}`
      : undefined;

  useEffect(() => {
    if (!activeOptionId || highlightScrollTick === 0) return;
    const target =
      document.getElementById(activeOptionId) ??
      contentRef.current?.querySelector<HTMLElement>('[data-search-highlighted="true"]');
    target?.scrollIntoView?.({ block: "nearest" });
  }, [activeOptionId, highlightScrollTick]);

  const invokeSearchAction = useCallback(
    (action: FlatSearchAction) => {
      if (action.kind === "section-target") {
        select(action.section, action.target);
        return;
      }
      if (action.kind === "mcp-catalog") {
        if (onOpenMcpCatalog) {
          onOpenMcpCatalog();
        } else {
          navigation?.app.navigateGlobal("catalog", false, {
            assetSection: "mcp",
            catalogTarget: "mcp-network",
          });
        }
        return;
      }
      void triggerExportDiagnostics();
    },
    [navigation, onOpenMcpCatalog, select, triggerExportDiagnostics],
  );

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      if (query) {
        event.preventDefault();
        event.stopPropagation();
        setQuery("");
        setHighlightedIndex(0);
      }
      return;
    }
    if (!flatResults.length) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setHighlightedIndex((current) => (current + 1) % flatResults.length);
      setHighlightScrollTick((tick) => tick + 1);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setHighlightedIndex((current) => (current - 1 + flatResults.length) % flatResults.length);
      setHighlightScrollTick((tick) => tick + 1);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const chosen = flatResults[effectiveHighlight >= 0 ? effectiveHighlight : 0];
      if (chosen) invokeSearchAction(chosen);
    }
  };

  return (
    <div className="settings-sidebar-content settings-sidebar-shell" ref={contentRef}>
      <div className="settings-sidebar-search-wrap">
        <label className="relative block">
          <Search
            size={15}
            aria-hidden="true"
            className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            className="settings-sidebar-search-input pl-8 pr-8 text-[13px]"
            value={query}
            type="search"
            placeholder={tr("settings.search.placeholder")}
            aria-label={tr("settings.search.placeholder")}
            aria-activedescendant={activeOptionId}
            onChange={(event) => {
              setQuery(event.target.value);
              setHighlightedIndex(0);
              setHighlightScrollTick((tick) => tick + 1);
            }}
            onKeyDown={handleSearchKeyDown}
          />
          {query && (
            <Button
              variant="bare"
              size="content"
              className="absolute right-1.5 top-1/2 grid size-6 -translate-y-1/2 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
              type="button"
              aria-label={tr("settings.search.clear")}
              onClick={() => {
                setQuery("");
                setHighlightedIndex(0);
              }}
            >
              <X size={13} />
            </Button>
          )}
        </label>
      </div>

      <nav className="settings-sidebar-nav" aria-label={tr("settings.navigation")}>
        {!normalizedQuery &&
          SETTINGS_SIDEBAR_GROUPS.map((group) => (
            <section className="settings-sidebar-group" key={group.id}>
              <p className="settings-sidebar-group-title">{tr(group.labelKey)}</p>
              <div className="grid gap-0.5">
                {group.sections.map((sectionId) => {
                  const Icon = SECTION_ICONS[sectionId];
                  const label = tr(`settings.section.${sectionId}`);
                  return (
                    <Button
                      key={sectionId}
                      data-sidebar-navigate
                      variant="bare"
                      size="content"
                      className={cn(
                        "settings-sidebar-item",
                        active === sectionId && "settings-sidebar-item-active",
                      )}
                      aria-current={active === sectionId ? "page" : undefined}
                      title={label}
                      onClick={() => select(sectionId, undefined)}
                    >
                      <span className="grid size-4 shrink-0 place-items-center text-current">
                        <Icon size={16} />
                      </span>
                      <span className="min-w-0 flex-1 truncate text-left">{label}</span>
                    </Button>
                  );
                })}
              </div>
            </section>
          ))}

        {normalizedQuery && (
          <div id={searchListId} className="grid gap-1">
            {groupedResults.map((group) => (
              <section className="settings-sidebar-group" key={group.section}>
                <p className="settings-sidebar-group-title">
                  {tr(`settings.section.${group.section}`)}
                </p>
                <div className="grid gap-0.5">
                  {group.items.map((item) => {
                    const flatIndex = flatResults.findIndex(
                      (candidate) => candidate.id === item.id,
                    );
                    const highlighted = flatIndex === effectiveHighlight;
                    const current = active === item.section && activeTarget === item.target;
                    return (
                      <Button
                        key={item.id}
                        id={`${searchListId}-${item.id}`}
                        data-sidebar-navigate
                        data-search-highlighted={highlighted ? "true" : undefined}
                        variant="bare"
                        size="content"
                        className={cn(
                          "settings-sidebar-item pl-3",
                          (current || highlighted) && "settings-sidebar-item-active",
                        )}
                        aria-current={current ? "location" : undefined}
                        title={item.label}
                        onMouseEnter={() => setHighlightedIndex(flatIndex)}
                        onClick={() => invokeSearchAction(item)}
                      >
                        <span className="min-w-0 flex-1 truncate text-left">{item.label}</span>
                      </Button>
                    );
                  })}
                </div>
              </section>
            ))}

            {quickActions.length > 0 && (
              <section className="settings-sidebar-group">
                <p className="settings-sidebar-group-title">{tr("settings.search.quickActions")}</p>
                <div className="grid gap-0.5">
                  {quickActions.map((item) => {
                    const flatIndex = flatResults.findIndex(
                      (candidate) => candidate.id === item.id,
                    );
                    const highlighted = flatIndex === effectiveHighlight;
                    const Icon = item.kind === "mcp-catalog" ? ArrowUpRight : Download;
                    return (
                      <Button
                        key={item.id}
                        id={`${searchListId}-${item.id}`}
                        data-sidebar-navigate
                        data-search-highlighted={highlighted ? "true" : undefined}
                        variant="bare"
                        size="content"
                        className={cn(
                          "settings-sidebar-item pl-3",
                          highlighted && "settings-sidebar-item-active",
                        )}
                        title={item.label}
                        onMouseEnter={() => setHighlightedIndex(flatIndex)}
                        onClick={() => invokeSearchAction(item)}
                      >
                        <span className="min-w-0 flex-1 truncate text-left">{item.label}</span>
                        <Icon
                          size={14}
                          aria-hidden="true"
                          className="shrink-0 text-muted-foreground"
                        />
                      </Button>
                    );
                  })}
                </div>
              </section>
            )}

            {flatResults.length === 0 && (
              <p className="settings-sidebar-empty px-3 py-6 text-center text-xs leading-relaxed">
                {tr("settings.search.empty")}
              </p>
            )}
          </div>
        )}
      </nav>

      <div className="settings-sidebar-footer">
        {exportStatus === "exported" && (
          <div className="settings-sidebar-export-receipt" role="status">
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <Check size={14} aria-hidden="true" className="shrink-0 text-status-completed-text" />
              <span className="truncate">{tr("settings.diagnostics.exported")}</span>
            </span>
          </div>
        )}
        {exportStatus === "failed" && (
          <div className="settings-sidebar-export-receipt" data-tone="error" role="alert">
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <CircleAlert size={14} aria-hidden="true" className="shrink-0" />
              <span className="truncate">{tr("settings.diagnostics.exportFailed")}</span>
            </span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 shrink-0 px-2 text-xs text-current hover:bg-transparent hover:underline"
              onClick={() => void triggerExportDiagnostics()}
            >
              {tr("sessions.retry")}
            </Button>
          </div>
        )}
        <Button
          type="button"
          variant="outline"
          className="settings-sidebar-export-btn"
          disabled={exporting}
          onClick={() => void triggerExportDiagnostics()}
        >
          {showExportSpinner ? (
            <LoaderCircle
              size={15}
              className="animate-spin motion-reduce:animate-none"
              aria-hidden="true"
            />
          ) : (
            <Download size={15} aria-hidden="true" />
          )}
          <span>{tr("settings.diagnostics.export")}</span>
        </Button>
      </div>
    </div>
  );
}

export function settingsSectionLabel(section: SettingsSection) {
  const resolved = resolveSettingsDestination(section);
  const canonical = resolved.kind === "settings" ? resolved.section : DEFAULT_SETTINGS_SECTION;
  return tr(`settings.section.${canonical}`);
}
