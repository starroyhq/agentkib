// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useLayoutEffect, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  UiProvider,
  setUiDefaultNativeActionMenuSource,
  type UiNativeActionMenuRequest,
  type UiNativeActionMenuSource,
} from "@agentkib/ui/config";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@agentkib/ui/dropdown-menu";
import { deferred } from "@/test/deferred";

describe("DropdownMenu destructive roles and native action menu staging", () => {
  afterEach(() => {
    vi.useRealTimers();
    setUiDefaultNativeActionMenuSource(null);
    cleanup();
  });

  it("separates text and icon roles while retaining disabled behavior and aria-expanded transitions (F4)", async () => {
    const onDelete = vi.fn();
    const onDisabledDelete = vi.fn();
    render(
      <DropdownMenu>
        <DropdownMenuTrigger>Session actions</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem variant="destructive" onClick={onDelete}>
            <svg aria-hidden="true" />
            Delete session
          </DropdownMenuItem>
          <DropdownMenuItem variant="destructive" disabled onClick={onDisabledDelete}>
            <svg aria-hidden="true" />
            Delete permanently
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>,
    );
    const trigger = screen.getByRole("button", { name: "Session actions" });
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");

    const item = await screen.findByRole("menuitem", { name: "Delete session" });
    const disabled = screen.getByRole("menuitem", { name: "Delete permanently" });
    for (const menuItem of [item, disabled]) {
      expect(menuItem).toHaveAttribute("data-variant", "destructive");
      expect(menuItem).toHaveClass(
        "data-[variant=destructive]:text-destructive-text",
        "data-[variant=destructive]:focus:text-destructive-text",
        "data-[variant=destructive]:*:[svg]:text-destructive-icon",
      );
      expect(menuItem).not.toHaveClass("data-[variant=destructive]:*:[svg]:text-destructive-text");
      expect(menuItem.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    }
    expect(disabled).toHaveAttribute("aria-disabled", "true");
    expect(disabled).toHaveAttribute("data-disabled");
    expect(disabled).toHaveClass("data-disabled:pointer-events-none", "data-disabled:opacity-50");
    fireEvent.click(disabled);
    expect(onDisabledDelete).not.toHaveBeenCalled();
    expect(item).toBeVisible();
    fireEvent.click(item);
    expect(onDelete).toHaveBeenCalledOnce();
    await waitFor(() => expect(trigger).toHaveAttribute("aria-expanded", "false"));
  });

  it("stages items into native NSMenu popup when Liquid Glass native menu source is active and dispatches the chosen action", async () => {
    const onRename = vi.fn();
    const onPin = vi.fn();
    const onCopyCmd = vi.fn();
    const popup = vi.fn(async (request: UiNativeActionMenuRequest) => {
      const rename = request.items.find((entry) => entry.label === "重命名");
      return rename?.id ?? null;
    });
    setUiDefaultNativeActionMenuSource({
      isActive: () => true,
      popup,
    });

    render(
      <DropdownMenu>
        <DropdownMenuTrigger>更多操作</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={onRename}>
            <svg viewBox="0 0 24 24" aria-hidden="true" />
            重命名
            <DropdownMenuShortcut>R</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuCheckboxItem checked onCheckedChange={onPin}>
            固定到顶部
          </DropdownMenuCheckboxItem>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>在终端中继续</DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <DropdownMenuItem onClick={onCopyCmd}>复制恢复命令</DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </DropdownMenuContent>
      </DropdownMenu>,
    );

    const trigger = screen.getByRole("button", { name: "更多操作" });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(trigger);

    await waitFor(() => expect(popup).toHaveBeenCalledOnce());
    expect(screen.queryByRole("menu")).toBeNull();
    const payload = popup.mock.calls[0][0];
    expect(payload.items).toMatchObject([
      { type: "normal", label: "重命名", enabled: true, accelerator: "R" },
      { type: "separator" },
      { type: "checkbox", label: "固定到顶部", enabled: true, checked: true },
      {
        type: "submenu",
        label: "在终端中继续",
        enabled: true,
        submenu: [{ type: "normal", label: "复制恢复命令", enabled: true }],
      },
    ]);
    await waitFor(() => expect(onRename).toHaveBeenCalledOnce());
    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });

  it("keeps rich pickers in-DOM with intact aria-expanded semantics when nativeMenu={false} or on Paired Web surface (F4)", async () => {
    const popup = vi.fn(async () => null);
    setUiDefaultNativeActionMenuSource({
      isActive: () => true,
      popup,
    });

    const view = render(
      <DropdownMenu nativeMenu={false}>
        <DropdownMenuTrigger>Agent: Codex</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem>Devin</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>,
    );

    const pickerTrigger = screen.getByRole("button", { name: "Agent: Codex" });
    expect(pickerTrigger).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(pickerTrigger);
    expect(pickerTrigger).toHaveAttribute("aria-expanded", "true");
    const devinItem = await screen.findByRole("menuitem", { name: "Devin" });
    expect(devinItem).toBeVisible();
    fireEvent.keyDown(devinItem, { key: "Escape" });
    await waitFor(() => expect(pickerTrigger).toHaveAttribute("aria-expanded", "false"));
    expect(popup).not.toHaveBeenCalled();

    view.unmount();
    render(
      <UiProvider surface="web">
        <DropdownMenu>
          <DropdownMenuTrigger>Web 菜单</DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem>归档对话</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </UiProvider>,
    );

    const webTrigger = screen.getByRole("button", { name: "Web 菜单" });
    expect(webTrigger).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(webTrigger);
    expect(webTrigger).toHaveAttribute("aria-expanded", "true");
    expect(await screen.findByRole("menuitem", { name: "归档对话" })).toBeVisible();
    expect(popup).not.toHaveBeenCalled();
  });

  it("uses virtual clock + controllable promises for 120ms aria-busy wait, never re-pops on late updates, and preserves the first selection (S5 + F2)", async () => {
    vi.useFakeTimers();
    const firstPopup = deferred<string | null>();
    const secondPopup = deferred<string | null>();
    let popupCount = 0;
    const popup = vi.fn<UiNativeActionMenuSource["popup"]>((_req) => {
      popupCount += 1;
      return popupCount === 1 ? firstPopup.promise : secondPopup.promise;
    });
    setUiDefaultNativeActionMenuSource({
      isActive: () => true,
      popup,
    });

    const onPin = vi.fn();
    const controls = {
      setBusy: (_busy: boolean) => {},
      rerender: () => {},
    };

    function DynamicMenu() {
      const [open, setOpen] = useState(false);
      const [busy, setBusy] = useState(true);
      const [tick, setTick] = useState(0);
      useLayoutEffect(() => {
        controls.setBusy = setBusy;
        controls.rerender = () => setTick((c) => c + 1);
      });
      return (
        <DropdownMenu
          open={open}
          onOpenChange={(next) => {
            // Fresh inline callback every render, reproducing SessionRowMenu.
            void tick;
            setOpen(next);
          }}
        >
          <DropdownMenuTrigger>会话菜单</DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem onClick={onPin}>置顶会话</DropdownMenuItem>
            <DropdownMenuItem aria-busy={busy || undefined}>删除会话</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      );
    }

    const view = render(<DynamicMenu />);

    // 1) Early completion before 120ms enables the item in a single popup.
    fireEvent.click(screen.getByRole("button", { name: "会话菜单" }));
    await act(async () => {
      vi.advanceTimersByTime(40);
      controls.setBusy(false);
      await Promise.resolve();
    });
    expect(popup).toHaveBeenCalledTimes(1);
    expect(popup.mock.calls[0]![0].items).toMatchObject([
      { label: "置顶会话", enabled: true },
      { label: "删除会话", enabled: true },
    ]);
    await act(async () => {
      firstPopup.resolve(null);
      await Promise.resolve();
    });
    view.unmount();

    // 2) Timeout at 120ms + multiple re-renders while open + late arrival at 650ms:
    //    only ONE popup occurs and selecting Pin from that first popup dispatches immediately (F2).
    render(<DynamicMenu />);
    fireEvent.click(screen.getByRole("button", { name: "会话菜单" }));
    await act(async () => {
      vi.advanceTimersByTime(120);
      await Promise.resolve();
    });
    expect(popup).toHaveBeenCalledTimes(2);
    const stagedFirst = popup.mock.calls[1]![0].items;
    expect(stagedFirst).toMatchObject([
      { label: "置顶会话", enabled: true },
      { label: "删除会话", enabled: false },
    ]);

    // Simulate skeleton flip at 300ms and capability arrival at 650ms while native menu is still open.
    await act(async () => {
      controls.rerender();
      vi.advanceTimersByTime(180);
      controls.rerender();
      vi.advanceTimersByTime(350);
      controls.setBusy(false);
      await Promise.resolve();
    });
    expect(popup).toHaveBeenCalledTimes(2);

    const pinId = stagedFirst.find((entry) => entry.label === "置顶会话")?.id ?? null;
    await act(async () => {
      secondPopup.resolve(pinId);
      await Promise.resolve();
    });
    expect(onPin).toHaveBeenCalledOnce();
    expect(popup).toHaveBeenCalledTimes(2);
  });

  it("disables capability-error items in native NSMenu and completes Retry in-place without dropping the session (F3)", async () => {
    const onRename = vi.fn();
    let reads = 0;
    const popup = vi.fn<UiNativeActionMenuSource["popup"]>(async (request) => {
      const retryItem = request.items.find((entry) => entry.label?.includes("重试"));
      if (retryItem) return retryItem.id ?? null;
      const renameItem = request.items.find((entry) => entry.label === "重命名");
      return renameItem?.id ?? null;
    });
    setUiDefaultNativeActionMenuSource({
      isActive: () => true,
      popup,
    });

    function ErrorRecoveryMenu() {
      const [open, setOpen] = useState(false);
      const [state, setState] = useState<"idle" | "loading" | "error" | "ready">("idle");
      const startRead = (succeed: boolean) => {
        reads += 1;
        setState("loading");
        Promise.resolve().then(() => {
          setState(succeed ? "ready" : "error");
        });
      };
      return (
        <DropdownMenu
          open={open}
          onOpenChange={(next) => {
            setOpen(next);
            if (next && state === "idle") startRead(false);
            if (!next) setState("idle");
          }}
        >
          <DropdownMenuTrigger>行菜单</DropdownMenuTrigger>
          <DropdownMenuContent>
            {state === "error" && (
              <DropdownMenuItem
                closeOnClick={false}
                data-menu-capability-retry="true"
                onClick={() => startRead(true)}
              >
                读取失败 · 重试
              </DropdownMenuItem>
            )}
            <DropdownMenuItem
              aria-busy={state === "loading" || undefined}
              data-capability-error={state === "error" || undefined}
              onClick={onRename}
            >
              重命名
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      );
    }

    render(<ErrorRecoveryMenu />);
    fireEvent.click(screen.getByRole("button", { name: "行菜单" }));

    await waitFor(() => expect(popup).toHaveBeenCalledTimes(2));
    // First popup (error state): Retry is enabled, Rename is disabled due to data-capability-error.
    expect(popup.mock.calls[0]![0].items).toMatchObject([
      { label: "读取失败 · 重试", enabled: true },
      { label: "重命名", enabled: false },
    ]);
    // Second popup (after clicking Retry): capability read #2 succeeded and Rename is now enabled.
    expect(reads).toBe(2);
    expect(popup.mock.calls[1]![0].items).toMatchObject([{ label: "重命名", enabled: true }]);
    await waitFor(() => expect(onRename).toHaveBeenCalledOnce());
  });

  it("shows in-place trigger spinner after 300ms during a 900ms explicit Retry while keeping initial 120ms snapshot non-blocking (F3b)", async () => {
    vi.useFakeTimers();
    const onRename = vi.fn();
    let retryResolver: (() => void) | undefined;
    const popup = vi.fn<UiNativeActionMenuSource["popup"]>(async (request) => {
      const retryItem = request.items.find((entry) => entry.label?.includes("重试"));
      if (retryItem) return retryItem.id ?? null;
      return request.items.find((entry) => entry.label === "重命名")?.id ?? null;
    });
    setUiDefaultNativeActionMenuSource({
      isActive: () => true,
      popup,
    });

    function SlowRetryMenu() {
      const [open, setOpen] = useState(false);
      const [state, setState] = useState<"error" | "loading" | "ready">("error");
      return (
        <DropdownMenu open={open} onOpenChange={setOpen}>
          <DropdownMenuTrigger>行菜单</DropdownMenuTrigger>
          <DropdownMenuContent>
            {state === "error" && (
              <DropdownMenuItem
                closeOnClick={false}
                data-menu-capability-retry="true"
                onClick={() => {
                  setState("loading");
                  new Promise<void>((resolve) => {
                    retryResolver = resolve;
                  }).then(() => setState("ready"));
                }}
              >
                读取失败 · 重试
              </DropdownMenuItem>
            )}
            <DropdownMenuItem
              aria-busy={state === "loading" || undefined}
              data-capability-error={state === "error" || undefined}
              onClick={onRename}
            >
              重命名
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      );
    }

    render(<SlowRetryMenu />);
    const trigger = screen.getByRole("button", { name: "行菜单" });
    fireEvent.click(trigger);

    // First popup opens immediately in error state and selects Retry.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(popup).toHaveBeenCalledTimes(1);
    expect(trigger).toHaveAttribute("aria-busy", "true");
    expect(trigger).toHaveAttribute("data-retrying", "");

    // Under 300ms (e.g. 200ms): remains visually quiet without flashing a spinner.
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(trigger.querySelector("[data-native-menu-retry-spinner]")).toBeNull();
    expect(popup).toHaveBeenCalledTimes(1);

    // Past 300ms (e.g. 310ms..900ms): displays in-place non-text spinner while keeping size and label.
    await act(async () => {
      vi.advanceTimersByTime(110);
    });
    expect(trigger.querySelector("[data-native-menu-retry-spinner]")).not.toBeNull();
    expect(popup).toHaveBeenCalledTimes(1);

    // Retry settles at 900ms: spinner clears and refreshed native NSMenu pops up with Rename enabled.
    await act(async () => {
      vi.advanceTimersByTime(590);
      retryResolver?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(popup).toHaveBeenCalledTimes(2);
    expect(popup.mock.calls[1]![0].items).toMatchObject([{ label: "重命名", enabled: true }]);
    expect(trigger.querySelector("[data-native-menu-retry-spinner]")).toBeNull();
    expect(onRename).toHaveBeenCalledOnce();
  });

  it("ignores stale popup completions across same-root close and reopen whether the earlier popup resolves before or after reopen (F2)", async () => {
    const firstPopup = deferred<string | null>();
    const secondPopup = deferred<string | null>();
    const thirdPopup = deferred<string | null>();
    const waiters = [firstPopup, secondPopup, thirdPopup];
    let idx = 0;
    const popup = vi.fn<UiNativeActionMenuSource["popup"]>(() => {
      const next = waiters[idx]!;
      idx += 1;
      return next.promise;
    });
    setUiDefaultNativeActionMenuSource({ isActive: () => true, popup });

    const onAction = vi.fn();
    let setControlledOpen!: (next: boolean) => void;
    const onOpenChange = vi.fn((next: boolean) => setControlledOpen(next));

    function SameRootMenu() {
      const [open, setOpen] = useState(false);
      setControlledOpen = setOpen;
      return (
        <DropdownMenu open={open} onOpenChange={onOpenChange}>
          <DropdownMenuTrigger>同根菜单</DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem onClick={onAction}>执行动作</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      );
    }

    render(<SameRootMenu />);
    const trigger = screen.getByRole("button", { name: "同根菜单" });

    // Open #1 -> externally close -> earlier popup #1 resolves BEFORE Open #2: zero action and zero extra close.
    fireEvent.click(trigger);
    await waitFor(() => expect(popup).toHaveBeenCalledTimes(1));
    const firstItemId = popup.mock.calls[0]![0].items[0]!.id ?? null;
    act(() => setControlledOpen(false));
    onOpenChange.mockClear();
    await act(async () => {
      firstPopup.resolve(firstItemId);
      await Promise.resolve();
    });
    expect(onAction).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();

    // Open #2 -> externally close & immediately Open #3 on the SAME root -> popup #2 resolves AFTER Open #3:
    // Open #3 must stay open (no premature close) and popup #3's selection must still fire once.
    fireEvent.click(trigger);
    await waitFor(() => expect(popup).toHaveBeenCalledTimes(2));
    const secondItemId = popup.mock.calls[1]![0].items[0]!.id ?? null;
    act(() => setControlledOpen(false));
    act(() => setControlledOpen(true));
    await waitFor(() => expect(popup).toHaveBeenCalledTimes(3));
    onOpenChange.mockClear();

    await act(async () => {
      secondPopup.resolve(secondItemId);
      await Promise.resolve();
    });
    expect(onAction).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(trigger).toHaveAttribute("aria-expanded", "true");

    const thirdItemId = popup.mock.calls[2]![0].items[0]!.id ?? null;
    await act(async () => {
      thirdPopup.resolve(thirdItemId);
      await Promise.resolve();
    });
    expect(onAction).toHaveBeenCalledOnce();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });

  it("preserves consecutive internal spaces in labels and tests item-count (64 vs 65) and label-length (240 vs 241) boundaries independently (S3b + S3t)", async () => {
    let lastItems: UiNativeActionMenuRequest["items"] = [];
    const popup = vi.fn<UiNativeActionMenuSource["popup"]>(async (request) => {
      lastItems = request.items;
      return request.items.at(-1)?.id ?? null;
    });
    setUiDefaultNativeActionMenuSource({
      isActive: () => true,
      popup,
    });

    // Case 1 (S3b + exact 64 item cap): 64 items stay on native NSMenu, distinct internal spaces "A  B" vs "A B" stay distinct, and item 64 runs.
    const onSelect64 = vi.fn();
    const exact64View = render(
      <DropdownMenu>
        <DropdownMenuTrigger>恰好64项</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem aria-label="Open workspace · A  B" title="Open workspace · A  B">
            <span>Open workspace · A B</span>
          </DropdownMenuItem>
          <DropdownMenuItem aria-label="Open workspace · A B" title="Open workspace · A B">
            <span>Open workspace · A B</span>
          </DropdownMenuItem>
          {Array.from({ length: 62 }, (_, idx) => (
            <DropdownMenuItem key={idx} onClick={idx === 61 ? onSelect64 : undefined}>
              {`工作区 ${idx + 3}`}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>,
    );
    fireEvent.click(screen.getByRole("button", { name: "恰好64项" }));
    await waitFor(() => expect(popup).toHaveBeenCalledTimes(1));
    expect(lastItems).toHaveLength(64);
    expect(lastItems[0]?.label).toBe("Open workspace · A  B");
    expect(lastItems[1]?.label).toBe("Open workspace · A B");
    expect(lastItems[0]?.label).not.toBe(lastItems[1]?.label);
    await waitFor(() => expect(onSelect64).toHaveBeenCalledOnce());
    exact64View.unmount();

    // Case 2 (S3t single item-count overflow): 65 short items (all labels < 20 chars) switch to DOM and item 65 runs.
    popup.mockClear();
    const onSelect65 = vi.fn();
    const over65View = render(
      <DropdownMenu>
        <DropdownMenuTrigger>超限65项</DropdownMenuTrigger>
        <DropdownMenuContent>
          {Array.from({ length: 65 }, (_, idx) => (
            <DropdownMenuItem key={idx} onClick={idx === 64 ? onSelect65 : undefined}>
              {`短名 ${idx + 1}`}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>,
    );
    fireEvent.click(screen.getByRole("button", { name: "超限65项" }));
    const item65 = await screen.findByRole("menuitem", { name: "短名 65" });
    expect(popup).not.toHaveBeenCalled();
    fireEvent.click(item65);
    expect(onSelect65).toHaveBeenCalledOnce();
    over65View.unmount();

    // Case 3 (S3b + exact 240-char label cap): 1 item of exactly 240 chars with two spaces stays on native NSMenu verbatim.
    popup.mockClear();
    const prefix = "Open workspace · "; // 17 chars
    const exact240Label = `${prefix}${"x".repeat(220)}  z`; // 17 + 220 + 3 = 240 chars
    expect(exact240Label).toHaveLength(240);
    const onSelect240 = vi.fn();
    const exact240View = render(
      <DropdownMenu>
        <DropdownMenuTrigger>恰好240字</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem aria-label={exact240Label} title={exact240Label} onClick={onSelect240}>
            <span className="truncate whitespace-pre">{exact240Label}</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>,
    );
    fireEvent.click(screen.getByRole("button", { name: "恰好240字" }));
    await waitFor(() => expect(popup).toHaveBeenCalledTimes(1));
    expect(lastItems[0]?.label).toBe(exact240Label);
    expect(lastItems[0]?.label).toHaveLength(240);
    await waitFor(() => expect(onSelect240).toHaveBeenCalledOnce());
    exact240View.unmount();

    // Case 4 (S3b + S3t single label-length overflow): 1 item of 241 chars with two spaces ("  z") does NOT collapse to 240; switches to DOM with full 241-char label accessible.
    popup.mockClear();
    const over241Label = `${prefix}${"x".repeat(221)}  z`; // 17 + 221 + 3 = 241 chars
    expect(over241Label).toHaveLength(241);
    const onSelect241 = vi.fn();
    const over241View = render(
      <DropdownMenu>
        <DropdownMenuTrigger>超限241字</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem aria-label={over241Label} title={over241Label} onClick={onSelect241}>
            <span className="truncate whitespace-pre">{over241Label}</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>,
    );
    fireEvent.click(screen.getByRole("button", { name: "超限241字" }));
    const menu241 = await screen.findByRole("menu");
    const item241 = menu241.querySelector<HTMLElement>('[role="menuitem"]')!;
    expect(item241).not.toBeNull();
    expect(popup).not.toHaveBeenCalled();
    expect(item241.getAttribute("aria-label")).toBe(over241Label);
    expect(item241.getAttribute("title")).toBe(over241Label);
    expect(item241.textContent).toBe(over241Label);
    fireEvent.click(item241);
    expect(onSelect241).toHaveBeenCalledOnce();
    over241View.unmount();
  });
});
