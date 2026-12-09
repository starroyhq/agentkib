// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState, useSyncExternalStore } from "react";
import { UserTodoProvider } from "@agentkib/session-ui";
import { WebClient } from "@agentkib/web-client";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { changeLocale, initializeI18n, tr } from "@/core/i18n";
import { AppSidebar } from "./AppSidebar";
import { ShortcutHelpProvider } from "@/features/app/ShortcutHelpContext";
import { createGlobalNavigation } from "@/features/app/global-navigation";
import { useAppStore } from "@/stores/app-store";
import type { WorkspaceSummary } from "@/core/types";
import { useSidebarViewStore } from "@/features/app/sidebar-view-store";
import { useSessionViewStore } from "@/features/sessions/session-view-store";
import { Dialog } from "@/features/sessions/conversation/components/dialog";
import { currentAppPlatform } from "@/core/keyboard-shortcuts";

let mockDrawerState: "enabled" | "disabled" | "hidden" = "enabled";
const mockDrawerListeners = new Set<() => void>();
function setMockDrawerState(next: "enabled" | "disabled" | "hidden") {
  mockDrawerState = next;
  for (const listener of mockDrawerListeners) listener();
}
function subscribeMockDrawerState(listener: () => void) {
  mockDrawerListeners.add(listener);
  return () => {
    mockDrawerListeners.delete(listener);
  };
}

vi.mock("@/features/sessions/SessionDirectory", () => ({
  SessionDirectory: () => {
    const drawerState = useSyncExternalStore(subscribeMockDrawerState, () => mockDrawerState);
    return (
      <div>
        <button type="button" data-session-entry="">
          Example session
        </button>
        {drawerState !== "hidden" && (
          <section data-worker-drawer="">
            <button
              type="button"
              className="worker-drawer-header-btn"
              disabled={drawerState === "disabled"}
            >
              Worker (2)
            </button>
          </section>
        )}
      </div>
    );
  },
}));

function createControllableDesktopLayout(initialDesktop: boolean) {
  const original = window.matchMedia;
  let desktop = initialDesktop;
  const listeners = new Set<(event: MediaQueryListEvent) => void>();
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (media: string) => ({
      media,
      get matches() {
        return desktop;
      },
      addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
        if (type === "change" && typeof listener === "function") {
          listeners.add(listener as (event: MediaQueryListEvent) => void);
        }
      },
      removeEventListener(type: string, listener: EventListenerOrEventListenerObject) {
        if (type === "change" && typeof listener === "function") {
          listeners.delete(listener as (event: MediaQueryListEvent) => void);
        }
      },
    }),
  });
  return {
    setDesktop(next: boolean) {
      desktop = next;
      const event = { matches: next, media: "(min-width: 1024px)" } as MediaQueryListEvent;
      for (const listener of [...listeners]) listener(event);
    },
    restore() {
      listeners.clear();
      Object.defineProperty(window, "matchMedia", { configurable: true, value: original });
    },
  };
}

function mockDesktopLayout(desktop: boolean) {
  return createControllableDesktopLayout(desktop).restore;
}

describe("AppSidebar v8 navigation", () => {
  beforeAll(() => initializeI18n("en-US"));
  beforeEach(() => {
    setMockDrawerState("enabled");
    useAppStore.getState().reset();
  });
  afterEach(cleanup);

  it.each([0, 2])(
    "keeps the pending changes entry but only badges a positive count: %i",
    (count) => {
      const workspace: WorkspaceSummary = {
        id: "fixture",
        name: "Example",
        path: "/example",
        status: "healthy",
        asset_count: 0,
        warning_count: 0,
        sources: [],
      };
      useSidebarViewStore.setState({ expandedWorkspaces: { fixture: true } });
      render(
        <AppSidebar
          active="workspaces"
          activeWorkspaceId="fixture"
          workspaces={[workspace]}
          workspacePage="changes"
          changeCount={count}
          entries={createGlobalNavigation(0)}
          onNavigate={vi.fn()}
          onSettings={vi.fn()}
          collapsed={false}
        />,
      );
      const entry = screen.getByRole("button", { name: /Pending changes/ });
      expect(entry).toBeTruthy();
      expect(entry.querySelector("em")?.textContent ?? null).toBe(count ? String(count) : null);
      useSidebarViewStore.setState({ expandedWorkspaces: {} });
    },
  );

  it("toggles the current workspace by name and opens other workspaces expanded", async () => {
    useSidebarViewStore.setState({ expandedWorkspaces: {} });
    const workspace: WorkspaceSummary = {
      id: "current",
      name: "Current workspace",
      path: "/current",
      status: "healthy",
      asset_count: 0,
      warning_count: 0,
      sources: [],
    };
    const other = { ...workspace, id: "other", name: "Other workspace", path: "/other" };
    const onOpenWorkspace = vi.fn();
    const { container } = render(
      <AppSidebar
        active="workspaces"
        activeWorkspaceId={workspace.id}
        workspaces={[workspace, other]}
        entries={createGlobalNavigation(0)}
        onNavigate={vi.fn()}
        onSettings={vi.fn()}
        onOpenWorkspace={onOpenWorkspace}
        collapsed={false}
      />,
    );
    const user = userEvent.setup();
    const currentRow = container.querySelectorAll(".workspace-sidebar-group")[0];
    expect(currentRow.querySelector(".workspace-sidebar-children")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: workspace.name }));
    expect(currentRow.querySelector(".workspace-sidebar-children")).toBeNull();
    await user.click(screen.getByRole("button", { name: workspace.name }));
    expect(currentRow.querySelector(".workspace-sidebar-children")).toBeTruthy();
    expect(onOpenWorkspace).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: other.name }));
    expect(onOpenWorkspace).toHaveBeenCalledWith(other);
    expect(container.querySelectorAll(".workspace-sidebar-children")).toHaveLength(2);
    useSidebarViewStore.setState({ expandedWorkspaces: {} });
  });

  it("lists a worktree under its main checkout and says whose worktree it is", () => {
    useSidebarViewStore.setState({ expandedWorkspaces: {} });
    const checkout = {
      repository_group_id: "repo",
      kind: "primary" as const,
      primary_path: "/work/atlas",
      name: null,
      branch: "main",
      status: "present" as const,
    };
    const base = { status: "healthy" as const, asset_count: 0, warning_count: 0, sources: [] };
    const main: WorkspaceSummary = {
      ...base,
      id: "main",
      name: "atlas",
      path: "/work/atlas",
      checkout,
    };
    const worktree: WorkspaceSummary = {
      ...base,
      id: "feature",
      name: "atlas",
      path: "/work/atlas-feature",
      checkout: { ...checkout, kind: "worktree", name: "feature", branch: "qa/feature" },
    };
    const gone: WorkspaceSummary = {
      ...base,
      id: "gone",
      name: "gone",
      path: "/work/atlas/.claude/worktrees/gone",
      checkout: { ...checkout, kind: "worktree", name: "gone", status: "deleted" },
    };
    const other: WorkspaceSummary = { ...base, id: "other", name: "Other", path: "/other" };
    const { container } = render(
      <AppSidebar
        active="workspaces"
        workspaces={[worktree, other, gone, main]}
        entries={createGlobalNavigation(0)}
        onNavigate={vi.fn()}
        onSettings={vi.fn()}
        collapsed={false}
      />,
    );
    const groups = [...container.querySelectorAll<HTMLElement>(".workspace-sidebar-group")];
    expect(groups.map((group) => [group.textContent, group.dataset.worktreeOf ?? null])).toEqual([
      ["Other", null],
      ["atlas", null],
      ["atlas", "main"],
      ["gone", "main"],
    ]);
    const label = tr("workspace.worktree.present", {
      name: "feature",
      primary: "atlas",
      branch: "qa/feature",
    });
    const nested = within(groups[2]).getByRole("button", { name: "atlas" });
    expect(nested.getAttribute("aria-description")).toBe(label);
    expect(nested.getAttribute("title")).toBe(`atlas\n${label}`);
    const primary = within(groups[1]).getByRole("button", { name: "atlas" });
    expect(primary.getAttribute("aria-description")).toBeNull();
    expect(primary.getAttribute("title")).toBe("atlas");
    expect(
      within(groups[3]).getByRole("button", { name: "gone" }).getAttribute("aria-description"),
    ).toBe(tr("workspace.worktree.deleted", { name: "gone" }));
    expect(groups[3].querySelector("svg.opacity-45")).toBeTruthy();
    expect(groups[2].querySelector("svg.opacity-45")).toBeNull();
  });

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

  it("names workspace toggles by workspace and shows an empty state without workspaces", () => {
    const workspace: WorkspaceSummary = {
      id: "repo",
      name: "repo",
      path: "/repo",
      status: "healthy",
      asset_count: 0,
      warning_count: 0,
      sources: [],
    };
    const props = {
      active: "workspaces" as const,
      entries: createGlobalNavigation(0),
      onNavigate: vi.fn(),
      onSettings: vi.fn(),
      collapsed: false,
    };
    const view = render(<AppSidebar {...props} workspaces={[workspace]} />);
    expect(screen.getByRole("button", { name: "Expand repo" })).toBeTruthy();
    view.unmount();
    render(<AppSidebar {...props} workspaces={[]} />);
    expect(screen.getByText(tr("sidebar.noWorkspaces"))).toBeTruthy();
  });

  it("merges the home action into the brand and keeps global search available", async () => {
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
    const home = within(header as HTMLElement).getByRole("button", { name: tr("nav.home") });
    expect(header.querySelector(".activity-bar-brand")).toBe(home);
    expect(home.querySelector("img")).toBeTruthy();
    expect(home.getAttribute("aria-current")).toBe("page");
    expect(home.getAttribute("aria-keyshortcuts")).toBe("Control+1");
    expect(screen.getAllByRole("button", { name: tr("nav.home") })).toHaveLength(1);
    await userEvent.setup().click(home);
    expect(onNavigate).toHaveBeenCalledWith("home");
    await userEvent.setup().click(search);
    expect(onOpenSearch).toHaveBeenCalledOnce();
  });

  it("badges Home with both to-dos and sessions waiting for the person", async () => {
    const client = new WebClient(undefined, { type: "same-origin" });
    const empty = { count: 0, entries: [] };
    const asking = {
      sessionId: "lead",
      workspaceId: "w1",
      time: null,
      summary: "Question",
      agent: "codex",
    };
    vi.spyOn(client, "taskSummary").mockResolvedValue({
      version: "1",
      groups: {
        pendingApproval: empty,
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
    const home = screen.getByRole("button", { name: tr("nav.home") });
    await waitFor(() => expect(home.querySelector("em")?.textContent).toBe("2"));
    expect(home.getAttribute("aria-description")).toBe(tr("home.itemCount", { count: 2 }));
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

  it("keeps quota in the footer in place of refresh and preserves navigation", async () => {
    const user = userEvent.setup();
    const onNavigate = vi.fn();
    const { container, rerender } = render(
      <AppSidebar
        active="sessions"
        entries={createGlobalNavigation(0)}
        onNavigate={onNavigate}
        onSettings={() => undefined}
        collapsed={false}
        context={{ kind: "sessions" }}
      />,
    );
    const sidebar = container.querySelector(".app-sidebar")!;
    expect(sidebar.classList.contains("app-sidebar-sessions")).toBe(true);
    const primary = sidebar.querySelector(".activity-bar-navigation")!;
    const names = within(primary as HTMLElement)
      .getAllByRole("button")
      .map((button) => button.getAttribute("aria-label"));
    expect(names).toEqual([
      tr("sessions.nav"),
      tr("nav.workspaces"),
      tr("nav.catalog"),
      tr("nav.insights"),
    ]);
    expect(
      within(primary as HTMLElement).queryByRole("button", { name: tr("nav.agents") }),
    ).toBeNull();
    const sessions = screen.getByRole("button", { name: tr("sessions.nav") });
    expect(sessions.getAttribute("aria-current")).toBe("page");
    expect(sessions.getAttribute("aria-keyshortcuts")).toBe(
      currentAppPlatform() === "macos" ? "Meta+2" : "Control+2",
    );
    expect(within(sidebar as HTMLElement).getByText("Example session")).toBeTruthy();
    expect(screen.getByRole("button", { name: tr("nav.catalog") })).toBeTruthy();
    const footer = sidebar.querySelector(".activity-bar-footer")!;
    const quota = within(footer as HTMLElement).getByRole("button", { name: tr("nav.quota") });
    expect(footer.querySelector("button")).toBe(quota);
    expect(screen.getAllByRole("button", { name: tr("nav.quota") })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: tr("menu.refreshCurrent") })).toBeNull();
    await user.click(quota);
    expect(onNavigate).toHaveBeenCalledWith("quota");
    expect(screen.getByRole("button", { name: tr("nav.insights") })).toBeTruthy();
    await user.click(sessions);
    expect(onNavigate).toHaveBeenCalledWith("sessions");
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
          entries={[{ id: "home", label: "nav.home", icon: () => null, shortcut: "navigate-home" }]}
          onNavigate={() => undefined}
          onSettings={() => undefined}
          collapsed={false}
          onCollapsedChange={() => undefined}
        />
      </ShortcutHelpProvider>,
    );

    expect(container.querySelectorAll("kbd")).toHaveLength(0);
    expect(screen.getByRole("button", { name: "Home" }).getAttribute("aria-keyshortcuts")).toBe(
      "Control+1",
    );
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

  it("expands collapsed wide-window sidebar before focusing the Worker drawer when requested", async () => {
    const restore = mockDesktopLayout(true);
    try {
      useAppStore.getState().setSidebarCollapsed(true);
      function ShellHarness() {
        const collapsed = useAppStore((state) => state.sidebarCollapsed);
        return (
          <AppSidebar
            active="sessions"
            entries={createGlobalNavigation(0)}
            onNavigate={() => undefined}
            onSettings={() => undefined}
            collapsed={collapsed}
            context={{ kind: "sessions" }}
          />
        );
      }

      const { container } = render(<ShellHarness />);
      expect(container.querySelector(".app-context-sidebar")?.hasAttribute("inert")).toBe(true);

      act(() => {
        useSessionViewStore.getState().openWorkerDrawer({ focus: true });
      });

      await waitFor(() => expect(useAppStore.getState().sidebarCollapsed).toBe(false));
      expect(container.querySelector(".app-context-sidebar")?.hasAttribute("inert")).toBe(false);
      await waitFor(() =>
        expect(document.activeElement).toBe(screen.getByRole("button", { name: "Worker (2)" })),
      );
    } finally {
      restore();
    }
  });

  it("opens narrow-window navigation drawer and focuses the Worker drawer without changing desktop collapse state", async () => {
    const restore = mockDesktopLayout(false);
    const rects = vi
      .spyOn(HTMLElement.prototype, "getClientRects")
      .mockReturnValue([new DOMRect(0, 0, 100, 32)] as unknown as DOMRectList);
    try {
      useAppStore.getState().setSidebarCollapsed(true);
      const { container } = render(
        <AppSidebar
          active="sessions"
          entries={createGlobalNavigation(0)}
          onNavigate={() => undefined}
          onSettings={() => undefined}
          collapsed
          context={{ kind: "sessions" }}
        />,
      );
      expect(container.querySelector(".app-sidebar-open")).toBeNull();
      expect(container.querySelector(".app-context-sidebar")?.hasAttribute("inert")).toBe(true);

      act(() => {
        useSessionViewStore.getState().openWorkerDrawer({ focus: true });
      });

      await waitFor(() => expect(container.querySelector(".app-sidebar-open")).not.toBeNull());
      expect(container.querySelector(".app-context-sidebar")?.hasAttribute("inert")).toBe(false);
      // Desktop collapse preference must remain untouched when opening narrow-window overlay drawer.
      expect(useAppStore.getState().sidebarCollapsed).toBe(true);
      await waitFor(() =>
        expect(document.activeElement).toBe(screen.getByRole("button", { name: "Worker (2)" })),
      );
    } finally {
      rects.mockRestore();
      restore();
    }
  });

  it.each(["hidden", "disabled"] as const)(
    "clears pending Worker drawer focus when the drawer button is %s so later sidebar expand does not hijack focus",
    async (initialState) => {
      const restore = mockDesktopLayout(true);
      try {
        setMockDrawerState(initialState);
        useAppStore.getState().setSidebarCollapsed(true);
        function ShellHarness() {
          const collapsed = useAppStore((state) => state.sidebarCollapsed);
          return (
            <div>
              <button type="button">Outside control</button>
              <AppSidebar
                active="sessions"
                entries={createGlobalNavigation(0)}
                onNavigate={() => undefined}
                onSettings={() => undefined}
                collapsed={collapsed}
                context={{ kind: "sessions" }}
              />
            </div>
          );
        }

        render(<ShellHarness />);
        act(() => {
          useSessionViewStore.getState().openWorkerDrawer({ focus: true });
        });
        await waitFor(() => expect(useAppStore.getState().sidebarCollapsed).toBe(false));
        // Flush requestAnimationFrame so the failed drawer-focus attempt finishes.
        await act(async () => {
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        });

        // Later an enabled drawer appears and the user manually collapses and re-expands the sidebar.
        act(() => {
          setMockDrawerState("enabled");
        });
        const drawerButton = screen.getByRole("button", { name: "Worker (2)" });
        expect((drawerButton as HTMLButtonElement).disabled).toBe(false);
        const outside = screen.getByRole("button", { name: "Outside control" });
        outside.focus();
        expect(document.activeElement).toBe(outside);

        act(() => {
          useAppStore.getState().setSidebarCollapsed(true);
        });
        act(() => {
          useAppStore.getState().setSidebarCollapsed(false);
        });
        await act(async () => {
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        });
        expect(document.activeElement).not.toBe(drawerButton);
      } finally {
        restore();
      }
    },
  );

  let nextControllableRafId = 1;

  function createControllableRaf() {
    const queued = new Map<number, FrameRequestCallback>();
    const requestSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb: FrameRequestCallback) => {
        const id = nextControllableRafId++;
        queued.set(id, cb);
        return id;
      });
    const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id: number) => {
      queued.delete(id);
    });
    const flushNext = () => {
      const entries = [...queued.entries()];
      queued.clear();
      for (const [, cb] of entries) cb(performance.now());
    };
    return {
      get pendingCount() {
        return queued.size;
      },
      flushNext,
      flushAll(limit = 20) {
        let count = 0;
        while (queued.size > 0 && count < limit) {
          flushNext();
          count += 1;
        }
        return count;
      },
      restore() {
        requestSpy.mockRestore();
        cancelSpy.mockRestore();
      },
    };
  }

  it("keeps focus on the Worker drawer after closing the real session actions Dialog (not stolen back to trigger)", async () => {
    const restore = mockDesktopLayout(true);
    const raf = createControllableRaf();
    try {
      useAppStore.getState().setSidebarCollapsed(true);
      function DialogJumpHarness() {
        const collapsed = useAppStore((state) => state.sidebarCollapsed);
        const [dialogOpen, setDialogOpen] = useState(false);
        return (
          <div>
            <AppSidebar
              active="sessions"
              entries={createGlobalNavigation(0)}
              onNavigate={() => undefined}
              onSettings={() => undefined}
              collapsed={collapsed}
              context={{ kind: "sessions" }}
            />
            <button type="button" onClick={() => setDialogOpen(true)}>
              More actions
            </button>
            {dialogOpen && (
              <Dialog
                title="Session actions"
                closeLabel="Close"
                onClose={() => setDialogOpen(false)}
              >
                <button
                  type="button"
                  onClick={() => {
                    setDialogOpen(false);
                    useSessionViewStore.getState().openWorkerDrawer({ focus: true });
                  }}
                >
                  View in left drawer
                </button>
              </Dialog>
            )}
          </div>
        );
      }

      render(<DialogJumpHarness />);
      const trigger = screen.getByRole("button", { name: "More actions" });
      trigger.focus();
      fireEvent.click(trigger);

      const jumpButton = await screen.findByRole("button", { name: "View in left drawer" });
      fireEvent.click(jumpButton);

      await waitFor(() => expect(useAppStore.getState().sidebarCollapsed).toBe(false));
      expect(raf.pendingCount).toBeGreaterThan(0);

      await act(async () => {
        await Promise.resolve();
        raf.flushAll();
      });

      expect(raf.pendingCount).toBe(0);
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Worker (2)" }));
      expect(document.activeElement).not.toBe(trigger);
    } finally {
      raf.restore();
      restore();
    }
  });

  it("cancels a pending wide-window drawer focus request when the sidebar collapses before the first frame", () => {
    const restore = mockDesktopLayout(true);
    const raf = createControllableRaf();
    try {
      useAppStore.getState().setSidebarCollapsed(true);
      function ShellHarness() {
        const collapsed = useAppStore((state) => state.sidebarCollapsed);
        return (
          <div>
            <button type="button">Outside control</button>
            <AppSidebar
              active="sessions"
              entries={createGlobalNavigation(0)}
              onNavigate={() => undefined}
              onSettings={() => undefined}
              collapsed={collapsed}
              context={{ kind: "sessions" }}
            />
          </div>
        );
      }

      render(<ShellHarness />);
      act(() => {
        useSessionViewStore.getState().openWorkerDrawer({ focus: true });
      });
      expect(useAppStore.getState().sidebarCollapsed).toBe(false);
      expect(raf.pendingCount).toBeGreaterThan(0);

      // Collapse before the first animation frame fires -> cancels pending focus request.
      act(() => {
        useAppStore.getState().setSidebarCollapsed(true);
      });
      expect(raf.pendingCount).toBe(0);

      const outside = screen.getByRole("button", { name: "Outside control" });
      outside.focus();
      expect(document.activeElement).toBe(outside);

      // Manual re-expand must not revive the cancelled focus request.
      act(() => {
        useAppStore.getState().setSidebarCollapsed(false);
      });
      expect(raf.pendingCount).toBe(0);
      act(() => {
        raf.flushAll();
      });

      expect(document.activeElement).toBe(outside);
      expect(document.activeElement).not.toBe(screen.getByRole("button", { name: "Worker (2)" }));
    } finally {
      raf.restore();
      restore();
    }
  });

  it("cancels a pending narrow-window drawer focus request when closed via Escape while a Dialog still blocks focus", async () => {
    const restore = mockDesktopLayout(false);
    const rects = vi
      .spyOn(HTMLElement.prototype, "getClientRects")
      .mockReturnValue([new DOMRect(0, 0, 100, 32)] as unknown as DOMRectList);
    const raf = createControllableRaf();
    try {
      function NarrowHarness() {
        const [mobileOpen, setMobileOpen] = useState(false);
        const [dialogOpen, setDialogOpen] = useState(true);
        return (
          <div>
            <button type="button" onClick={() => setMobileOpen(true)}>
              Open navigation
            </button>
            <AppSidebar
              active="sessions"
              entries={createGlobalNavigation(0)}
              onNavigate={() => undefined}
              onSettings={() => undefined}
              collapsed
              mobileDrawer={{ open: mobileOpen, setOpen: setMobileOpen }}
              context={{ kind: "sessions" }}
            />
            {dialogOpen && (
              <Dialog
                title="Blocking dialog"
                closeLabel="Close"
                onClose={() => setDialogOpen(false)}
              >
                <p>Still open</p>
              </Dialog>
            )}
          </div>
        );
      }

      const { container } = render(<NarrowHarness />);
      expect(document.querySelector('[data-slot="dialog-content"]')).not.toBeNull();
      act(() => {
        useSessionViewStore.getState().openWorkerDrawer({ focus: true });
      });
      expect(container.querySelector(".app-sidebar-open")).not.toBeNull();
      expect(raf.pendingCount).toBeGreaterThan(0);

      // First frame runs while the dialog is still blocking focus, so request stays waiting.
      act(() => {
        raf.flushNext();
      });
      expect(raf.pendingCount).toBeGreaterThan(0);

      // Close narrow sidebar via Escape while waiting -> cancels pending focus request.
      act(() => {
        fireEvent.keyDown(window, { key: "Escape" });
      });
      expect(container.querySelector(".app-sidebar-open")).toBeNull();
      expect(raf.pendingCount).toBe(0);

      // Dismiss the dialog via its own Close button (await only its microtask), then manually reopen.
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Close" }));
        await Promise.resolve();
      });
      expect(document.querySelector('[data-slot="dialog-content"]')).toBeNull();

      act(() => {
        fireEvent.click(screen.getByRole("button", { name: "Open navigation" }));
      });
      expect(container.querySelector(".app-sidebar-open")).not.toBeNull();
      act(() => {
        raf.flushAll();
      });

      const workerButton = screen.getByRole("button", { name: "Worker (2)" });
      expect(document.activeElement).not.toBe(workerButton);
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Home" }));
    } finally {
      raf.restore();
      rects.mockRestore();
      restore();
    }
  });

  it("cancels a pending wide-window drawer focus request when the viewport narrows below 1024px before the frame fires", () => {
    const layout = createControllableDesktopLayout(true);
    const rects = vi
      .spyOn(HTMLElement.prototype, "getClientRects")
      .mockReturnValue([new DOMRect(0, 0, 100, 32)] as unknown as DOMRectList);
    const raf = createControllableRaf();
    try {
      useAppStore.getState().setSidebarCollapsed(true);
      function ResponsiveHarness() {
        const collapsed = useAppStore((state) => state.sidebarCollapsed);
        const [mobileOpen, setMobileOpen] = useState(false);
        return (
          <div>
            <button type="button" onClick={() => setMobileOpen(true)}>
              Open navigation
            </button>
            <AppSidebar
              active="sessions"
              entries={createGlobalNavigation(0)}
              onNavigate={() => undefined}
              onSettings={() => undefined}
              collapsed={collapsed}
              mobileDrawer={{ open: mobileOpen, setOpen: setMobileOpen }}
              context={{ kind: "sessions" }}
            />
          </div>
        );
      }

      const { container } = render(<ResponsiveHarness />);
      act(() => {
        useSessionViewStore.getState().openWorkerDrawer({ focus: true });
      });
      expect(useAppStore.getState().sidebarCollapsed).toBe(false);
      expect(raf.pendingCount).toBeGreaterThan(0);

      // Narrow below 1024px while mobile drawer is closed -> sidebar hides, cancelling pending focus.
      act(() => {
        layout.setDesktop(false);
      });
      expect(container.querySelector(".app-sidebar-open")).toBeNull();
      expect(raf.pendingCount).toBe(0);

      // Manually opening narrow navigation must focus Home, not replay the cancelled Worker focus.
      act(() => {
        fireEvent.click(screen.getByRole("button", { name: "Open navigation" }));
      });
      expect(container.querySelector(".app-sidebar-open")).not.toBeNull();
      act(() => {
        raf.flushAll();
      });

      const workerButton = screen.getByRole("button", { name: "Worker (2)" });
      expect(document.activeElement).not.toBe(workerButton);
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Home" }));
    } finally {
      raf.restore();
      rects.mockRestore();
      layout.restore();
    }
  });
});
