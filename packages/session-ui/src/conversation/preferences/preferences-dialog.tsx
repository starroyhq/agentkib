import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { Keyboard, Languages, MessagesSquare, Palette, Search, X } from "lucide-react";
import type { InteractionLocale } from "../../interaction-model";
import { useSessionPlatform } from "../../session-platform";
import {
  alternateFollowUpShortcut,
  setSendWhileRunning,
  useSendWhileRunning,
} from "./send-while-running";
import "./preferences-dialog.css";

type PreferenceLabel =
  | "close"
  | "preferences"
  | "language"
  | "theme"
  | "system"
  | "light"
  | "dark"
  | "accent"
  | "neutral"
  | "blue"
  | "terracotta"
  | "violet"
  | "teal"
  | "sakura"
  | "sendWhileRunning"
  | "sendWhileRunningQueue"
  | "sendWhileRunningSteer"
  | "sessionPreferences"
  | "keyboardShortcuts"
  | "alternateFollowUp";

type WebSettingsSectionId = "appearance" | "sessions" | "shortcuts";
type WebSettingsTargetId = "appearance-general" | "sessions-messaging" | "shortcuts-list";

const WEB_SETTINGS_PULSE_MS = 1200;

const webSettingsCopy: Record<
  InteractionLocale,
  {
    navLabel: string;
    searchPlaceholder: string;
    clearSearch: string;
    emptySearch: string;
    sections: Record<WebSettingsSectionId, string>;
  }
> = {
  "zh-CN": {
    navLabel: "设置导航",
    searchPlaceholder: "搜索设置…",
    clearSearch: "清除设置搜索",
    emptySearch: "没有匹配的设置",
    sections: {
      appearance: "通用与外观",
      sessions: "会话与编排",
      shortcuts: "快捷键",
    },
  },
  "zh-Hant": {
    navLabel: "設定導覽",
    searchPlaceholder: "搜尋設定…",
    clearSearch: "清除設定搜尋",
    emptySearch: "沒有符合的設定",
    sections: {
      appearance: "一般與外觀",
      sessions: "對話與編排",
      shortcuts: "快捷鍵",
    },
  },
  "ja-JP": {
    navLabel: "設定ナビゲーション",
    searchPlaceholder: "設定を検索…",
    clearSearch: "設定検索をクリア",
    emptySearch: "一致する設定はありません",
    sections: {
      appearance: "一般と外観",
      sessions: "会話とオーケストレーション",
      shortcuts: "ショートカット",
    },
  },
  "en-US": {
    navLabel: "Settings navigation",
    searchPlaceholder: "Search settings…",
    clearSearch: "Clear settings search",
    emptySearch: "No matching settings",
    sections: {
      appearance: "General & Appearance",
      sessions: "Sessions & Orchestration",
      shortcuts: "Shortcuts",
    },
  },
};

function webSettingsTargetDomId(target: WebSettingsTargetId): string {
  return `web-settings-target-${target}`;
}

function SessionMessagingPreferencesCard({
  labels: t,
}: {
  labels: Readonly<
    Pick<
      PreferenceLabelRecord,
      "sessionPreferences" | "sendWhileRunning" | "sendWhileRunningSteer" | "sendWhileRunningQueue"
    >
  >;
}) {
  const {
    components: { NativeSelect },
  } = useSessionPlatform();
  const sendWhileRunning = useSendWhileRunning();
  return (
    <fieldset
      id={webSettingsTargetDomId("sessions-messaging")}
      tabIndex={-1}
      className="web-settings-card"
    >
      <legend className="text-sm font-semibold">{t.sessionPreferences}</legend>
      <label className="flex items-center justify-between gap-3 text-sm">
        {t.sendWhileRunning}
        <NativeSelect
          value={sendWhileRunning}
          onChange={(event) => {
            const mode = event.target.value;
            if (mode === "queue" || mode === "steer") setSendWhileRunning(mode);
          }}
        >
          <option value="steer">{t.sendWhileRunningSteer}</option>
          <option value="queue">{t.sendWhileRunningQueue}</option>
        </NativeSelect>
      </label>
    </fieldset>
  );
}

type PreferenceLabelRecord = Record<PreferenceLabel, string>;

export function PreferencesDialog({
  labels: t,
  locale,
  theme,
  accent,
  accessMode = "full",
  onLocaleChange,
  onThemeChange,
  onAccentChange,
  onClose,
}: {
  labels: Readonly<PreferenceLabelRecord>;
  locale: InteractionLocale;
  theme: string;
  accent: string;
  accessMode?: "full" | "read" | "read-only";
  onLocaleChange: (locale: InteractionLocale) => void;
  onThemeChange: (theme: string) => void;
  onAccentChange: (accent: string) => void;
  onClose: () => void;
}) {
  const {
    components: { SessionDialog, NativeSelect },
    desktop,
  } = useSessionPlatform();
  const copy = webSettingsCopy[locale] ?? webSettingsCopy["en-US"];
  const showSessions = accessMode === "full";
  const visibleSections = useMemo<WebSettingsSectionId[]>(
    () => (showSessions ? ["appearance", "sessions", "shortcuts"] : ["appearance", "shortcuts"]),
    [showSessions],
  );
  const [activeSection, setActiveSection] = useState<WebSettingsSectionId>("appearance");
  const currentSection = visibleSections.includes(activeSection)
    ? activeSection
    : visibleSections[0]!;
  const [query, setQuery] = useState("");
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const [highlightScrollTick, setHighlightScrollTick] = useState(0);
  const searchListId = useId();
  const shellRef = useRef<HTMLDivElement>(null);
  const pulseRef = useRef<{ element: HTMLElement | null; timer?: ReturnType<typeof setTimeout> }>({
    element: null,
  });

  useEffect(() => {
    const active = pulseRef.current;
    return () => {
      if (active.timer !== undefined) clearTimeout(active.timer);
      active.element?.removeAttribute("data-settings-pulse");
      active.element?.removeAttribute("data-settings-pulse-reduced");
    };
  }, []);

  useEffect(() => {
    if (!query) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      const dialogRoot = shellRef.current?.closest('[role="dialog"]') ?? shellRef.current;
      const target = event.target;
      const inDialog =
        target === window ||
        target === document ||
        target === document.body ||
        target === document.documentElement ||
        (dialogRoot !== null && target instanceof Node && dialogRoot.contains(target));
      if (!inDialog) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      setQuery("");
      setHighlightedIndex(0);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [query]);

  const jumpToTarget = useCallback((section: WebSettingsSectionId, target: WebSettingsTargetId) => {
    setActiveSection(section);
    const element = document.getElementById(webSettingsTargetDomId(target));
    if (!element) return;
    const reduceMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    element.scrollIntoView?.({ behavior: reduceMotion ? "auto" : "smooth", block: "start" });
    element.focus?.({ preventScroll: true });

    const current = pulseRef.current;
    if (current.timer !== undefined) {
      clearTimeout(current.timer);
      current.timer = undefined;
    }
    if (current.element && current.element !== element) {
      current.element.removeAttribute("data-settings-pulse");
      current.element.removeAttribute("data-settings-pulse-reduced");
    }
    element.removeAttribute("data-settings-pulse");
    element.removeAttribute("data-settings-pulse-reduced");
    void element.offsetWidth;
    element.setAttribute("data-settings-pulse", "active");
    if (reduceMotion) {
      element.setAttribute("data-settings-pulse-reduced", "true");
    }
    current.element = element;
    current.timer = setTimeout(() => {
      if (current.element === element) {
        element.removeAttribute("data-settings-pulse");
        element.removeAttribute("data-settings-pulse-reduced");
        current.element = null;
        current.timer = undefined;
      }
    }, WEB_SETTINGS_PULSE_MS);
  }, []);

  const normalizedQuery = query.trim().toLocaleLowerCase();
  const searchResults = useMemo(() => {
    if (!normalizedQuery) return [];
    const entries: Array<{
      id: WebSettingsTargetId;
      section: WebSettingsSectionId;
      label: string;
      haystack: string;
    }> = [
      {
        id: "appearance-general",
        section: "appearance",
        label: copy.sections.appearance,
        haystack: [
          copy.sections.appearance,
          t.language,
          t.theme,
          t.accent,
          t.system,
          t.light,
          t.dark,
          t.neutral,
          t.blue,
          t.terracotta,
          t.violet,
          t.teal,
          t.sakura,
          "general",
          "appearance",
          "language",
          "theme",
          "accent",
          "常规",
          "外观",
          "主题",
          "语言",
          "靛紫",
        ]
          .join(" ")
          .toLocaleLowerCase(),
      },
      ...(showSessions
        ? [
            {
              id: "sessions-messaging" as const,
              section: "sessions" as const,
              label: t.sendWhileRunning,
              haystack: [
                copy.sections.sessions,
                t.sessionPreferences,
                t.sendWhileRunning,
                t.sendWhileRunningQueue,
                t.sendWhileRunningSteer,
                "sessions",
                "orchestration",
                "queue",
                "steer",
                "follow-up",
                "会话",
                "对话",
                "排队",
                "引导",
              ]
                .join(" ")
                .toLocaleLowerCase(),
            },
          ]
        : []),
      {
        id: "shortcuts-list",
        section: "shortcuts",
        label: copy.sections.shortcuts,
        haystack: [
          copy.sections.shortcuts,
          t.keyboardShortcuts,
          t.alternateFollowUp,
          "shortcuts",
          "keyboard",
          "快捷键",
          "快捷鍵",
          "ショートカット",
        ]
          .join(" ")
          .toLocaleLowerCase(),
      },
    ];
    return entries.filter((entry) => entry.haystack.includes(normalizedQuery));
  }, [copy.sections, normalizedQuery, showSessions, t]);

  const effectiveHighlight =
    searchResults.length > 0 ? Math.min(highlightedIndex, searchResults.length - 1) : -1;
  const activeOptionId =
    normalizedQuery && effectiveHighlight >= 0 && searchResults[effectiveHighlight]
      ? `${searchListId}-${searchResults[effectiveHighlight]!.id}`
      : undefined;

  useEffect(() => {
    if (!activeOptionId || highlightScrollTick === 0) return;
    document.getElementById(activeOptionId)?.scrollIntoView?.({ block: "nearest" });
  }, [activeOptionId, highlightScrollTick]);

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
    if (!searchResults.length) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setHighlightedIndex((current) => (current + 1) % searchResults.length);
      setHighlightScrollTick((tick) => tick + 1);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setHighlightedIndex((current) => (current - 1 + searchResults.length) % searchResults.length);
      setHighlightScrollTick((tick) => tick + 1);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const chosen = searchResults[effectiveHighlight >= 0 ? effectiveHighlight : 0];
      if (chosen) jumpToTarget(chosen.section, chosen.id);
    }
  };

  const sectionMeta: Record<
    WebSettingsSectionId,
    { target: WebSettingsTargetId; icon: typeof Palette }
  > = {
    appearance: { target: "appearance-general", icon: Palette },
    sessions: { target: "sessions-messaging", icon: MessagesSquare },
    shortcuts: { target: "shortcuts-list", icon: Keyboard },
  };

  return (
    <SessionDialog
      closeLabel={t.close}
      title={t.preferences}
      onClose={onClose}
      className="sm:max-w-[680px]"
    >
      <div ref={shellRef} className="web-settings-shell">
        <div className="web-settings-nav-pane">
          <div className="relative">
            <Search
              size={14}
              aria-hidden="true"
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
            />
            <input
              type="search"
              className="web-settings-search-input"
              value={query}
              placeholder={copy.searchPlaceholder}
              aria-label={copy.searchPlaceholder}
              aria-activedescendant={activeOptionId}
              onChange={(event) => {
                setQuery(event.target.value);
                setHighlightedIndex(0);
                setHighlightScrollTick((tick) => tick + 1);
              }}
              onKeyDown={handleSearchKeyDown}
            />
            {query && (
              <button
                type="button"
                className="absolute right-1.5 top-1/2 grid size-6 -translate-y-1/2 place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                aria-label={copy.clearSearch}
                onClick={() => {
                  setQuery("");
                  setHighlightedIndex(0);
                }}
              >
                <X size={13} aria-hidden="true" />
              </button>
            )}
          </div>

          <nav className="web-settings-nav-list" aria-label={copy.navLabel}>
            {!normalizedQuery &&
              visibleSections.map((sectionId) => {
                const { target, icon: Icon } = sectionMeta[sectionId];
                const isActive = currentSection === sectionId;
                return (
                  <button
                    key={sectionId}
                    type="button"
                    className="web-settings-nav-item"
                    data-active={isActive ? "true" : undefined}
                    aria-current={isActive ? "page" : undefined}
                    onClick={() => jumpToTarget(sectionId, target)}
                  >
                    <Icon size={15} aria-hidden="true" className="shrink-0" />
                    <span className="truncate">{copy.sections[sectionId]}</span>
                  </button>
                );
              })}

            {normalizedQuery && searchResults.length > 0 && (
              <div id={searchListId} className="grid w-full gap-1">
                {searchResults.map((item, index) => (
                  <button
                    key={item.id}
                    id={`${searchListId}-${item.id}`}
                    type="button"
                    className="web-settings-nav-item"
                    data-active={index === effectiveHighlight ? "true" : undefined}
                    onMouseEnter={() => setHighlightedIndex(index)}
                    onClick={() => jumpToTarget(item.section, item.id)}
                  >
                    <span className="truncate">{item.label}</span>
                  </button>
                ))}
              </div>
            )}

            {normalizedQuery && searchResults.length === 0 && (
              <p className="px-2 py-3 text-xs text-muted-foreground">{copy.emptySearch}</p>
            )}
          </nav>
        </div>

        <div className="web-settings-content">
          <section
            id={webSettingsTargetDomId("appearance-general")}
            tabIndex={-1}
            className="web-settings-card [&>label]:flex [&>label]:items-center [&>label]:justify-between [&>label]:gap-3 [&>label]:text-sm"
          >
            <h3 className="text-sm font-semibold">{copy.sections.appearance}</h3>
            <label>
              <span className="flex items-center gap-2">
                <Languages size={16} aria-hidden />
                {t.language}
              </span>
              <NativeSelect
                value={locale}
                onChange={(e) => onLocaleChange(e.target.value as InteractionLocale)}
              >
                <option value="zh-CN">简体中文</option>
                <option value="zh-Hant">繁體中文</option>
                <option value="en-US">English</option>
                <option value="ja-JP">日本語</option>
              </NativeSelect>
            </label>
            <label>
              {t.theme}
              <NativeSelect value={theme} onChange={(e) => onThemeChange(e.target.value)}>
                <option value="system">{t.system}</option>
                <option value="light">{t.light}</option>
                <option value="dark">{t.dark}</option>
              </NativeSelect>
            </label>
            <label>
              {t.accent}
              <NativeSelect value={accent} onChange={(e) => onAccentChange(e.target.value)}>
                <option value="neutral">{t.neutral}</option>
                <option value="blue">{t.blue}</option>
                <option value="terracotta">{t.terracotta}</option>
                <option value="violet">{t.violet}</option>
                <option value="teal">{t.teal}</option>
                <option value="sakura">{t.sakura}</option>
              </NativeSelect>
            </label>
          </section>

          {showSessions && <SessionMessagingPreferencesCard labels={t} />}

          <fieldset
            id={webSettingsTargetDomId("shortcuts-list")}
            tabIndex={-1}
            className="web-settings-card"
          >
            <legend className="text-sm font-semibold">{t.keyboardShortcuts}</legend>
            <div className="flex items-center justify-between gap-3 text-sm">
              <span>{t.alternateFollowUp}</span>
              <kbd className="shrink-0 rounded border bg-muted px-2 py-0.5 font-mono text-xs text-muted-foreground">
                {alternateFollowUpShortcut(desktop?.isMacOS)}
              </kbd>
            </div>
          </fieldset>
        </div>
      </div>
    </SessionDialog>
  );
}
