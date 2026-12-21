// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import type { ArtifactEntry } from "@agentkib/web-client";
import {
  ArtifactWorkspace,
  SessionArtifactBrowser,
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
  children,
}: {
  session: SessionArtifactBrowserProps["session"];
  children: ReactNode;
}) {
  const platform = useDesktopSessionPlatform(session.client);
  const patched = {
    ...platform,
    desktop:
      platform.kind === "desktop"
        ? { ...platform.desktop, isMacOS: true, artifactAction }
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
});
