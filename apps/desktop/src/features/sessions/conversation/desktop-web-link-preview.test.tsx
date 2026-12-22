// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { deferred } from "@/test/deferred";
import type {
  WebLinkPreviewRequest,
  WebLinkPreviewState,
  WebLinkPreviewUpdate,
} from "../../../../electron/api";
import { DesktopWebLinkPreview } from "./desktop-web-link-preview";

const send = vi.hoisted(() =>
  vi.fn<(request: WebLinkPreviewRequest) => Promise<WebLinkPreviewState | undefined>>(),
);
let notify: (state: WebLinkPreviewUpdate) => void;

function latestOpen() {
  const open = send.mock.calls
    .map(([request]) => request)
    .reverse()
    .find((request) => request.kind === "open");
  if (!open) throw new Error("No preview was requested");
  return open;
}

vi.mock("@/core/desktop", () => ({
  desktopApi: () => ({
    shell: { webLinkPreview: send },
    events: {
      onWebLinkPreviewChanged(listener: typeof notify) {
        notify = listener;
        return () => undefined;
      },
    },
  }),
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  send.mockReset();
});

it("offers an explicit retry when opening the native preview never returns", () => {
  vi.useFakeTimers();
  send.mockImplementation(() => new Promise(() => {}));
  const address = "https://example.test/held";
  render(<DesktopWebLinkPreview locale="en-US" linkRequest={{ url: address, sequence: 1 }} />);
  expect(screen.getByText("Opening…")).toBeVisible();

  act(() => vi.advanceTimersByTime(16_000));
  expect(screen.queryByText("Opening…")).not.toBeInTheDocument();
  expect(screen.getByText("The preview took too long to load.")).toBeVisible();
  expect(send.mock.calls.filter(([request]) => request.kind !== "bounds")).toHaveLength(1);
  const first = latestOpen();
  const oldSnapshot = {
    requestId: first.requestId,
    revision: 2,
    url: address,
    loading: false,
    canGoBack: false,
    canGoForward: false,
  };
  act(() => notify(oldSnapshot));
  expect(screen.queryByTitle(address)).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(screen.getByText("Opening…")).toBeVisible();
  expect(send.mock.calls.filter(([request]) => request.kind === "open")).toHaveLength(2);
  const second = latestOpen();
  expect(second.requestId).not.toBe(first.requestId);
  expect(second.url).toBe(address);
  act(() => notify(oldSnapshot));
  expect(screen.getByText("Opening…")).toBeVisible();
  act(() => notify({ ...oldSnapshot, requestId: second.requestId }));
  expect(screen.getByTitle(address)).toBeVisible();
});

it("retries the failing in-preview address and ignores an opening reply older than the failure", async () => {
  const reply = deferred<WebLinkPreviewState>();
  send.mockImplementation((request) =>
    request.kind === "open" ? reply.promise : Promise.resolve(undefined),
  );
  const original = "https://example.test/original";
  const destination = "https://example.test/destination";
  const onClose = vi.fn();
  render(
    <DesktopWebLinkPreview
      locale="en-US"
      linkRequest={{ url: original, sequence: 1 }}
      onClose={onClose}
    />,
  );
  const first = latestOpen();
  const pending = {
    requestId: first.requestId,
    revision: 1,
    loading: true,
    canGoBack: false,
    canGoForward: false,
  };
  act(() =>
    notify({
      ...pending,
      revision: 2,
      loading: false,
      failure: "load-failed",
      retryUrl: destination,
    }),
  );
  expect(screen.getByText("The page failed to load.")).toBeVisible();
  await act(async () => reply.resolve(pending));
  expect(screen.getByText("The page failed to load.")).toBeVisible();
  expect(send.mock.calls.filter(([request]) => request.kind !== "bounds")).toEqual([[first]]);

  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  const retry = latestOpen();
  expect(retry.url).toBe(destination);
  expect(retry.requestId).not.toBe(first.requestId);
  act(() => notify({ requestId: first.requestId, closed: true }));
  expect(onClose).not.toHaveBeenCalled();
  expect(screen.getByText("Opening…")).toBeVisible();
  act(() =>
    notify({ ...pending, requestId: retry.requestId, loading: false, failure: "address-blocked" }),
  );
  expect(screen.getByText("This address can’t be opened in the preview.")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
});

it("uses a settled open reply when no notification arrives", async () => {
  const address = "https://example.test/preview";
  send.mockImplementation(async (request) => {
    if (request.kind === "open")
      return {
        requestId: request.requestId,
        revision: 1,
        url: address,
        loading: false,
        canGoBack: false,
        canGoForward: false,
      };
  });
  render(<DesktopWebLinkPreview locale="en-US" linkRequest={{ url: address, sequence: 1 }} />);
  expect(await screen.findByTitle(address)).toBeVisible();
  expect(screen.queryByText("Opening…")).not.toBeInTheDocument();
});

it("acknowledges only the painted address and hides the native view while a toast overlaps", async () => {
  const address = "https://example.test/preview";
  const bounds = { x: 1100, y: 90, width: 360, height: 600 };
  send.mockResolvedValue(undefined);
  vi.stubGlobal("innerWidth", 1600);
  vi.stubGlobal("innerHeight", 900);
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrameId = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(++nextFrameId, callback);
    return nextFrameId;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  const paint = () => {
    for (const [id, callback] of [...frames]) {
      frames.delete(id);
      callback(0);
    }
  };

  const { container } = render(
    <DesktopWebLinkPreview locale="en-US" linkRequest={{ url: address, sequence: 1 }} />,
  );
  const viewport = screen.getByRole("region", { name: "Web preview" });
  vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue(
    new DOMRect(bounds.x, bounds.y, bounds.width, bounds.height),
  );
  const { requestId } = latestOpen();
  const commit = { requestId, url: address, canGoBack: false, canGoForward: false };

  act(() => notify({ ...commit, revision: 1, loading: true }));
  paint();
  expect(send).toHaveBeenCalledWith({ kind: "open", requestId, url: address });
  expect(send).toHaveBeenLastCalledWith(
    expect.objectContaining({ kind: "bounds", requestId, bounds: null, url: undefined }),
  );
  expect(screen.queryByTitle(address)).not.toBeInTheDocument();

  act(() => notify({ ...commit, revision: 2, loading: false }));
  expect(screen.getByTitle(address)).toBeInTheDocument();
  paint();
  const shown = { kind: "bounds", requestId, bounds, url: address, revision: 2 };
  expect(send).toHaveBeenLastCalledWith(shown);

  const toast = document.createElement("li");
  toast.setAttribute("data-sonner-toast", "");
  let toastRect = new DOMRect(10, 100, 356, 40);
  vi.spyOn(toast, "getBoundingClientRect").mockImplementation(() => toastRect);
  const callsBeforeToast = send.mock.calls.length;
  await act(async () => {
    container.append(toast);
  });
  paint();
  expect(send).toHaveBeenCalledTimes(callsBeforeToast);

  const animation = { playState: "running" };
  Object.defineProperty(toast, "getAnimations", { value: () => [animation] });
  toast.dispatchEvent(new Event("transitionrun", { bubbles: true }));
  paint();
  expect(send).toHaveBeenLastCalledWith(shown);
  toastRect = new DOMRect(1120, 100, 356, 40);
  paint();
  animation.playState = "finished";
  expect(send).toHaveBeenLastCalledWith({ ...shown, bounds: null });
  expect(screen.getByTitle(address)).toBeInTheDocument();

  await act(async () => {
    toast.setAttribute("data-visible", "false");
  });
  paint();
  expect(send).toHaveBeenLastCalledWith(shown);

  await act(async () => {
    toast.setAttribute("data-visible", "true");
  });
  paint();
  expect(send).toHaveBeenLastCalledWith({ ...shown, bounds: null });

  await act(async () => toast.remove());
  paint();
  expect(send).toHaveBeenLastCalledWith(shown);
});
