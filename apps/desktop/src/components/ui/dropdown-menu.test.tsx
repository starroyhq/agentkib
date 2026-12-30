// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  UiProvider,
  setUiDefaultNativeActionMenuSource,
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

describe("DropdownMenu destructive roles", () => {
  afterEach(() => {
    setUiDefaultNativeActionMenuSource(null);
    cleanup();
  });

  it("separates text and icon roles while retaining disabled behavior", async () => {
    const onDelete = vi.fn();
    const onDisabledDelete = vi.fn();
    render(
      <DropdownMenu defaultOpen>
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
  });

  it("stages items into native NSMenu popup when Liquid Glass native menu source is active and dispatches the chosen action", async () => {
    const onRename = vi.fn();
    const onPin = vi.fn();
    const onCopyCmd = vi.fn();
    const popup = vi.fn(async (request) => {
      const rename = request.items.find((entry: { label?: string }) => entry.label === "重命名");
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

    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));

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
  });

  it("keeps rich pickers in-DOM when nativeMenu={false} or on Paired Web surface", async () => {
    const popup = vi.fn(async () => null);
    setUiDefaultNativeActionMenuSource({
      isActive: () => true,
      popup,
    });

    const view = render(
      <DropdownMenu defaultOpen nativeMenu={false}>
        <DropdownMenuTrigger>选择模型</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem>Claude Opus</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>,
    );

    expect(await screen.findByRole("menuitem", { name: "Claude Opus" })).toBeVisible();
    expect(popup).not.toHaveBeenCalled();

    view.unmount();
    render(
      <UiProvider surface="web">
        <DropdownMenu defaultOpen>
          <DropdownMenuTrigger>Web 菜单</DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem>归档对话</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </UiProvider>,
    );

    expect(await screen.findByRole("menuitem", { name: "归档对话" })).toBeVisible();
    expect(popup).not.toHaveBeenCalled();
  });

  it("waits up to 120ms for aria-busy items and snapshots unconfirmed items as disabled past the budget", async () => {
    const popup = vi.fn<UiNativeActionMenuSource["popup"]>(async () => null);
    setUiDefaultNativeActionMenuSource({
      isActive: () => true,
      popup,
    });

    function BusyMenu({ settleAfterMs }: { settleAfterMs?: number }) {
      const [busy, setBusy] = useState(true);
      return (
        <DropdownMenu
          onOpenChange={(open) => {
            if (open && settleAfterMs !== undefined) {
              window.setTimeout(() => setBusy(false), settleAfterMs);
            }
          }}
        >
          <DropdownMenuTrigger>会话菜单</DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem aria-busy={busy || undefined}>删除会话</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      );
    }

    const fast = render(<BusyMenu settleAfterMs={25} />);
    fireEvent.click(screen.getByRole("button", { name: "会话菜单" }));
    await waitFor(() => expect(popup).toHaveBeenCalledTimes(1));
    expect(popup.mock.calls[0][0].items).toMatchObject([{ label: "删除会话", enabled: true }]);
    fast.unmount();

    render(<BusyMenu />);
    fireEvent.click(screen.getByRole("button", { name: "会话菜单" }));
    await waitFor(() => expect(popup).toHaveBeenCalledTimes(2), { timeout: 600 });
    expect(popup.mock.calls[1][0].items).toMatchObject([{ label: "删除会话", enabled: false }]);
  });
});
