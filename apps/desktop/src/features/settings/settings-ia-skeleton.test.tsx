// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AppDialogProvider } from "@/components/AppDialogProvider";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AppSidebar } from "@/components/AppSidebar";
import { changeLocale, initializeI18n, tr } from "@/core/i18n";
import { createGlobalNavigation } from "@/features/app/global-navigation";
import { ShortcutHelpProvider } from "@/features/app/ShortcutHelpContext";
import { useSidebarViewStore } from "@/features/app/sidebar-view-store";
import {
  CANONICAL_SETTINGS_SECTIONS,
  resolveSettingsDestination,
  SETTINGS_SEARCH_ENTRIES,
  SETTINGS_SIDEBAR_GROUPS,
  type SettingsSection,
  type SettingsTarget,
} from "./settings-navigation";
import zhCNLocale from "@/locales/zh-CN.json";
import zhHantLocale from "@/locales/zh-Hant.json";
import jaJPLocale from "@/locales/ja-JP.json";
import enUSLocale from "@/locales/en-US.json";
import { SettingsSidebar } from "./SettingsSidebar";
import { GlobalSettings, type GlobalSettingsProps } from "./GlobalSettings";
import { focusSettingsTarget, settingsTargetId } from "./components/SettingsLayout";

const noop = async () => undefined;

const baseSettingsProps: GlobalSettingsProps = {
  section: "agents",
  workspaces: [],
  remoteGateways: [],
  scanRoots: [],
  excluded: [],
  activity: [],
  onAddRoot: noop,
  onRemoveRoot: noop,
  onRestore: noop,
  onCloseBehaviorChanged: noop,
  onLocaleChanged: () => undefined,
  onSessionIndexCleared: () => undefined,
  onOnboardingRestarted: noop,
  onRemoteGatewaysChanged: noop,
  onRefreshDiagnostics: noop,
};

function renderWithQuery(node: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <AppDialogProvider>{node}</AppDialogProvider>
    </QueryClientProvider>,
  );
}

describe("P38 Slice 1: 3-group 8-page settings IA skeleton & S-V4 legacy deep-link compatibility", () => {
  beforeAll(() => initializeI18n("zh-CN"));
  beforeEach(() => {
    useSidebarViewStore.setState({ settingsQuery: "" });
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("renders exact 3 groups and 8 canonical pages in four locales without trailing periods (U68)", async () => {
    expect(CANONICAL_SETTINGS_SECTIONS).toEqual([
      "agents",
      "sessions",
      "workspaces",
      "notifications",
      "remote",
      "appearance",
      "shortcuts",
      "diagnostics",
    ]);
    expect(SETTINGS_SIDEBAR_GROUPS.map((group) => group.sections)).toEqual([
      ["agents", "sessions", "workspaces"],
      ["notifications", "remote", "appearance", "shortcuts"],
      ["diagnostics"],
    ]);

    const expectedByLocale = {
      "zh-CN": {
        groups: ["核心对象", "连接与体验", "排障与版本"],
        pages: [
          "账户与 Agent",
          "会话与编排",
          "工作区与数据",
          "通知",
          "远程与设备",
          "通用与外观",
          "快捷键",
          "诊断与关于",
        ],
        exportLabel: "导出诊断",
      },
      "zh-Hant": {
        groups: ["核心對象", "連線與體驗", "排障與版本"],
        pages: [
          "帳號與 Agent",
          "對話與編排",
          "工作區與資料",
          "通知",
          "遠端與裝置",
          "一般與外觀",
          "快捷鍵",
          "診斷與關於",
        ],
        exportLabel: "匯出診斷",
      },
      "ja-JP": {
        groups: ["コア設定", "接続と操作", "診断と情報"],
        pages: [
          "アカウントと Agent",
          "会話とオーケストレーション",
          "ワークスペースとデータ",
          "通知",
          "リモートとデバイス",
          "一般と外観",
          "ショートカット",
          "診断と情報",
        ],
        exportLabel: "診断を書き出す",
      },
      "en-US": {
        groups: ["Core", "Connect & Feel", "Diagnostics"],
        pages: [
          "Accounts & Agents",
          "Sessions & Orchestration",
          "Workspaces & Data",
          "Notifications",
          "Remote & Devices",
          "General & Appearance",
          "Shortcuts",
          "Diagnostics & About",
        ],
        exportLabel: "Export diagnostics",
      },
    } as const;

    try {
      for (const locale of ["zh-CN", "zh-Hant", "ja-JP", "en-US"] as const) {
        await act(() => changeLocale(locale));
        const view = render(<SettingsSidebar active="agents" onSelect={() => undefined} />);
        const nav = screen.getByRole("navigation", { name: tr("settings.navigation") });

        for (const groupHeading of expectedByLocale[locale].groups) {
          expect(nav).toHaveTextContent(groupHeading);
          expect(groupHeading.endsWith("。")).toBe(false);
        }
        const navButtons = [...nav.querySelectorAll("button")].map((btn) =>
          btn.textContent?.trim(),
        );
        expect(navButtons).toEqual([...expectedByLocale[locale].pages]);
        expect(
          screen.getByRole("button", { name: expectedByLocale[locale].exportLabel }),
        ).toBeInTheDocument();
        view.unmount();
      }
    } finally {
      await act(() => changeLocale("zh-CN"));
    }
  });

  it.each<
    [
      SettingsSection | undefined,
      SettingsTarget | undefined,
      ReturnType<typeof resolveSettingsDestination>,
    ]
  >([
    [undefined, undefined, { kind: "settings", section: "agents", target: undefined }],
    [
      "general",
      undefined,
      { kind: "settings", section: "appearance", target: "appearance-general" },
    ],
    [
      "general",
      "general-interface",
      { kind: "settings", section: "appearance", target: "appearance-general" },
    ],
    [
      "general",
      "general-quota",
      { kind: "settings", section: "agents", target: "agents-quota-gateways" },
    ],
    ["tools", undefined, { kind: "settings", section: "agents", target: "agents-list" }],
    ["tools", "tools-environment", { kind: "settings", section: "agents", target: "agents-list" }],
    ["tools", "tools-actions", { kind: "settings", section: "agents", target: "agents-list" }],
    ["tools", "tools-accounts", { kind: "settings", section: "agents", target: "agents-list" }],
    [
      "tools",
      "tools-app",
      { kind: "settings", section: "diagnostics", target: "diagnostics-about" },
    ],
    ["integrations", undefined, { kind: "settings", section: "agents", target: "agents-list" }],
    [
      "integrations",
      "integrations-agents",
      { kind: "settings", section: "agents", target: "agents-list" },
    ],
    [
      "integrations",
      "integrations-gateways",
      { kind: "settings", section: "agents", target: "agents-quota-gateways" },
    ],
    [
      "integrations",
      "integrations-obsidian",
      { kind: "settings", section: "workspaces", target: "workspaces-list" },
    ],
    [
      "integrations",
      "integrations-mcp",
      { kind: "catalog", assetSection: "mcp", catalogTarget: "mcp-network" },
    ],
    [
      "discovery",
      undefined,
      { kind: "settings", section: "diagnostics", target: "diagnostics-sources" },
    ],
    [
      "discovery",
      "discovery-status",
      { kind: "settings", section: "diagnostics", target: "diagnostics-sources" },
    ],
    [
      "discovery",
      "discovery-sources",
      { kind: "settings", section: "diagnostics", target: "diagnostics-sources" },
    ],
    [
      "discovery",
      "discovery-roots",
      { kind: "settings", section: "workspaces", target: "workspaces-list" },
    ],
    [
      "discovery",
      "discovery-excluded",
      { kind: "settings", section: "workspaces", target: "workspaces-list" },
    ],
    [
      "privacy",
      undefined,
      { kind: "settings", section: "workspaces", target: "workspaces-search-index" },
    ],
    [
      "privacy",
      "privacy-content-search",
      { kind: "settings", section: "workspaces", target: "workspaces-search-index" },
    ],
    [
      "privacy",
      "privacy-sessions",
      { kind: "settings", section: "workspaces", target: "workspaces-search-index" },
    ],
    [
      "privacy",
      "privacy-local",
      { kind: "settings", section: "workspaces", target: "workspaces-storage" },
    ],
    [
      "storage",
      undefined,
      { kind: "settings", section: "workspaces", target: "workspaces-storage" },
    ],
    [
      "storage",
      "storage-usage",
      { kind: "settings", section: "workspaces", target: "workspaces-storage" },
    ],
    [
      "sessions",
      "sessions-approvals",
      { kind: "settings", section: "sessions", target: "sessions-approvals" },
    ],
    [
      "sessions",
      "sessions-quit-resume",
      { kind: "settings", section: "sessions", target: "sessions-continuation" },
    ],
    ["remote", "remote-access", { kind: "settings", section: "remote", target: "remote-access" }],
    ["remote", "remote-devices", { kind: "settings", section: "remote", target: "remote-devices" }],
  ])(
    "S-V4: maps legacy deep-link (%s, %s) to canonical destination without dead links",
    (section, target, expected) => {
      expect(resolveSettingsDestination(section, target)).toEqual(expected);
    },
  );

  it("S-V4: renders live DOM anchor IDs for every canonical target across the 8 pages", () => {
    const anchorsBySection: Array<[SettingsSection, SettingsTarget[]]> = [
      ["agents", ["agents-list", "agents-quota-gateways"]],
      ["sessions", ["sessions-messaging", "sessions-continuation"]],
      ["workspaces", ["workspaces-list", "workspaces-search-index", "workspaces-storage"]],
      ["appearance", ["appearance-general", "appearance-mode", "appearance-theme"]],
      ["shortcuts", ["shortcuts-list", "shortcuts-actions"]],
      [
        "diagnostics",
        [
          "diagnostics-about",
          "diagnostics-overview",
          "diagnostics-quota",
          "diagnostics-providers",
          "diagnostics-sources",
          "diagnostics-activity",
        ],
      ],
    ];

    for (const [section, expectedTargets] of anchorsBySection) {
      const view = renderWithQuery(
        <GlobalSettings
          {...baseSettingsProps}
          section={section}
          agentsContent={<div>Agents</div>}
        />,
      );
      for (const target of expectedTargets) {
        expect(
          view.container.querySelector(`#${settingsTargetId(target)}`),
          `missing anchor ${target} on section ${section}`,
        ).not.toBeNull();
      }
      view.unmount();
    }
  });

  it("supports Chinese/English & legacy page alias search, keyboard ↑/↓/Enter/Esc, MCP redirect, and export action", async () => {
    const onSelect = vi.fn();
    const onOpenMcp = vi.fn();
    const exportReport = vi.fn(async () => undefined);
    vi.stubGlobal("agentkibDesktop", {
      ...window.agentkibDesktop,
      diagnostics: { exportReport },
    });

    render(<SettingsSidebar active="agents" onSelect={onSelect} onOpenMcpCatalog={onOpenMcp} />);
    const search = screen.getByRole("searchbox", { name: tr("settings.search.placeholder") });

    // Alias: 磁盘 -> Workspaces & Data (workspaces-storage)
    fireEvent.change(search, { target: { value: "磁盘" } });
    fireEvent.keyDown(search, { key: "ArrowDown" });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onSelect).toHaveBeenLastCalledWith("workspaces", "workspaces-storage");

    // Alias: 正文搜索 -> Workspaces & Data (workspaces-search-index)
    fireEvent.change(search, { target: { value: "正文搜索" } });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onSelect).toHaveBeenLastCalledWith("workspaces", "workspaces-search-index");

    // Alias: 审批 / 自动允许 -> Sessions & Orchestration (sessions-approvals)
    fireEvent.change(search, { target: { value: "自动允许" } });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onSelect).toHaveBeenLastCalledWith("sessions", "sessions-approvals");

    // External shortcut: MCP -> Catalog › MCP ↗
    fireEvent.change(search, { target: { value: "MCP" } });
    fireEvent.click(screen.getByRole("button", { name: /MCP/i }));
    expect(onOpenMcp).toHaveBeenCalledOnce();

    // Quick action: 导出 -> immediate export diagnostics
    fireEvent.change(search, { target: { value: "导出" } });
    fireEvent.click(screen.getByRole("button", { name: tr("settings.search.exportNow") }));
    await waitFor(() => expect(exportReport).toHaveBeenCalledOnce());

    // Escape clears search back to 8-page nav
    fireEvent.keyDown(search, { key: "Escape" });
    expect(search).toHaveValue("");
    expect(screen.getByRole("button", { name: "账户与 Agent" })).toBeInTheDocument();
  });

  it("applies 1200ms highlight pulse on target focus and respects prefers-reduced-motion", () => {
    vi.useFakeTimers();
    const div = document.createElement("div");
    div.id = settingsTargetId("workspaces-search-index");
    div.tabIndex = -1;
    div.scrollIntoView = vi.fn();
    div.focus = vi.fn();
    document.body.appendChild(div);

    const originalMatchMedia = window.matchMedia;
    let reduced = false;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn(() => ({ matches: reduced })),
    });

    try {
      expect(focusSettingsTarget("workspaces-search-index")).toBe(true);
      expect(div.scrollIntoView).toHaveBeenLastCalledWith({
        behavior: "smooth",
        block: "start",
      });
      expect(div).toHaveAttribute("data-settings-pulse", "active");
      expect(div).not.toHaveAttribute("data-settings-pulse-reduced", "true");

      vi.advanceTimersByTime(1199);
      expect(div).toHaveAttribute("data-settings-pulse", "active");
      vi.advanceTimersByTime(2);
      expect(div).not.toHaveAttribute("data-settings-pulse");

      // Reduced motion: instant scroll + static highlight for 1200ms
      reduced = true;
      expect(focusSettingsTarget("workspaces-search-index")).toBe(true);
      expect(div.scrollIntoView).toHaveBeenLastCalledWith({
        behavior: "auto",
        block: "start",
      });
      expect(div).toHaveAttribute("data-settings-pulse", "active");
      expect(div).toHaveAttribute("data-settings-pulse-reduced", "true");
      vi.advanceTimersByTime(1201);
      expect(div).not.toHaveAttribute("data-settings-pulse");
    } finally {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        value: originalMatchMedia,
      });
      div.remove();
    }
  });

  it("shows persistent bottom-bar export diagnostics: silent on cancel/void, affirmative receipt on confirmed export, and in-place retry on failure (A2)", async () => {
    const exportReport = vi
      .fn<() => Promise<unknown>>()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ exported: false })
      .mockRejectedValueOnce(new Error("disk full"))
      .mockResolvedValueOnce({ exported: true });
    vi.stubGlobal("agentkibDesktop", {
      ...window.agentkibDesktop,
      diagnostics: { exportReport },
    });

    render(<SettingsSidebar active="appearance" onSelect={() => undefined} />);
    const exportBtn = screen.getByRole("button", { name: "导出诊断" });

    // Cancel / void return must NOT claim "已导出诊断包"
    fireEvent.click(exportBtn);
    await waitFor(() => expect(exportReport).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByText("已导出诊断包")).toBeNull();

    // Explicit non-export result must also stay silent
    fireEvent.click(exportBtn);
    await waitFor(() => expect(exportReport).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByText("已导出诊断包")).toBeNull();

    // Failure shows in-place alert with Retry; affirmative confirmation shows receipt
    fireEvent.click(exportBtn);
    const alert = await screen.findByRole("alert");
    expect(alert).toBeInTheDocument();
    const retryBtn = screen.getByRole("button", { name: tr("sessions.retry") });
    fireEvent.click(retryBtn);

    const receipt = await screen.findByRole("status");
    expect(receipt).toHaveTextContent("已导出诊断包");
    expect(exportReport).toHaveBeenCalledTimes(4);
  });

  it("A1: binds dark-mode and high-contrast tokens to desktop [data-theme='dark'] instead of orphaned .dark selectors", () => {
    const css = readFileSync(path.resolve(__dirname, "settings-redesign.css"), "utf8");
    expect(css).toContain('[data-theme="dark"]');
    expect(css).not.toMatch(/^\s*\.dark\s+/m);
  });

  it("A3: scrolls the keyboard-highlighted search item into view when ArrowUp/ArrowDown wraps across a long list", () => {
    const onSelect = vi.fn();
    render(<SettingsSidebar active="agents" onSelect={onSelect} />);
    const search = screen.getByRole("searchbox", { name: tr("settings.search.placeholder") });
    fireEvent.change(search, { target: { value: "e" } });

    const nav = screen.getByRole("navigation", { name: tr("settings.navigation") });
    const buttons = [...nav.querySelectorAll<HTMLButtonElement>("button")];
    expect(buttons.length).toBeGreaterThan(15);
    const spies = buttons.map((button) => {
      const spy = vi.fn();
      button.scrollIntoView = spy;
      return spy;
    });

    // ArrowUp wraps from first item to the last off-screen item ("立即导出诊断")
    fireEvent.keyDown(search, { key: "ArrowUp" });
    expect(buttons[buttons.length - 1]).toHaveAttribute("data-search-highlighted", "true");
    expect(spies[buttons.length - 1]).toHaveBeenCalledWith({ block: "nearest" });

    // ArrowDown wraps back to the first item
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(buttons[0]).toHaveAttribute("data-search-highlighted", "true");
    expect(spies[0]).toHaveBeenCalledWith({ block: "nearest" });
  });

  it("A4: resolves every settings search labelKey and keywordKey across all 4 locales without raw keys leaking into UI", async () => {
    const localeMaps = {
      "zh-CN": zhCNLocale as Record<string, string>,
      "zh-Hant": zhHantLocale as Record<string, string>,
      "ja-JP": jaJPLocale as Record<string, string>,
      "en-US": enUSLocale as Record<string, string>,
    } as const;

    for (const [localeName, dict] of Object.entries(localeMaps)) {
      for (const group of SETTINGS_SIDEBAR_GROUPS) {
        expect(dict[group.labelKey], `${localeName} missing ${group.labelKey}`).toBeTruthy();
        for (const section of group.sections) {
          const sectionKey = `settings.section.${section}`;
          expect(dict[sectionKey], `${localeName} missing ${sectionKey}`).toBeTruthy();
        }
      }
      for (const entry of SETTINGS_SEARCH_ENTRIES) {
        expect(dict[entry.labelKey], `${localeName} missing ${entry.labelKey}`).toBeTruthy();
        expect(dict[entry.labelKey]!.endsWith("。")).toBe(false);
        for (const key of entry.keywordKeys) {
          expect(dict[key], `${localeName} missing ${key}`).toBeTruthy();
        }
      }
    }

    try {
      for (const locale of ["zh-CN", "zh-Hant", "ja-JP", "en-US"] as const) {
        await act(() => changeLocale(locale));
        const view = render(<SettingsSidebar active="agents" onSelect={() => undefined} />);
        const search = screen.getByRole("searchbox", { name: tr("settings.search.placeholder") });
        for (const q of ["theme", "dark"]) {
          fireEvent.change(search, { target: { value: q } });
          const nav = screen.getByRole("navigation", { name: tr("settings.navigation") });
          const labels = [...nav.querySelectorAll("button")].map((btn) => btn.textContent?.trim());
          expect(labels.length).toBeGreaterThan(0);
          for (const label of labels) {
            expect(label).not.toMatch(/^settings\./);
            expect(label).not.toContain("settings.appearance.");
          }
        }
        view.unmount();
      }
    } finally {
      await act(() => changeLocale("zh-CN"));
    }
  });

  it("F4: matches all five full §1.2 search terms and all §1.2 alias examples to their canonical settings anchors", () => {
    const onSelect = vi.fn();
    const onOpenMcp = vi.fn();
    render(<SettingsSidebar active="agents" onSelect={onSelect} onOpenMcpCatalog={onOpenMcp} />);
    const search = screen.getByRole("searchbox", { name: tr("settings.search.placeholder") });

    const cases: Array<[string, SettingsSection, SettingsTarget]> = [
      ["会话正文搜索", "workspaces", "workspaces-search-index"],
      ["自动允许规则", "sessions", "sessions-approvals"],
      ["审批记录", "sessions", "sessions-approvals"],
      ["AGY 共享连接槽", "agents", "agents-list"],
      ["新建默认模型", "agents", "agents-list"],
      ["默认模型", "agents", "agents-list"],
      ["工具", "agents", "agents-list"],
      ["更新", "agents", "agents-list"],
      ["CLI", "agents", "agents-list"],
      ["升级", "agents", "agents-list"],
      ["账号", "agents", "agents-list"],
      ["登录", "agents", "agents-list"],
      ["额度", "agents", "agents-quota-gateways"],
      ["AGY", "agents", "agents-list"],
      ["Claude", "agents", "agents-list"],
      ["Codex", "agents", "agents-list"],
      ["Devin", "agents", "agents-list"],
      ["DSH", "agents", "agents-list"],
      ["网关", "agents", "agents-quota-gateways"],
      ["排队", "sessions", "sessions-messaging"],
      ["审批", "sessions", "sessions-approvals"],
      ["自动允许", "sessions", "sessions-approvals"],
      ["编排", "sessions", "sessions-messaging"],
      ["退出恢复", "sessions", "sessions-continuation"],
      ["网页链接", "sessions", "sessions-messaging"],
      ["磁盘", "workspaces", "workspaces-storage"],
      ["树图", "workspaces", "workspaces-storage"],
      ["空间", "workspaces", "workspaces-storage"],
      ["扫描", "workspaces", "workspaces-list"],
      ["Obsidian", "workspaces", "workspaces-list"],
      ["隐私", "workspaces", "workspaces-search-index"],
      ["索引", "workspaces", "workspaces-search-index"],
      ["正文搜索", "workspaces", "workspaces-search-index"],
      ["健康", "diagnostics", "diagnostics-overview"],
    ];

    for (const [term, expectedSection, expectedTarget] of cases) {
      onSelect.mockClear();
      fireEvent.change(search, { target: { value: term } });
      fireEvent.keyDown(search, { key: "Enter" });
      expect(onSelect, `term "${term}" failed to hit`).toHaveBeenCalledWith(
        expectedSection,
        expectedTarget,
      );
    }

    // "发现" matches both local auto-refresh and workspace discovery roots
    onSelect.mockClear();
    fireEvent.change(search, { target: { value: "发现" } });
    fireEvent.click(screen.getByRole("button", { name: tr("settings.scanRoots") }));
    expect(onSelect).toHaveBeenCalledWith("workspaces", "workspaces-list");

    for (const mcpTerm of ["MCP", "端口", "本机服务"]) {
      fireEvent.change(search, { target: { value: mcpTerm } });
      expect(
        screen.getByRole("button", { name: tr("settings.search.mcpCatalog") }),
        `MCP term "${mcpTerm}" missing quick action`,
      ).toBeInTheDocument();
    }

    for (const exportTerm of ["导出", "日志", "诊断"]) {
      fireEvent.change(search, { target: { value: exportTerm } });
      expect(
        screen.getByRole("button", { name: tr("settings.search.exportNow") }),
        `Export term "${exportTerm}" missing quick action`,
      ).toBeInTheDocument();
    }
  });

  it("exposes a visible Keyboard Shortcuts button in the 52px Activity Bar above Settings", () => {
    const openShortcutHelp = vi.fn();
    render(
      <TooltipProvider>
        <ShortcutHelpProvider openShortcutHelp={openShortcutHelp}>
          <AppSidebar
            active="settings"
            collapsed={false}
            entries={createGlobalNavigation(0)}
            context={{ kind: "global" }}
            onNavigate={() => undefined}
            onSettings={() => undefined}
          />
        </ShortcutHelpProvider>
      </TooltipProvider>,
    );

    const shortcutsBtn = screen.getByRole("button", { name: tr("settings.section.shortcuts") });
    const settingsBtn = screen.getByRole("button", { name: tr("nav.settings") });
    expect(
      shortcutsBtn.compareDocumentPosition(settingsBtn) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    fireEvent.click(shortcutsBtn);
    expect(openShortcutHelp).toHaveBeenCalledOnce();
  });
});
