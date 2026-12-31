// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { initializeI18n } from "@/core/i18n";
import { useAppStore } from "@/stores/app-store";
import { WindowNavigationControls } from "./WindowNavigationControls";

describe("WindowNavigationControls", () => {
  beforeAll(async () => initializeI18n("zh-CN"));

  beforeEach(() => {
    document.documentElement.dataset.platform = "macos";
    useAppStore.getState().reset();
  });

  afterEach(cleanup);

  it("renders sidebar, back, and forward controls in a stable order", () => {
    const { container } = render(<WindowNavigationControls />);
    const buttons = [...container.querySelectorAll("button")];

    expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
      "收起侧栏",
      "后退",
      "前进",
    ]);
    expect((buttons[1] as HTMLButtonElement).disabled).toBe(true);
    expect((buttons[2] as HTMLButtonElement).disabled).toBe(true);
    expect(buttons[1].getAttribute("aria-keyshortcuts")).toBe("Meta+[");
    expect(buttons[2].getAttribute("aria-keyshortcuts")).toBe("Meta+]");
  });

  it("toggles the sidebar and invokes enabled history actions", () => {
    const onBack = vi.fn();
    const onForward = vi.fn();
    render(
      <WindowNavigationControls canGoBack canGoForward onBack={onBack} onForward={onForward} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "收起侧栏" }));
    fireEvent.click(screen.getByRole("button", { name: "后退" }));
    fireEvent.click(screen.getByRole("button", { name: "前进" }));

    expect(useAppStore.getState().sidebarCollapsed).toBe(true);
    expect(onBack).toHaveBeenCalledOnce();
    expect(onForward).toHaveBeenCalledOnce();
  });

  it("does not move search into the collapsed navigation controls", () => {
    useAppStore.getState().setSidebarCollapsed(true);
    const { container } = render(<WindowNavigationControls />);
    expect(screen.queryByRole("button", { name: "搜索" })).toBeNull();
    expect(container.querySelectorAll("button")).toHaveLength(3);
    expect(screen.getByRole("button", { name: "展开侧栏" })).toBeTruthy();
  });

  it("groups Back and Forward inside a continuous history capsule between standalone circular controls", () => {
    const onOpenSearch = vi.fn();
    const { container } = render(<WindowNavigationControls onOpenSearch={onOpenSearch} />);
    const sidebarBtn = screen.getByRole("button", { name: "收起侧栏" });
    const backBtn = screen.getByRole("button", { name: "后退" });
    const forwardBtn = screen.getByRole("button", { name: "前进" });
    const searchBtn = screen.getByRole("button", { name: "搜索" });
    const capsule = container.querySelector('[data-toolbar-capsule="history"]');

    expect(capsule).not.toBeNull();
    expect(capsule?.contains(backBtn)).toBe(true);
    expect(capsule?.contains(forwardBtn)).toBe(true);
    expect(capsule?.contains(sidebarBtn)).toBe(false);
    expect(capsule?.contains(searchBtn)).toBe(false);
    expect(sidebarBtn.className).toContain("app-nav-circle");
    expect(searchBtn.className).toContain("app-nav-circle");
  });
});
