// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { UserTodoProvider } from "@agentkib/session-ui";
import { WebClient } from "@agentkib/web-client";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { changeLocale, initializeI18n, tr } from "@/core/i18n";
import { AppSidebar } from "./AppSidebar";
import { ShortcutHelpProvider } from "@/features/app/ShortcutHelpContext";
import { createGlobalNavigation } from "@/features/app/global-navigation";
import { useAppStore } from "@/stores/app-store";
import { currentAppPlatform } from "@/core/keyboard-shortcuts";

const directoryMounts = vi.hoisted(() => ({ count: 0 }));
vi.mock("@/features/sessions/SessionDirectory", async () => {
  const { useEffect } = await import("react");
  return {
    SessionDirectory: () => {
      useEffect(() => {
        directoryMounts.count += 1;
      }, []);
      return <button data-session-entry>Example session</button>;
    },
  };
});

function mockDesktopLayout(desktop: boolean) {
  const original = window.matchMedia;
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (media: string) => ({
      media,
      matches: desktop,
      addEventListener() {},
      removeEventListener() {},
    }),
  });
  return () => Object.defineProperty(window, "matchMedia", { configurable: true, value: original });
}

describe("AppSidebar v8 navigation", () => {
  beforeAll(() => initializeI18n("en-US"));
  beforeEach(() => {
    directoryMounts.count = 0;
    useAppStore.getState().reset();
  });
  afterEach(cleanup);

  it.each([
    ["zh-CN", "设置", "远程连接"],
    ["zh-Hant", "設定", "遠端連線"],
    ["ja-JP", "設定", "リモート接続"],
    ["en-US", "Settings", "Remote connections"],
  ] as const)(
    "updates activity bar labels in %s without parent rerender",
    async (locale, settings, remote) => {
      render(
        <AppSidebar
          active="home"
          entries={createGlobalNavigation(0)}
          onNavigate={vi.fn()}
          onSettings={vi.fn()}
          collapsed={false}
        />,
      );
      const original = screen.getByRole("button", { name: "Settings" });
      try {
        await act(() => changeLocale(locale));
        expect(screen.getByRole("button", { name: settings })).toBe(original);
        expect(screen.getByRole("button", { name: remote })).toBeTruthy();
      } finally {
        await act(() => changeLocale("en-US"));
      }
    },
  );

  it("closes the navigation drawer when global search opens, including shortcut activation", () => {
    const onOpenSearch = vi.fn();
    const props = {
      active: "home" as const,
      entries: createGlobalNavigation(0),
      onNavigate: vi.fn(),
      onSettings: vi.fn(),
      onOpenSearch,
      collapsed: false,
    };
    const { container, rerender } = render(<AppSidebar {...props} searchOpen={false} />);
    fireEvent.click(screen.getByRole("button", { name: tr("common.primaryNavigation") }));
    expect(container.querySelector(".app-sidebar-open")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: tr("search.open") }));
    expect(onOpenSearch).toHaveBeenCalledOnce();
    rerender(<AppSidebar {...props} searchOpen />);
    expect(container.querySelector(".app-sidebar-open")).toBeNull();
    rerender(<AppSidebar {...props} searchOpen={false} />);
    fireEvent.click(screen.getByRole("button", { name: tr("common.primaryNavigation") }));
    expect(container.querySelector(".app-sidebar-open")).toBeTruthy();
    // A keyboard shortcut changes parent state without clicking the sidebar search button.
    rerender(<AppSidebar {...props} searchOpen />);
    expect(container.querySelector(".app-sidebar-open")).toBeNull();
    expect(onOpenSearch).toHaveBeenCalledOnce();
  });

  it("keeps the activity bar accessible while the context panel is collapsed", async () => {
    const restore = mockDesktopLayout(true);
    try {
      useAppStore.getState().setSidebarCollapsed(true);
      const onNavigate = vi.fn();
      const { container } = render(
        <AppSidebar
          active="sessions"
          entries={createGlobalNavigation(0)}
          onNavigate={onNavigate}
          onSettings={vi.fn()}
          collapsed
          context={{ kind: "sessions" }}
        />,
      );
      expect(container.querySelector(".app-context-sidebar")?.hasAttribute("inert")).toBe(true);
      await userEvent.setup().click(screen.getByRole("button", { name: tr("nav.catalog") }));
      expect(onNavigate).toHaveBeenCalledWith("catalog");
      expect(useAppStore.getState().sidebarCollapsed).toBe(false);
    } finally {
      restore();
    }
  });

  it("does not rewrite the desktop collapse preference from the narrow-window drawer", async () => {
    const restore = mockDesktopLayout(false);
    try {
      useAppStore.getState().setSidebarCollapsed(true);
      const onNavigate = vi.fn();
      render(
        <AppSidebar
          active="home"
          entries={createGlobalNavigation(0)}
          onNavigate={onNavigate}
          onSettings={vi.fn()}
          collapsed
        />,
      );
      const user = userEvent.setup();
      await user.click(screen.getByRole("button", { name: tr("common.primaryNavigation") }));
      await user.click(screen.getByRole("button", { name: tr("nav.catalog") }));
      expect(onNavigate).toHaveBeenCalledWith("catalog");
      // A primary destination with a context panel keeps the drawer available for its next selection.
      expect(screen.getByRole("dialog", { name: tr("common.primaryNavigation") })).toBeTruthy();
      expect(useAppStore.getState().sidebarCollapsed).toBe(true);
    } finally {
      restore();
    }
  });

  it("moves focus into the drawer, closes on Escape and returns focus to the trigger", async () => {
    render(
      <AppSidebar
        active="home"
        entries={createGlobalNavigation(0)}
        onNavigate={vi.fn()}
        onSettings={vi.fn()}
        collapsed={false}
      />,
    );
    // 焦点陷阱只考虑可见元素（getClientRects 非空）；jsdom 没有布局，这里模拟为可见。
    const rects = vi
      .spyOn(HTMLElement.prototype, "getClientRects")
      .mockReturnValue([{}] as unknown as DOMRectList);
    try {
      const user = userEvent.setup();
      const trigger = screen.getByRole("button", { name: tr("common.primaryNavigation") });
      await user.click(trigger);
      const drawer = screen.getByRole("dialog", { name: tr("common.primaryNavigation") });
      expect(drawer.contains(document.activeElement)).toBe(true);
      // 第一个可聚焦项带 tooltip：第一次 Escape 先关闭 tooltip，第二次才关闭抽屉。
      await user.keyboard("{Escape}");
      if (screen.queryByRole("dialog")) await user.keyboard("{Escape}");
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.activeElement).toBe(trigger);
    } finally {
      rects.mockRestore();
    }
  });

  it("merges Home, Sessions, and Workspaces into Workbench and keeps global search with separator", async () => {
    const onOpenSearch = vi.fn();
    const onNavigate = vi.fn();
    const { container } = render(
      <AppSidebar
        active="home"
        entries={createGlobalNavigation(0)}
        onNavigate={onNavigate}
        onSettings={() => undefined}
        onOpenSearch={onOpenSearch}
        collapsed={false}
      />,
    );
    const header = container.querySelector(".app-activity-bar")!;
    const search = within(header as HTMLElement).getByRole("button", { name: tr("search.open") });
    expect(search.getAttribute("aria-keyshortcuts")).toBe("Control+K");
    const workbench = within(header as HTMLElement).getByRole("button", {
      name: tr("nav.workbench"),
    });
    expect(header.querySelector(".activity-bar-brand")).toBe(workbench);
    expect(workbench.querySelector("img")).toBeTruthy();
    expect(workbench.getAttribute("aria-current")).toBe("page");
    expect(workbench.getAttribute("aria-keyshortcuts")).toBe("Control+1");
    expect(screen.getAllByRole("button", { name: tr("nav.workbench") })).toHaveLength(1);
    expect(header.querySelector(".activity-bar-separator")).toBeTruthy();
    await userEvent.setup().click(workbench);
    expect(onNavigate).toHaveBeenCalledWith("home");
    await userEvent.setup().click(search);
    expect(onOpenSearch).toHaveBeenCalledOnce();
  });

  it("badges Workbench in amber with to-dos and waiting sessions, capping display at 99+", async () => {
    const client = new WebClient(undefined, { type: "same-origin" });
    const empty = { count: 0, entries: [] };
    const asking = {
      sessionId: "lead",
      workspaceId: "w1",
      time: null,
      summary: "Question",
      agent: "codex",
    };
    const approvals = Array.from({ length: 99 }, (_, index) => ({
      sessionId: `approval-${index}`,
      workspaceId: "w1",
      time: null,
      summary: `Approval ${index}`,
      agent: "codex" as const,
    }));
    vi.spyOn(client, "taskSummary").mockResolvedValue({
      version: "1",
      groups: {
        pendingApproval: { count: approvals.length, entries: approvals },
        pendingAnswer: { count: 1, entries: [asking] },
        running: empty,
        needsReview: empty,
        failed: empty,
        completed: empty,
      },
      coverage: { complete: true, sources: [] },
      userTodos: {
        count: 1,
        entries: [
          {
            id: "todo",
            workspaceId: "w1",
            number: 1,
            revision: 1,
            kind: "action",
            title: "Confirm the test result",
            body: "Test body",
            urgency: "normal",
            source: { state: "active", sessionId: "lead" },
            state: "open",
            deferred: false,
            createdAt: "2026-12-05T12:00:00Z",
            updatedAt: "2026-12-05T12:01:00Z",
          },
        ],
      },
    });
    render(
      <UserTodoProvider
        client={client}
        access={{
          status: "approved",
          csrfToken: "csrf",
          bootId: "boot",
          experimentalEnabled: true,
          taskSummaryVersion: 1,
          device: { id: "owner", name: "Desktop", send: true, approve: true },
        }}
      >
        <AppSidebar
          active="home"
          entries={createGlobalNavigation(0)}
          onNavigate={vi.fn()}
          onSettings={vi.fn()}
          collapsed={false}
        />
      </UserTodoProvider>,
    );
    const workbench = screen.getByRole("button", { name: tr("nav.workbench") });
    await waitFor(() => expect(workbench.querySelector("em")?.textContent).toBe("99+"));
    expect(workbench.querySelector("em")?.classList.contains("workbench-pending-badge")).toBe(true);
    expect(workbench.getAttribute("aria-description")).toBe(tr("home.itemCount", { count: 101 }));
  });

  it("exposes settings and remote connection actions directly in the activity bar", async () => {
    const onSettings = vi.fn();
    render(
      <AppSidebar
        active="home"
        entries={createGlobalNavigation(0)}
        onNavigate={vi.fn()}
        onSettings={onSettings}
        collapsed={false}
      />,
    );
    expect(screen.queryByRole("button", { name: tr("sessions.more") })).toBeNull();
    const settings = screen.getByRole("button", { name: tr("nav.settings") });
    expect(settings.getAttribute("aria-keyshortcuts")).toBe("Control+,");
    expect(
      screen.getByRole("button", { name: tr("sessions.remote") }).hasAttribute("disabled"),
    ).toBe(false);
    useAppStore.getState().setSidebarCollapsed(true);
    await userEvent.setup().click(settings);
    expect(onSettings).toHaveBeenCalledOnce();
    expect(useAppStore.getState().sidebarCollapsed).toBe(true);
  });

  it("keeps the session directory mounted across workbench views and hides it on catalog", async () => {
    const user = userEvent.setup();
    const onNavigate = vi.fn();
    const { container, rerender } = render(
      <AppSidebar
        active="home"
        entries={createGlobalNavigation(0)}
        onNavigate={onNavigate}
        onSettings={() => undefined}
        collapsed={false}
        context={{ kind: "sessions" }}
      />,
    );
    const sidebar = container.querySelector(".app-sidebar")!;
    expect(sidebar.classList.contains("app-sidebar-sessions")).toBe(true);
    expect(directoryMounts.count).toBe(1);
    const primary = sidebar.querySelector(".activity-bar-navigation")!;
    const names = within(primary as HTMLElement)
      .getAllByRole("button")
      .map((button) => button.getAttribute("aria-label"));
    expect(names).toEqual([tr("nav.catalog"), tr("nav.insights")]);
    expect(
      within(primary as HTMLElement).queryByRole("button", { name: tr("sessions.nav") }),
    ).toBeNull();
    expect(
      within(primary as HTMLElement).queryByRole("button", { name: tr("nav.workspaces") }),
    ).toBeNull();
    const catalog = screen.getByRole("button", { name: tr("nav.catalog") });
    expect(catalog.getAttribute("aria-keyshortcuts")).toBe(
      currentAppPlatform() === "macos" ? "Meta+2" : "Control+2",
    );
    expect(within(sidebar as HTMLElement).getByText("Example session")).toBeTruthy();

    // Switching right-pane workbench subviews keeps the exact same SessionDirectory mount.
    rerender(
      <AppSidebar
        active="home"
        activeWorkspaceId="workspace-a"
        entries={createGlobalNavigation(0)}
        onNavigate={onNavigate}
        onSettings={() => undefined}
        collapsed={false}
        context={{ kind: "sessions" }}
      />,
    );
    expect(directoryMounts.count).toBe(1);

    const footer = sidebar.querySelector(".activity-bar-footer")!;
    const quota = within(footer as HTMLElement).getByRole("button", { name: tr("nav.quota") });
    expect(footer.querySelector("button")).toBe(quota);
    expect(screen.getAllByRole("button", { name: tr("nav.quota") })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: tr("menu.refreshCurrent") })).toBeNull();
    await user.click(quota);
    expect(onNavigate).toHaveBeenCalledWith("quota");
    expect(screen.getByRole("button", { name: tr("nav.insights") })).toBeTruthy();
    rerender(
      <AppSidebar
        active="catalog"
        entries={createGlobalNavigation(0)}
        onNavigate={onNavigate}
        onSettings={() => undefined}
        collapsed={false}
        context={{ kind: "global" }}
      />,
    );
    expect(container.querySelector(".app-sidebar-sessions")).toBeNull();
    expect(screen.queryByText("Example session")).toBeNull();
  });

  it("closes the narrow-window navigation drawer after selecting a session", async () => {
    const user = userEvent.setup();
    const { container } = render(
      <AppSidebar
        active="sessions"
        entries={createGlobalNavigation(0)}
        onNavigate={() => undefined}
        onSettings={() => undefined}
        collapsed={false}
        context={{ kind: "sessions" }}
      />,
    );
    const trigger = screen.getByRole("button", { name: tr("common.primaryNavigation") });
    await user.click(trigger);
    expect(container.querySelector(".app-sidebar-open")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Example session" }));
    expect(container.querySelector(".app-sidebar-open")).toBeNull();
  });

  it("keeps shortcut semantics without rendering inline shortcut hints", () => {
    const { container } = render(
      <ShortcutHelpProvider openShortcutHelp={() => undefined}>
        <AppSidebar
          active="home"
          entries={[
            { id: "home", label: "nav.workbench", icon: () => null, shortcut: "navigate-home" },
          ]}
          onNavigate={() => undefined}
          onSettings={() => undefined}
          collapsed={false}
          onCollapsedChange={() => undefined}
        />
      </ShortcutHelpProvider>,
    );

    expect(container.querySelectorAll("kbd")).toHaveLength(0);
    expect(
      screen.getByRole("button", { name: tr("nav.workbench") }).getAttribute("aria-keyshortcuts"),
    ).toBe("Control+1");
  });

  it("only exposes agent filters backed by installation metadata", () => {
    render(
      <ShortcutHelpProvider openShortcutHelp={() => undefined}>
        <AppSidebar
          active="agents"
          entries={[{ id: "agents", label: "nav.agents", icon: () => null }]}
          onNavigate={() => undefined}
          onSettings={() => undefined}
          collapsed={false}
          context={{ kind: "agents", filter: "all", onFilterChange: () => undefined }}
        />
      </ShortcutHelpProvider>,
    );

    expect(screen.getByRole("button", { name: "All" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Enabled" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Available" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Updates" })).toBeNull();
  });
});
