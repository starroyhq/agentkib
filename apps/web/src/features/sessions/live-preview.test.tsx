import {
  act,
  cleanup,
  fireEvent,
  render as renderUi,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { StrictMode, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type LivePreviewTicket } from "@agentkib/web-client";
import {
  artifactCopy,
  LivePreviewFrame,
  livePreviewCopy,
  SessionArtifactBrowser,
  SessionPlatformProvider,
  type ArtifactBrowserControls,
  type SessionArtifactBrowserProps,
} from "@agentkib/session-ui";
import { LivePreview as WebLivePreview } from "@/features/conversation/web-live-preview";
import { webSessionPlatform } from "@/features/conversation/session-platform";

let session: {
  client: { request: ReturnType<typeof vi.fn> };
  access: {
    experimentalEnabled: boolean;
    device: { files: boolean; accessMode?: "full"; advancedControl?: boolean };
  };
  current: { workspace_id: string };
  selected: string;
  locale: string;
  page?: { events: { id: string; kind: string; content: string }[] };
  live?: { streamText?: string };
};
function ArtifactBrowser(controls: ArtifactBrowserControls) {
  return (
    <SessionArtifactBrowser
      session={session as unknown as SessionArtifactBrowserProps["session"]}
      {...controls}
    />
  );
}
function LivePreview(props: Pick<ComponentProps<typeof WebLivePreview>, "linkRequest">) {
  return (
    <WebLivePreview
      {...(session as unknown as SessionArtifactBrowserProps["session"])}
      {...props}
    />
  );
}
function Platform({ children }: { children: ReactNode }) {
  return (
    <SessionPlatformProvider platform={webSessionPlatform}>{children}</SessionPlatformProvider>
  );
}
function render(ui: ReactElement) {
  return renderUi(ui, { wrapper: Platform });
}
const copy = livePreviewCopy("en-US", "web");
let tickets = 0;
beforeEach(() => {
  tickets = 0;
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
  );
  session = {
    client: {
      request: vi.fn(async (path: string) => {
        if (path === "live-preview-tickets")
          return {
            url: `https://device.preview.example.net/live/${String(++tickets).repeat(32)}/app`,
            expiresAt: Date.now() + 60_000,
          };
        if (path === "files/workspaces") return { workspaces: [{ id: "w", name: "Project" }] };
        if (path.startsWith("artifacts?")) return { artifacts: [] };
        throw new Error(`unexpected ${path}`);
      }),
    },
    access: {
      experimentalEnabled: true,
      device: { files: true, accessMode: "full", advancedControl: true },
    },
    current: { workspace_id: "w" },
    selected: "s",
    locale: "en-US",
    page: {
      events: [{ id: "1", kind: "tool-summary", content: "VITE ready: http://localhost:5173/app" }],
    },
  };
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("the web preview in a browser", () => {
  it("asks the host for a ticket and frames only the preview origin", async () => {
    render(<LivePreview />);
    expect(screen.getByText(copy.intro)).toHaveTextContent(
      "Pages served on the computer running AgentKib",
    );
    fireEvent.click(screen.getByRole("button", { name: "localhost:5173/app" }));
    expect(screen.queryByText(copy.opening)).not.toBeInTheDocument();
    const frame = await screen.findByTitle(copy.frame);
    expect(session.client.request).toHaveBeenCalledExactlyOnceWith(
      "live-preview-tickets",
      { port: 5173, path: "/app", secure: false },
      expect.any(AbortSignal),
    );
    const url = `https://device.preview.example.net/live/${"1".repeat(32)}/app`;
    expect(frame).toHaveAttribute("src", url);
    expect(frame).toHaveAttribute(
      "sandbox",
      "allow-scripts allow-same-origin allow-forms allow-modals",
    );
    expect(frame).toHaveAttribute("referrerpolicy", "no-referrer");
    const tab = screen.getByRole("link", { name: copy.newTab });
    expect(tab).toHaveAttribute("href", url);
    expect(tab).toHaveAttribute("target", "_blank");
    expect(tab).toHaveAttribute("rel", "noreferrer");
    expect(screen.queryByText(/Changes may not show up here on their own/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: copy.reload })).not.toBeInTheDocument();
    fireEvent.error(frame);
    fireEvent.click(screen.getByRole("button", { name: copy.reload }));
    await waitFor(() =>
      expect(screen.getByTitle(copy.frame)).toHaveAttribute(
        "src",
        `https://device.preview.example.net/live/${"2".repeat(32)}/app`,
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: copy.back }));
    expect(screen.queryByTitle(copy.frame)).not.toBeInTheDocument();
  });
  it("adds a diagnostic only after the iframe has taken three seconds to load", () => {
    vi.useFakeTimers();
    renderUi(
      <LivePreviewFrame
        url="https://device.preview.example.net/live/test/"
        title={copy.frame}
        openingLabel={copy.opening}
        timeoutHint={copy.blank}
      />,
    );
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    act(() => vi.advanceTimersByTime(300));
    expect(screen.getByRole("status", { name: copy.opening })).not.toHaveTextContent(copy.opening);
    expect(screen.queryByText(copy.blank)).not.toBeInTheDocument();
    act(() => vi.advanceTimersByTime(2700));
    expect(screen.getByText(copy.blank)).toBeVisible();
    fireEvent.load(screen.getByTitle(copy.frame));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.queryByText(copy.blank)).not.toBeInTheDocument();
  });
  it("uses the host ticket for transcript loopback links and ignores an abandoned ticket", async () => {
    const answers: ((value: LivePreviewTicket) => void)[] = [];
    session.client.request.mockImplementation(
      () => new Promise((resolve) => answers.push(resolve)),
    );
    function ui(url: string, sequence: number) {
      return (
        <StrictMode>
          <Platform>
            <LivePreview linkRequest={{ url, sequence }} />
          </Platform>
        </StrictMode>
      );
    }
    const { rerender } = renderUi(ui("http://localhost:5173/app", 1));
    await waitFor(() =>
      expect(session.client.request).toHaveBeenCalledExactlyOnceWith(
        "live-preview-tickets",
        { port: 5173, path: "/app", secure: false },
        expect.any(AbortSignal),
      ),
    );
    const firstSignal = session.client.request.mock.calls[0]![2] as AbortSignal;
    const secondUrl = "https://127.0.0.1:8443/docs?view=full#section";
    rerender(ui(secondUrl, 2));
    await waitFor(() => expect(session.client.request).toHaveBeenCalledTimes(2));
    expect(session.client.request).toHaveBeenLastCalledWith(
      "live-preview-tickets",
      { port: 8443, path: "/docs?view=full#section", secure: true },
      expect.any(AbortSignal),
    );
    expect(firstSignal.aborted).toBe(true);
    const url = "https://device.preview.example.net/live/new/docs?view=full#section";
    answers[1]!({ url, expiresAt: 0 });
    expect(await screen.findByTitle(copy.frame)).toHaveAttribute("src", url);
    await act(async () => {
      answers[0]!({ url: "https://device.preview.example.net/live/old/app", expiresAt: 0 });
    });
    expect(screen.getByTitle(copy.frame)).toHaveAttribute("src", url);
    rerender(ui(secondUrl, 3));
    await waitFor(() => expect(session.client.request).toHaveBeenCalledTimes(3));
    expect(screen.queryByTitle(copy.frame)).not.toBeInTheDocument();
  });
  it("does not request a host ticket for a non-loopback URL", async () => {
    await act(async () => {
      render(<LivePreview linkRequest={{ url: "https://example.test:5173/app", sequence: 1 }} />);
    });
    expect(session.client.request).not.toHaveBeenCalled();
    expect(screen.queryByTitle(copy.frame)).not.toBeInTheDocument();
  });
  it("leaves the exact refused transcript address available for copying", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal(
      "navigator",
      Object.assign(Object.create(navigator), { clipboard: { writeText } }),
    );
    session.client.request.mockRejectedValueOnce(new ApiError(403, "live_preview_port_reserved"));
    const address = "https://127.0.0.1:8443/app";
    render(<LivePreview linkRequest={{ url: address, sequence: 1 }} />);
    expect(await screen.findByRole("alert")).toHaveTextContent(copy.reserved);
    expect(screen.getByRole("textbox", { name: copy.address })).toHaveValue(address);
    expect(screen.queryByRole("button", { name: copy.reload })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: copy.newTab })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: copy.copyAddress }));
    expect(await screen.findByRole("button", { name: copy.addressCopied })).toBeVisible();
    expect(writeText).toHaveBeenCalledExactlyOnceWith(address);
  });
  it.each([
    [
      new ApiError(409, "live_preview_unreachable"),
      "Nothing is answering on port 3000 on the computer running AgentKib.",
    ],
    [new ApiError(403, "live_preview_port_reserved"), copy.reserved],
    [new ApiError(403, "live_preview_port_blocked"), copy.blocked],
    [new ApiError(403, "permission_denied"), copy.denied],
    [new ApiError(503, "preview_unavailable"), copy.failed],
  ])("explains a refused ticket: %s", async (error, text) => {
    session.client.request.mockRejectedValueOnce(error);
    render(<LivePreview />);
    fireEvent.change(screen.getByLabelText(copy.address), {
      target: { value: "https://127.0.0.1:3000/x" },
    });
    fireEvent.click(screen.getByRole("button", { name: copy.open }));
    expect(await screen.findByRole("alert")).toHaveTextContent(text);
    expect(session.client.request).toHaveBeenCalledWith(
      "live-preview-tickets",
      { port: 3000, path: "/x", secure: true },
      expect.any(AbortSignal),
    );
    expect(screen.queryByTitle(copy.frame)).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: copy.newTab })).not.toBeInTheDocument();
  });
  it("shows the page asked for last when an earlier ticket or failure arrives late", async () => {
    session.page!.events.push({ id: "2", kind: "tool-summary", content: "http://localhost:3000/" });
    const answers: { resolve: (value: unknown) => void; reject: (error: unknown) => void }[] = [];
    // This client answers even after its request was abandoned.
    session.client.request.mockImplementation(
      () => new Promise((resolve, reject) => answers.push({ resolve, reject })),
    );
    render(<LivePreview />);
    for (const name of ["localhost:5173/app", "localhost:3000/"]) {
      fireEvent.click(screen.getByRole("button", { name }));
      fireEvent.click(screen.getByRole("button", { name: copy.back }));
    }
    fireEvent.click(screen.getByRole("button", { name: "localhost:3000/" }));
    expect(answers).toHaveLength(3);
    answers[0]!.resolve({ url: "https://device.preview.example.net/live/old/app", expiresAt: 0 });
    answers[1]!.reject(new ApiError(409, "live_preview_unreachable"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByTitle(copy.frame)).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText(copy.opening)).not.toBeInTheDocument();
    answers[2]!.resolve({ url: "https://device.preview.example.net/live/new/", expiresAt: 0 });
    expect(await screen.findByTitle(copy.frame)).toHaveAttribute(
      "src",
      "https://device.preview.example.net/live/new/",
    );
    expect(screen.getByTitle("http://localhost:3000/")).toHaveTextContent("localhost:3000/");
  });
  it("is a files panel tab only for a browser with full control", async () => {
    const files = artifactCopy("en-US", "web");
    const { unmount } = render(<ArtifactBrowser open showTrigger={false} />);
    const tabs = await screen.findByRole("tablist", { name: files.views });
    expect(
      within(tabs)
        .getAllByRole("tab")
        .map((tab) => tab.textContent),
    ).toEqual([files.artifactsShort, files.filesShort, files.diffShort, files.previewShort]);
    fireEvent.click(within(tabs).getByRole("tab", { name: files.preview }));
    expect(await screen.findByRole("button", { name: "localhost:5173/app" })).toBeVisible();
    unmount();
    session.access.device = { files: true };
    render(<ArtifactBrowser open showTrigger={false} />);
    const limited = await screen.findByRole("tablist", { name: files.views });
    expect(within(limited).getAllByRole("tab")).toHaveLength(3);
    expect(screen.queryByText(copy.intro)).not.toBeInTheDocument();
  });
});
