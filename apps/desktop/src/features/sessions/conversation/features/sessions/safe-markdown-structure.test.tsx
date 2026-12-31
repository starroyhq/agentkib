// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { ArtifactWorkspace, SafeMarkdown, SessionPlatformProvider } from "@agentkib/session-ui";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useDesktopSessionPlatform } from "../../session-platform";

afterEach(cleanup);

const transcript = [
  "# Transcript",
  "A normal **Markdown** message.",
  '<img src="./sample.png" alt="HTML image">',
  '<iframe title="Document example"></iframe>',
  "<style></style>",
  '<script type="application/json">{"sample":true}</script>',
  '<base href="/examples/">',
  "<form><label>Example <input name=sample></label></form>",
  "![Markdown image](./sample.png)",
  "![Remote image](https://example.test/image.png)",
  '```html\n<img alt="Code example">\n```',
].join("\n\n");

it.each([false, true])(
  "keeps active elements out of transcript Markdown (literal: %s)",
  (literal) => {
    const { container } = render(<SafeMarkdown text={transcript} literal={literal} />);
    expect(container.querySelectorAll("img, iframe, style, script, base, form")).toHaveLength(0);
    expect(screen.getByRole("heading", { name: "Transcript" })).toBeVisible();
    const image = screen.getByText("Markdown image", { exact: true });
    expect(image).toHaveAttribute("data-local-path", "./sample.png");
    expect(image).toBeVisible();
    expect(screen.getByRole("img", { name: "Remote image" })).toHaveTextContent("Remote image");
    expect(container.querySelector("pre code")).toHaveTextContent('<img alt="Code example">');
  },
);

it("routes right-click link context menus through native NSMenu when Liquid Glass is active", async () => {
  const popupActionMenu = vi.fn(async () => "external");
  const openWeb = vi.fn(() => true);

  function Harness() {
    const base = useDesktopSessionPlatform({} as never);
    const platform = {
      ...base,
      desktop: {
        ...base.desktop,
        isMacOS: true,
        popupActionMenu,
      },
    };
    return (
      <SessionPlatformProvider platform={platform as typeof base}>
        <ArtifactWorkspace browser={null} onOpenWeb={openWeb} canPreviewWeb>
          <SafeMarkdown text="Visit [Docs](https://example.test/docs)" locale="zh-CN" />
        </ArtifactWorkspace>
      </SessionPlatformProvider>
    );
  }

  render(<Harness />);

  const link = screen.getByRole("link", { name: "Docs" });
  fireEvent.contextMenu(link, { clientX: 140, clientY: 96 });

  await waitFor(() => expect(popupActionMenu).toHaveBeenCalledOnce());
  expect(screen.queryByRole("menu")).toBeNull();
  expect(popupActionMenu.mock.calls[0]).toMatchObject([
    {
      x: 140,
      y: 96,
      items: [
        { id: "panel", symbol: "sidebar.right" },
        { id: "external", symbol: "arrow.up.right.square" },
      ],
    },
  ]);
  await waitFor(() =>
    expect(openWeb).toHaveBeenCalledExactlyOnceWith(
      new URL("https://example.test/docs"),
      "external",
    ),
  );
});
