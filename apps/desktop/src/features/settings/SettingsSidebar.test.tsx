// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { changeLocale, initializeI18n, tr } from "@/core/i18n";
import { ShortcutHelpProvider } from "@/features/app/ShortcutHelpContext";
import { useSidebarViewStore } from "@/features/app/sidebar-view-store";
import { SettingsSidebar } from "./SettingsSidebar";
import { settingsTargetId } from "./components/SettingsLayout";

describe("SettingsSidebar P38 3-group 8-page navigation", () => {
  beforeAll(() => initializeI18n("en-US"));
  beforeEach(() => useSidebarViewStore.setState({ settingsQuery: "" }));
  afterEach(cleanup);

  it("keeps the settings search when the embedded sidebar remounts", () => {
    const view = render(<SettingsSidebar active="agents" onSelect={() => undefined} />);
    fireEvent.change(screen.getByRole("searchbox", { name: "Search settings…" }), {
      target: { value: "Vault" },
    });
    view.unmount();
    render(<SettingsSidebar active="agents" onSelect={() => undefined} />);
    expect(
      (screen.getByRole("searchbox", { name: "Search settings…" }) as HTMLInputElement).value,
    ).toBe("Vault");
    expect(screen.getByRole("button", { name: "Obsidian" })).toBeTruthy();
  });

  it("shows 3 groups, 8 canonical settings sections, and persistent export diagnostics without a back entry", () => {
    const { container } = render(
      <ShortcutHelpProvider openShortcutHelp={() => undefined}>
        <SettingsSidebar active="agents" onSelect={() => undefined} />
      </ShortcutHelpProvider>,
    );

    expect(container.querySelectorAll("kbd")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Settings" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
    expect(screen.getByRole("searchbox", { name: "Search settings…" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Accounts & Agents" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sessions & Orchestration" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Workspaces & Data" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Notifications" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remote & Devices" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "General & Appearance" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Shortcuts" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Diagnostics & About" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Export diagnostics" })).toBeTruthy();
    const nav = screen.getByRole("navigation", { name: "Settings navigation" });
    expect(nav.querySelectorAll("button")).toHaveLength(8);
  });

  it("highlights strictly one active section across canonical and redirected routes", () => {
    const { container, rerender } = render(
      <SettingsSidebar active="general" onSelect={() => undefined} />,
    );
    expect(container.querySelectorAll(".settings-sidebar-item-active")).toHaveLength(1);
    expect(container.querySelectorAll('[aria-current="page"]')).toHaveLength(1);
    expect(
      screen.getByRole("button", { name: "General & Appearance" }).getAttribute("aria-current"),
    ).toBe("page");

    rerender(<SettingsSidebar active="remote" onSelect={() => undefined} />);
    expect(container.querySelectorAll(".settings-sidebar-item-active")).toHaveLength(1);
    expect(container.querySelectorAll('[aria-current="page"]')).toHaveLength(1);
    expect(
      screen.getByRole("button", { name: "Remote & Devices" }).getAttribute("aria-current"),
    ).toBe("page");
  });

  it("searches settings content and selects the matching canonical target", () => {
    const onSelect = vi.fn();
    render(
      <ShortcutHelpProvider openShortcutHelp={() => undefined}>
        <SettingsSidebar active="agents" onSelect={onSelect} />
      </ShortcutHelpProvider>,
    );

    fireEvent.change(screen.getByRole("searchbox", { name: "Search settings…" }), {
      target: { value: "Vault" },
    });

    expect(screen.queryByRole("button", { name: "Accounts & Agents" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Obsidian" }));
    expect(onSelect).toHaveBeenCalledWith("workspaces", "workspaces-list");
  });

  it("finds moved conversation settings and opens their Sessions groups", () => {
    const onSelect = vi.fn();
    render(<SettingsSidebar active="agents" onSelect={onSelect} />);
    fireEvent.click(screen.getByRole("button", { name: "Sessions & Orchestration" }));
    expect(onSelect).toHaveBeenLastCalledWith("sessions", undefined);

    const search = screen.getByRole("searchbox", { name: "Search settings…" });
    fireEvent.change(search, { target: { value: tr("conversation.sendWhileRunningSteer") } });
    fireEvent.click(screen.getByRole("button", { name: tr("conversation.sendWhileRunning") }));
    expect(onSelect).toHaveBeenLastCalledWith("sessions", "sessions-messaging");

    fireEvent.change(search, { target: { value: "usage limit resets" } });
    fireEvent.click(screen.getByRole("button", { name: tr("settings.usageLimitAutoContinue") }));
    expect(onSelect).toHaveBeenLastCalledWith("sessions", "sessions-continuation");

    const alternate = tr("conversation.alternateFollowUp");
    fireEvent.change(search, { target: { value: alternate } });
    fireEvent.click(screen.getByRole("button", { name: alternate }));
    expect(onSelect).toHaveBeenLastCalledWith("shortcuts", "shortcuts-actions");
  });

  it("finds the quit continuation setting by an option label", () => {
    const onSelect = vi.fn();
    render(<SettingsSidebar active="agents" onSelect={onSelect} />);
    fireEvent.change(screen.getByRole("searchbox", { name: "Search settings…" }), {
      target: { value: "Continue next time AgentKib opens" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Tasks in progress when quitting" }));
    expect(onSelect).toHaveBeenCalledWith("sessions", "sessions-continuation");
  });

  it("scrolls to and pulses an already-active search result every time it is selected", () => {
    const onSelect = vi.fn();
    const view = render(
      <ShortcutHelpProvider openShortcutHelp={() => undefined}>
        <SettingsSidebar active="workspaces" activeTarget="workspaces-list" onSelect={onSelect} />
        <div id={settingsTargetId("workspaces-list")} tabIndex={-1} />
      </ShortcutHelpProvider>,
    );
    const target = view.container.querySelector<HTMLElement>(
      `#${settingsTargetId("workspaces-list")}`,
    )!;
    const scrollIntoView = vi.spyOn(target, "scrollIntoView");
    const focus = vi.spyOn(target, "focus");
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn(() => ({ matches: false })),
    });

    try {
      fireEvent.change(screen.getByRole("searchbox", { name: "Search settings…" }), {
        target: { value: "Vault" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Obsidian" }));
      fireEvent.click(screen.getByRole("button", { name: "Obsidian" }));

      expect(scrollIntoView).toHaveBeenCalledTimes(2);
      expect(focus).toHaveBeenCalledTimes(2);
      expect(target.getAttribute("data-settings-pulse")).toBe("active");
      expect(onSelect).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        value: originalMatchMedia,
      });
    }
  });

  it("shows an empty state and clears the search", () => {
    render(
      <ShortcutHelpProvider openShortcutHelp={() => undefined}>
        <SettingsSidebar active="agents" onSelect={() => undefined} />
      </ShortcutHelpProvider>,
    );

    const search = screen.getByRole("searchbox", { name: "Search settings…" });
    fireEvent.change(search, { target: { value: "not-a-setting" } });
    expect(screen.getByText("No matching settings")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear settings search" }));
    expect(screen.getByRole("button", { name: "Accounts & Agents" })).toBeTruthy();
  });

  it("recomputes search matches and preserves cross-language aliases when the locale changes", async () => {
    render(
      <ShortcutHelpProvider openShortcutHelp={() => undefined}>
        <SettingsSidebar active="agents" onSelect={() => undefined} />
      </ShortcutHelpProvider>,
    );

    const search = screen.getByRole("searchbox", { name: "Search settings…" });
    fireEvent.change(search, {
      target: { value: "Local Data" },
    });
    expect(screen.getByRole("button", { name: "Disk usage" })).toBeTruthy();

    try {
      await act(() => changeLocale("zh-CN"));
      const zhSearch = screen.getByRole("searchbox", { name: tr("settings.search.placeholder") });
      expect(zhSearch).toBeTruthy();
      expect(screen.getByRole("button", { name: tr("settings.section.storage") })).toBeTruthy();

      fireEvent.change(zhSearch, {
        target: { value: "Continue next time AgentKib opens" },
      });
      expect(screen.getByText("没有匹配的设置")).toBeTruthy();
    } finally {
      await act(() => changeLocale("en-US"));
    }
  });

  it("opens the Notifications section and searches its groups", () => {
    const onSelect = vi.fn();
    render(<SettingsSidebar active="agents" onSelect={onSelect} />);
    fireEvent.click(screen.getByRole("button", { name: "Notifications" }));
    expect(onSelect).toHaveBeenLastCalledWith("notifications", undefined);

    const search = screen.getByRole("searchbox", { name: "Search settings…" });
    fireEvent.change(search, { target: { value: "Worker results" } });
    fireEvent.click(screen.getByRole("button", { name: tr("settings.notifications.categories") }));
    expect(onSelect).toHaveBeenLastCalledWith("notifications", "notifications-categories");

    fireEvent.change(search, { target: { value: "Quiet hours" } });
    fireEvent.click(screen.getByRole("button", { name: tr("settings.notifications.quietHours") }));
    expect(onSelect).toHaveBeenLastCalledWith("notifications", "notifications-quiet-hours");
  });

  it("opens Accounts & Agents and exposes the Agent search destination", () => {
    const onSelect = vi.fn();
    render(<SettingsSidebar active="appearance" onSelect={onSelect} />);
    fireEvent.click(screen.getByRole("button", { name: tr("settings.section.agents") }));
    expect(onSelect).toHaveBeenLastCalledWith("agents", undefined);
    fireEvent.change(screen.getByRole("searchbox", { name: tr("settings.search.placeholder") }), {
      target: { value: "Agent" },
    });
    fireEvent.click(screen.getByRole("button", { name: tr("settings.section.agents") }));
    expect(onSelect).toHaveBeenLastCalledWith("agents", "agents-list");
  });
});
