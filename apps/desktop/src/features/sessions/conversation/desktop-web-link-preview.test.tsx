// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { WebLinkPreviewRequest, WebLinkPreviewState } from "../../../../electron/api";
import { DesktopWebLinkPreview } from "./desktop-web-link-preview";

const send = vi.hoisted(() => vi.fn<(request: WebLinkPreviewRequest) => Promise<void>>());
let notify: (state?: WebLinkPreviewState) => void;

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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  send.mockReset();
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
  const commit = { url: address, failed: false, canGoBack: false, canGoForward: false };

  act(() => notify({ ...commit, loading: true }));
  paint();
  expect(send).toHaveBeenCalledWith({ kind: "open", url: address });
  expect(send).toHaveBeenLastCalledWith({ kind: "bounds", bounds: null, url: undefined });
  expect(screen.queryByTitle(address)).not.toBeInTheDocument();

  act(() => notify({ ...commit, loading: false }));
  expect(screen.getByTitle(address)).toBeInTheDocument();
  paint();
  const shown = { kind: "bounds", bounds, url: address };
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
  expect(send).toHaveBeenLastCalledWith({ kind: "bounds", bounds: null, url: address });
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
  expect(send).toHaveBeenLastCalledWith({ kind: "bounds", bounds: null, url: address });

  await act(async () => toast.remove());
  paint();
  expect(send).toHaveBeenLastCalledWith(shown);
});
