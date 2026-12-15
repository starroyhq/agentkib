// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { initializeI18n, tr } from "@/core/i18n";
import { useAppStore } from "@/stores/app-store";
import { SidebarResizeHandle } from "./SidebarResizeHandle";
import {
  MIN_SIDEBAR_WIDTH,
  MAX_SIDEBAR_WIDTH,
  resolveSettingsSidebarWidth,
  useSidebarWidthStore,
} from "./sidebar-width-store";
import { SETTINGS_SIDEBAR_DEFAULT_WIDTH } from "@/features/settings/settings-navigation";

const { saveWidth } = vi.hoisted(() => ({ saveWidth: vi.fn() }));
vi.mock("@/core/api", () => ({ api: { setSidebarWidthPreference: saveWidth } }));
function ResizeFixture({
  settings = false,
  children,
}: {
  settings?: boolean;
  children: ReactNode;
}) {
  const width = useSidebarWidthStore();
  const storedCollapsed = useAppStore((state) => state.sidebarCollapsed);
  const collapsed = !settings && storedCollapsed;
  const [windowWidth, setWindowWidth] = useState(() => window.innerWidth);
  useEffect(() => {
    const resize = () => setWindowWidth(window.innerWidth);
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  const maxWidth = Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, windowWidth - 640 - 52));
  const visibleWidth = Math.min(width.width, maxWidth);
  const displayedWidth = settings
    ? resolveSettingsSidebarWidth(width, visibleWidth, maxWidth, SETTINGS_SIDEBAR_DEFAULT_WIDTH)
    : visibleWidth;
  return (
    <div
      style={{ "--sidebar-expanded-width": `${displayedWidth}px` } as CSSProperties}
      className={`app-shell${settings ? " app-shell-settings" : ""}${collapsed ? " app-shell-sidebar-collapsed" : ""}${width.dragging ? " app-shell-sidebar-resizing" : ""}`}
    >
      <aside className="app-sidebar">Navigation</aside>
      {!collapsed && windowWidth >= 1024 && (
        <SidebarResizeHandle
          width={displayedWidth}
          maxWidth={maxWidth}
          defaultWidth={settings ? SETTINGS_SIDEBAR_DEFAULT_WIDTH : undefined}
        />
      )}
      {width.error && <div role="alert">{tr("sidebar.resizeSaveFailed")}</div>}
      {children}
    </div>
  );
}
const shell = (settings = false) => <ResizeFixture settings={settings}>Conversation</ResizeFixture>;
const resizeWindow = (width: number) => {
  Object.defineProperty(window, "innerWidth", { value: width, configurable: true });
  fireEvent(window, new Event("resize"));
};

describe("shared sidebar resize handle", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await initializeI18n("en-US");
    useAppStore.getState().reset();
    useSidebarWidthStore.setState(useSidebarWidthStore.getInitialState());
    useSidebarWidthStore.getState().hydrate(250, 0);
    resizeWindow(1280);
    HTMLElement.prototype.setPointerCapture = vi.fn();
    HTMLElement.prototype.releasePointerCapture = vi.fn();
    saveWidth.mockImplementation(async (width) => ({ sidebar_width_preference: width }));
  });
  afterEach(cleanup);

  it("shares the chosen width between primary and settings shells", async () => {
    const { container, rerender } = render(shell());
    const handle = screen.getByRole("separator", { name: "Resize sidebar" });
    expect(handle).toHaveAttribute("aria-valuenow", "250");
    fireEvent.keyDown(handle, { key: "End" });
    await waitFor(() => expect(handle).toHaveAttribute("aria-disabled", "false"));
    expect(
      container
        .querySelector<HTMLElement>(".app-shell")
        ?.style.getPropertyValue("--sidebar-expanded-width"),
    ).toBe("380px");
    rerender(shell(true));
    expect(screen.getByRole("separator")).toHaveAttribute("aria-valuenow", "380");
    fireEvent.doubleClick(screen.getByRole("separator"));
    await waitFor(() => expect(saveWidth).toHaveBeenLastCalledWith(274));
    expect(screen.getByRole("separator")).toHaveAttribute("aria-valuenow", "274");
  });

  it("previews a clamped drag and writes only on pointer release", async () => {
    const { container } = render(shell());
    const handle = screen.getByRole("separator");
    fireEvent.pointerDown(handle, { button: 0, clientX: 250, pointerId: 1, isPrimary: true });
    expect(handle.setPointerCapture).toHaveBeenCalledWith(1);
    fireEvent.pointerMove(handle, { clientX: 900, pointerId: 1 });
    expect(handle).toHaveAttribute("aria-valuenow", "380");
    expect(container.querySelector(".app-shell")).toHaveClass("app-shell-sidebar-resizing");
    expect(saveWidth).not.toHaveBeenCalled();
    fireEvent.pointerUp(handle, { clientX: 900, pointerId: 1 });
    await waitFor(() => expect(saveWidth).toHaveBeenCalledExactlyOnceWith(380));
    expect(container.querySelector(".app-shell")).not.toHaveClass("app-shell-sidebar-resizing");
  });

  it.each(["pointerCancel", "lostPointerCapture", "blur", "escape"])(
    "cancels on %s without persisting",
    (event) => {
      render(shell());
      const handle = screen.getByRole("separator");
      fireEvent.pointerDown(handle, { button: 0, clientX: 250, pointerId: 1, isPrimary: true });
      fireEvent.pointerMove(handle, { clientX: 320, pointerId: 1 });
      if (event === "blur") fireEvent(window, new Event("blur"));
      else if (event === "escape") fireEvent.keyDown(handle, { key: "Escape" });
      else if (event === "pointerCancel") fireEvent.pointerCancel(handle);
      else fireEvent.lostPointerCapture(handle);
      expect(handle).toHaveAttribute("aria-valuenow", "250");
      expect(saveWidth).not.toHaveBeenCalled();
    },
  );

  it("hides for collapsed and drawer modes, and keeps the saved width when resizing the window", async () => {
    render(shell());
    await act(async () => {
      await useSidebarWidthStore.getState().save(380);
    });
    act(() => useAppStore.getState().setSidebarCollapsed(true));
    expect(screen.queryByRole("separator")).toBeNull();
    act(() => useAppStore.getState().setSidebarCollapsed(false));
    expect(screen.getByRole("separator")).toHaveAttribute("aria-valuenow", "380");
    act(() => resizeWindow(1024));
    expect(screen.getByRole("separator")).toHaveAttribute("aria-valuenow", "332");
    act(() => resizeWindow(900));
    expect(screen.queryByRole("separator")).toBeNull();
    act(() => resizeWindow(1440));
    expect(screen.getByRole("separator")).toHaveAttribute("aria-valuenow", "380");
    expect(saveWidth).toHaveBeenCalledTimes(1);
  });

  it("cancels an unfinished drag when the layout unmounts", () => {
    const { unmount } = render(shell());
    const handle = screen.getByRole("separator");
    fireEvent.pointerDown(handle, { button: 0, clientX: 250, pointerId: 1, isPrimary: true });
    fireEvent.pointerMove(handle, { clientX: 350, pointerId: 1 });
    unmount();
    expect(useSidebarWidthStore.getState()).toMatchObject({ dragging: false, width: 250 });
    expect(saveWidth).not.toHaveBeenCalled();
  });

  it("disables further input while saving and reports failures without keeping a false width", async () => {
    let reject!: (error: Error) => void;
    saveWidth.mockReturnValue(
      new Promise((_, fail) => {
        reject = fail;
      }),
    );
    render(shell());
    const handle = screen.getByRole("separator");
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(handle).toHaveAttribute("aria-disabled", "true");
    fireEvent.keyDown(handle, { key: "End" });
    expect(saveWidth).toHaveBeenCalledExactlyOnceWith(260);
    await act(async () => reject(new Error("Read-only preferences")));
    expect(handle).toHaveAttribute("aria-valuenow", "250");
    expect(screen.getByRole("alert")).toHaveTextContent("Could not save sidebar width");
  });

  it("F3: keeps dragged preview during delayed save on settings and persists explicit 274px width across reload", async () => {
    let finishSave!: (runtime: { sidebar_width_preference: number }) => void;
    saveWidth.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishSave = resolve;
        }),
    );

    // Start unset (null -> settings displays 256px)
    useSidebarWidthStore.setState(useSidebarWidthStore.getInitialState());
    useSidebarWidthStore.getState().hydrate(null, 0);

    const view = render(shell(true));
    const handle = screen.getByRole("separator");
    expect(handle).toHaveAttribute("aria-valuenow", "256");

    // Drag 256 -> 306 with delayed save: must NOT bounce back to 256 while saving
    fireEvent.pointerDown(handle, { button: 0, clientX: 256, pointerId: 1, isPrimary: true });
    fireEvent.pointerMove(handle, { clientX: 306, pointerId: 1 });
    expect(handle).toHaveAttribute("aria-valuenow", "306");
    fireEvent.pointerUp(handle, { clientX: 306, pointerId: 1 });
    expect(saveWidth).toHaveBeenCalledExactlyOnceWith(306);
    expect(handle).toHaveAttribute("aria-valuenow", "306");
    await act(async () => finishSave({ sidebar_width_preference: 306 }));
    expect(handle).toHaveAttribute("aria-valuenow", "306");

    // Drag 306 -> 274: explicit 274 must save and stay 274 (not bounce back to 256)
    saveWidth.mockClear();
    saveWidth.mockImplementation(async (w) => ({ sidebar_width_preference: w }));
    fireEvent.pointerDown(handle, { button: 0, clientX: 306, pointerId: 2, isPrimary: true });
    fireEvent.pointerMove(handle, { clientX: 274, pointerId: 2 });
    fireEvent.pointerUp(handle, { clientX: 274, pointerId: 2 });
    await waitFor(() => expect(saveWidth).toHaveBeenCalledExactlyOnceWith(274));
    expect(handle).toHaveAttribute("aria-valuenow", "274");
    view.unmount();

    // Reload with stored 274: settings must keep 274 (not reset to 256)
    useSidebarWidthStore.setState(useSidebarWidthStore.getInitialState());
    useSidebarWidthStore.getState().hydrate(274, 0);
    const reloaded = render(shell(true));
    expect(screen.getByRole("separator")).toHaveAttribute("aria-valuenow", "274");
    reloaded.unmount();

    // Unset (256) -> explicitly drag to 274 must persist 274 and stay 274
    saveWidth.mockClear();
    useSidebarWidthStore.setState(useSidebarWidthStore.getInitialState());
    useSidebarWidthStore.getState().hydrate(null, 0);
    const freshView = render(shell(true));
    const freshHandle = screen.getByRole("separator");
    expect(freshHandle).toHaveAttribute("aria-valuenow", "256");
    fireEvent.pointerDown(freshHandle, { button: 0, clientX: 256, pointerId: 3, isPrimary: true });
    fireEvent.pointerMove(freshHandle, { clientX: 274, pointerId: 3 });
    fireEvent.pointerUp(freshHandle, { clientX: 274, pointerId: 3 });
    await waitFor(() => expect(saveWidth).toHaveBeenCalledExactlyOnceWith(274));
    expect(freshHandle).toHaveAttribute("aria-valuenow", "274");
    freshView.unmount();

    // Unset (256) -> failed save preserves preview during flight, then reverts cleanly to 256
    let failSave!: (error: Error) => void;
    saveWidth.mockReset();
    saveWidth.mockImplementation(
      () =>
        new Promise((_, reject) => {
          failSave = reject;
        }),
    );
    useSidebarWidthStore.setState(useSidebarWidthStore.getInitialState());
    useSidebarWidthStore.getState().hydrate(null, 0);
    render(shell(true));
    const failHandle = screen.getByRole("separator");
    fireEvent.pointerDown(failHandle, { button: 0, clientX: 256, pointerId: 4, isPrimary: true });
    fireEvent.pointerMove(failHandle, { clientX: 310, pointerId: 4 });
    fireEvent.pointerUp(failHandle, { clientX: 310, pointerId: 4 });
    expect(failHandle).toHaveAttribute("aria-valuenow", "310");
    await act(async () => failSave(new Error("disk full")));
    expect(failHandle).toHaveAttribute("aria-valuenow", "256");
  });
});
