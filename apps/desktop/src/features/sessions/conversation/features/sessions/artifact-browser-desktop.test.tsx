// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRef, type ReactNode } from "react";
import {
  setUiDefaultNativeActionMenuSource,
  type UiNativeActionMenuRequest,
  type UiNativeActionMenuSource,
} from "@agentkib/ui/config";
import type { ArtifactEntry } from "@agentkib/web-client";
import {
  ArtifactWorkspace,
  SessionArtifactBrowser,
  SessionDetail,
  SessionPlatformProvider,
  type SessionArtifactBrowserProps,
} from "@agentkib/session-ui";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { useDesktopSessionPlatform } from "../../session-platform";

const conversationCss = readFileSync(resolve(__dirname, "../../conversation.css"), "utf8");

const artifactAction = vi.fn().mockResolvedValue(undefined);

const makeEntry = (
  id: string,
  previewKind: ArtifactEntry["previewKind"],
  name: string,
  mime = "text/plain; charset=utf-8",
): ArtifactEntry => ({
  id,
  name,
  kind: "file",
  mime,
  size: 4200,
  modifiedAt: "2026-12-09T00:00:00Z",
  revision: `rev-${id}`,
  previewKind,
});

function DesktopHarness({
  session,
  liquidGlassActive = false,
  children,
}: {
  session: SessionArtifactBrowserProps["session"];
  liquidGlassActive?: boolean;
  children: ReactNode;
}) {
  const platform = useDesktopSessionPlatform(session.client);
  const patched = {
    ...platform,
    desktop:
      platform.kind === "desktop"
        ? { ...platform.desktop, isMacOS: true, liquidGlassActive, artifactAction }
        : undefined,
  };
  return (
    <SessionPlatformProvider platform={patched as typeof platform}>
      {children}
    </SessionPlatformProvider>
  );
}

describe("Desktop right panel (files & artifacts)", () => {
  beforeEach(() => {
    artifactAction.mockReset().mockResolvedValue(undefined);
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        matches: query === "(min-width: 1280px)",
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    );
  });

  afterEach(() => {
    setUiDefaultNativeActionMenuSource(null);
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("exposes shared .aui-markdown typography outside .agentkib-conversation for portaled sheets", () => {
    expect(conversationCss).toMatch(/^\s*\.aui-markdown\s*\{/m);
    expect(conversationCss).toMatch(/^\s*\.aui-markdown h1\s*\{/m);
  });

  it("hides Prepare download and raw MIME on Desktop, gates Open by capability/root, shows Finder reveal, and renders widen toggle when docked", async () => {
    const md = makeEntry("md-1", "text", "release.md", "text/plain; charset=utf-8");
    const png = makeEntry("img-1", "image", "diagram.png", "image/png");
    const request = vi.fn(async (path: string) => {
      if (path === "files/workspaces") {
        return {
          workspaces: [
            { id: "ws-main", name: "MainRepo" },
            { id: "ws-extra", name: "ExtraRepo" },
          ],
        };
      }
      if (path.startsWith("artifacts?")) return { artifacts: [md, png] };
      if (path.startsWith("files/list?workspaceId=ws-extra")) {
        return { directoryId: "extra-root", entries: [png] };
      }
      if (path.startsWith("files/text?")) {
        return { text: "# Release\n\n```bash\necho ok\n```" };
      }
      if (path === "artifact-tickets") {
        return {
          url: "https://preview.example/p/img/diagram.png",
          expiresAt: Date.now() + 60_000,
          revision: png.revision,
          kind: "image",
        };
      }
      throw new Error(`unexpected ${path}`);
    });

    const session = {
      client: { request },
      access: { device: { files: true } },
      current: { id: "s-1", workspace_id: "ws-main" },
      selected: "s-1",
      locale: "zh-CN",
    } as unknown as SessionArtifactBrowserProps["session"];

    const { container } = render(
      <DesktopHarness session={session}>
        <ArtifactWorkspace
          browser={<SessionArtifactBrowser session={session} open showTrigger={false} />}
        >
          <div>Main thread</div>
        </ArtifactWorkspace>
      </DesktopHarness>,
    );

    // Docked mode bar includes widen toggle and close button, no visible title header.
    await screen.findByRole("button", { name: "release.md" });
    expect(screen.getByRole("button", { name: "加宽面板" })).toBeVisible();
    expect(screen.getByRole("button", { name: "关闭文件面板" })).toBeVisible();

    // Open Markdown file: Finder reveal visible, Open hidden (.md not allowlisted), no download action or raw MIME.
    fireEvent.click(screen.getByRole("button", { name: "release.md" }));
    expect(await screen.findByRole("heading", { name: "Release" })).toBeVisible();
    expect(container.querySelector(".aui-markdown")).not.toBeNull();
    expect(container.querySelector(".session-code-block")).not.toBeNull();
    expect(screen.getByText("Bash")).toBeVisible();
    expect(screen.getByRole("button", { name: "在访达中显示" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "打开" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "获取下载链接" })).not.toBeInTheDocument();
    expect(screen.queryByText(/text\/plain/)).not.toBeInTheDocument();

    const user = userEvent.setup();
    const handle = container.querySelector<HTMLElement>('[data-slot="resizable-handle"]');
    if (handle) {
      vi.spyOn(handle, "getBoundingClientRect").mockReturnValue(new DOMRect(900, 0, 4, 800));
    }
    await user.click(screen.getByRole("button", { name: "更多操作" }));
    const menu = await screen.findByRole("menu");
    expect(menu).toHaveAttribute("data-solid-action-menu");
    expect(screen.getByRole("menuitem", { name: "复制全文" })).toBeVisible();
    expect(screen.queryByRole("menuitem", { name: "下载文件" })).not.toBeInTheDocument();
    await user.keyboard("{Escape}");

    // Open allowlisted PNG in same workspace: both Open and Show in Finder visible.
    fireEvent.click(screen.getByRole("button", { name: "返回列表" }));
    fireEvent.click(await screen.findByRole("button", { name: "diagram.png" }));
    expect(await screen.findByRole("img", { name: "diagram.png" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "打开" }));
    expect(artifactAction).toHaveBeenCalledWith({
      sessionId: "s-1",
      artifactId: "img-1",
      action: "open",
      revision: "rev-img-1",
    });

    // Switch to another authorized root (ws-extra): cross-root Open and Show in Finder are hidden.
    fireEvent.click(screen.getByRole("tab", { name: "项目文件" }));
    await user.click(screen.getByRole("combobox", { name: "已授权目录" }));
    await user.click(await screen.findByRole("option", { name: "ExtraRepo" }));
    fireEvent.click(await screen.findByRole("button", { name: "diagram.png" }));
    expect(await screen.findByRole("img", { name: "diagram.png" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "打开" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "在访达中显示" })).not.toBeInTheDocument();
  });

  it("offsets narrow non-docked sheet below the Desktop window toolbar so the 44px mode bar is never covered", async () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
    );
    const request = vi.fn(async (path: string) => {
      if (path === "files/workspaces") return { workspaces: [{ id: "ws-main", name: "MainRepo" }] };
      if (path.startsWith("artifacts?")) return { artifacts: [] };
      throw new Error(`unexpected ${path}`);
    });
    const session = {
      client: { request },
      access: { device: { files: true } },
      current: { id: "s-1", workspace_id: "ws-main" },
      selected: "s-1",
      locale: "zh-CN",
    } as unknown as SessionArtifactBrowserProps["session"];

    render(
      <DesktopHarness session={session}>
        <ArtifactWorkspace
          browser={<SessionArtifactBrowser session={session} open showTrigger={false} />}
        >
          <div>Main thread</div>
        </ArtifactWorkspace>
      </DesktopHarness>,
    );

    const dialog = await screen.findByRole("dialog", { name: "文件与产物" });
    expect(dialog.className).toContain("top-[var(--window-toolbar-height,0px)]");
    expect(dialog.className).toContain("bottom-0");
  });

  it("mounts the transient dual-layer SVG droplet filter during both open and close 260ms transitions via SessionPlatform injection (S7 + F6)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const originalAnimate = HTMLElement.prototype.animate;
    HTMLElement.prototype.animate = vi.fn((_keyframes, options) => {
      const duration =
        typeof options === "object" && typeof options?.duration === "number"
          ? options.duration
          : 260;
      const anim = {
        playState: "running",
        currentTime: 0,
        effect: { setKeyframes: vi.fn() },
        onfinish: null as ((event: AnimationPlaybackEvent) => void) | null,
        pause: vi.fn(),
        play: vi.fn(),
        cancel: vi.fn(() => {
          anim.playState = "idle";
          clearTimeout(timer);
        }),
      };
      const timer = setTimeout(() => {
        anim.playState = "finished";
        anim.onfinish?.({} as AnimationPlaybackEvent);
      }, duration);
      return anim as unknown as Animation;
    });
    try {
      const request = vi.fn(async (path: string) => {
        if (path === "files/workspaces")
          return { workspaces: [{ id: "ws-main", name: "MainRepo" }] };
        if (path.startsWith("artifacts?")) return { artifacts: [] };
        throw new Error(`unexpected ${path}`);
      });
      const session = {
        client: { request },
        access: { device: { files: true } },
        current: { id: "s-1", workspace_id: "ws-main" },
        selected: "s-1",
        locale: "zh-CN",
      } as unknown as SessionArtifactBrowserProps["session"];

      const view = render(
        <DesktopHarness session={session} liquidGlassActive>
          <ArtifactWorkspace
            browser={<SessionArtifactBrowser session={session} open={false} showTrigger={false} />}
          >
            <div>Main thread</div>
          </ArtifactWorkspace>
        </DesktopHarness>,
      );

      // 1) Expand: mounts transient SVG droplet filter and unmounts after 260ms.
      view.rerender(
        <DesktopHarness session={session} liquidGlassActive>
          <ArtifactWorkspace
            browser={<SessionArtifactBrowser session={session} open showTrigger={false} />}
          >
            <div>Main thread</div>
          </ArtifactWorkspace>
        </DesktopHarness>,
      );

      const controls = view.container.querySelector("[data-artifact-mode-controls]");
      expect(controls).toHaveAttribute("data-droplet-morphing", "true");
      expect(view.container.querySelector("[data-droplet-backing]")).not.toBeNull();

      // An early opacity transitionend (~220ms) must NOT tear down the filter before transform completes.
      const widenBtn = screen.getByRole("button", { name: "加宽面板" });
      const earlyOpacityEvent = new Event("transitionend", { bubbles: true });
      Object.defineProperty(earlyOpacityEvent, "propertyName", { value: "opacity" });
      act(() => {
        widenBtn.dispatchEvent(earlyOpacityEvent);
      });
      expect(controls).toHaveAttribute("data-droplet-morphing", "true");

      await act(async () => {
        vi.advanceTimersByTime(310);
      });

      expect(controls).not.toHaveAttribute("data-droplet-morphing");
      expect(view.container.querySelector("[data-droplet-backing]")).toBeNull();

      // 2) Collapse: retains panel during exit slide and runs the reverse droplet merge filter (F6).
      view.rerender(
        <DesktopHarness session={session} liquidGlassActive>
          <ArtifactWorkspace
            browser={<SessionArtifactBrowser session={session} open={false} showTrigger={false} />}
          >
            <div>Main thread</div>
          </ArtifactWorkspace>
        </DesktopHarness>,
      );

      expect(controls).toHaveAttribute("data-droplet-morphing", "true");
      expect(view.container.querySelector("[data-droplet-backing]")).not.toBeNull();

      await act(async () => {
        vi.advanceTimersByTime(310);
      });

      expect(view.container.querySelector("[data-droplet-backing]")).toBeNull();
    } finally {
      HTMLElement.prototype.animate = originalAnimate;
      vi.useRealTimers();
    }
  });

  it("keeps the same ScrollToBottomButton DOM node connected throughout the 150ms fade-out and cuts immediately under prefers-reduced-motion (F7)", () => {
    vi.useFakeTimers();
    try {
      const viewportRef = createRef<HTMLElement>();

      const detailLabels = {
        user: "用户",
        assistant: "助手",
        system: "系统",
        thinking: "思考中",
        toolSummary: "工具",
        unknownTool: "工具",
        loading: "加载中",
        warnings: "提示",
        earlier: "更早消息",
      };

      const view = render(
        <SessionDetail
          layout="desktop"
          sessionId="s-scroll"
          locale="zh-CN"
          labels={detailLabels as never}
          jumpLabel="回到底部"
          viewportRef={viewportRef}
          history={{
            page: {
              events: [
                {
                  id: "e1",
                  turn_id: "t1",
                  kind: "agent-message",
                  content: "Hello",
                  created_at: "2026-12-30T00:00:00Z",
                } as never,
              ],
              warnings: [],
            },
          }}
          composer={<textarea aria-label="输入消息" />}
        />,
      );

      const viewport = view.container.querySelector<HTMLElement>(".reader-scroll")!;
      let scrollTop = 800;
      Object.defineProperty(viewport, "clientHeight", { configurable: true, get: () => 400 });
      Object.defineProperty(viewport, "scrollHeight", { configurable: true, get: () => 1200 });
      Object.defineProperty(viewport, "scrollTop", {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = value;
        },
      });
      act(() => {
        vi.advanceTimersByTime(32);
      });

      scrollTop = 200;
      fireEvent.scroll(viewport);
      const jumpBtn = screen.getByRole("button", { name: "回到底部" });
      const animateSpy = vi.fn();
      jumpBtn.animate = animateSpy;
      expect(jumpBtn).toHaveClass("rounded-full");
      expect(view.container.querySelector("[data-scroll-to-bottom-state]")).toHaveAttribute(
        "data-scroll-to-bottom-state",
        "open",
      );

      scrollTop = 800;
      fireEvent.scroll(viewport);
      expect(screen.queryByRole("button", { name: "回到底部" })).toBeNull();
      // F7: At 18ms into exit, the original button DOM node is still connected and animating out.
      act(() => {
        vi.advanceTimersByTime(18);
      });
      expect(jumpBtn.isConnected).toBe(true);
      expect(view.container.querySelector("[data-scroll-to-bottom-button]")).toBe(jumpBtn);
      expect(animateSpy).toHaveBeenCalledOnce();
      const exitingWrap = view.container.querySelector("[data-scroll-to-bottom-state]");
      expect(exitingWrap).toHaveAttribute("data-scroll-to-bottom-state", "exiting");
      expect(exitingWrap).toHaveAttribute("aria-hidden", "true");

      act(() => {
        vi.advanceTimersByTime(150);
      });
      expect(jumpBtn.isConnected).toBe(false);
      expect(view.container.querySelector("[data-scroll-to-bottom-state]")).toBeNull();

      // Under prefers-reduced-motion: reduce, exiting unmounts in 0ms without lingering.
      vi.stubGlobal(
        "matchMedia",
        vi.fn((query: string) => ({
          matches: query === "(prefers-reduced-motion: reduce)",
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        })),
      );
      scrollTop = 200;
      fireEvent.scroll(viewport);
      expect(screen.getByRole("button", { name: "回到底部" })).toBeInTheDocument();

      scrollTop = 800;
      fireEvent.scroll(viewport);
      expect(view.container.querySelector("[data-scroll-to-bottom-state]")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stages file metadata (size · UTF-8 · Markdown) as a disabled info row in native NSMenu on ArtifactFileHeader", async () => {
    let stagedItems: UiNativeActionMenuRequest["items"] = [];
    const popup = vi.fn<UiNativeActionMenuSource["popup"]>(async (req) => {
      stagedItems = req.items;
      return null;
    });
    setUiDefaultNativeActionMenuSource({ isActive: () => true, popup });

    const md = makeEntry("md-1", "text", "release.md", "text/plain; charset=utf-8");
    const request = vi.fn(async (path: string) => {
      if (path === "files/workspaces") return { workspaces: [{ id: "ws-main", name: "MainRepo" }] };
      if (path.startsWith("artifacts?")) return { artifacts: [md] };
      if (path.startsWith("files/text?")) return { text: "# Release notes" };
      throw new Error(`unexpected ${path}`);
    });
    const session = {
      client: { request },
      access: { device: { files: true } },
      current: { id: "s-1", workspace_id: "ws-main" },
      selected: "s-1",
      locale: "zh-CN",
    } as unknown as SessionArtifactBrowserProps["session"];

    render(
      <DesktopHarness session={session} liquidGlassActive>
        <ArtifactWorkspace
          browser={<SessionArtifactBrowser session={session} open showTrigger={false} />}
        >
          <div>Main thread</div>
        </ArtifactWorkspace>
      </DesktopHarness>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "release.md" }));
    await screen.findByRole("heading", { name: "Release notes" });
    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(popup).toHaveBeenCalledTimes(1);
    expect(stagedItems).toMatchObject([
      { type: "normal", label: "复制全文", enabled: true },
      { type: "separator" },
      {
        type: "normal",
        label: expect.stringMatching(/KB · UTF-8 · Markdown/),
        enabled: false,
      },
    ]);
  });
});
