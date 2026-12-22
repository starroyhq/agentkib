import { EventEmitter } from "node:events";
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WebLinkPreviewRequest, WebLinkPreviewState } from "../api";

vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  const events = new EventEmitter();
  const previewSession = {
    on: vi.fn(events.on.bind(events)),
    emit: events.emit.bind(events),
    removeAllListeners: () => events.removeAllListeners(),
    webRequest: { onBeforeRequest: vi.fn(), onHeadersReceived: vi.fn() },
  };
  const views: FakeView[] = [];
  class FakeView {
    readonly webContents = Object.assign(new EventEmitter(), {
      loadURL: vi.fn(async () => {}),
      reload: vi.fn(),
      close: vi.fn(),
      isDestroyed: vi.fn(() => false),
      isLoadingMainFrame: vi.fn(() => false),
      getURL: vi.fn(),
      setWindowOpenHandler: vi.fn(),
      executeJavaScriptInIsolatedWorld: vi.fn(async () => {}),
      focus: vi.fn(),
      navigationHistory: {
        canGoBack: vi.fn(() => false),
        canGoForward: vi.fn(() => false),
        getActiveIndex: vi.fn(() => 1),
        getEntryAtIndex: vi.fn(),
        goToIndex: vi.fn(),
      },
    });
    setBounds = vi.fn();
    setVisible = vi.fn();
    getVisible = vi.fn(() => this.setVisible.mock.lastCall?.[0] === true);
    constructor(readonly options: unknown) {
      views.push(this);
    }
  }
  return {
    session: { fromPartition: vi.fn(() => previewSession) },
    WebContentsView: FakeView,
    views,
    previewSession,
  };
});

import { allowedWebLink, DesktopWebLinkPreview } from "./web-link-preview";

const fakes = await vi.importMock<typeof import("electron")>("electron");
const native = fakes as unknown as {
  session: { fromPartition: ReturnType<typeof vi.fn> };
  views: {
    options: unknown;
    webContents: EventEmitter &
      Record<string, ReturnType<typeof vi.fn>> & {
        navigationHistory: Record<string, ReturnType<typeof vi.fn>>;
      };
    setBounds: ReturnType<typeof vi.fn>;
    setVisible: ReturnType<typeof vi.fn>;
  }[];
  previewSession: {
    webRequest: {
      onBeforeRequest: ReturnType<typeof vi.fn>;
      onHeadersReceived: ReturnType<typeof vi.fn>;
    };
    emit: EventEmitter["emit"];
    removeAllListeners(): void;
  };
};

function fixture() {
  const frame = {};
  const webContents = Object.assign(new EventEmitter(), {
    mainFrame: frame,
    getZoomFactor: vi.fn(() => 1.25),
    isDestroyed: vi.fn(() => false),
    send: vi.fn(),
    focus: vi.fn(),
  });
  const contentView = { addChildView: vi.fn(), removeChildView: vi.fn() };
  const window = Object.assign(new EventEmitter(), {
    webContents,
    contentView,
    isDestroyed: vi.fn(() => false),
    getContentSize: vi.fn(() => [900, 700]),
  });
  const owner = window as unknown as BrowserWindow;
  const preview = new DesktopWebLinkPreview(() => [43219]);
  const handle = vi.fn();
  preview.register(handle, () => owner);
  const dispatch = handle.mock.lastCall?.[1] as (
    event: Pick<IpcMainInvokeEvent, "sender" | "senderFrame">,
    input: unknown,
  ) => unknown;
  let nextRequestId = 0;
  const open = (url: string) =>
    preview.request(owner, { kind: "open", url, requestId: String(++nextRequestId) });
  const snapshot = () => webContents.send.mock.lastCall?.[1] as WebLinkPreviewState;
  const request = (
    input:
      | Omit<Extract<WebLinkPreviewRequest, { kind: "bounds" }>, "requestId">
      | { kind: "close" | "focus" | "back" },
  ) => preview.request(owner, { ...input, requestId: String(nextRequestId) });
  return { frame, webContents, contentView, owner, preview, open, dispatch, snapshot, request };
}

const address = "http://127.0.0.1:53440/vnc.html";
const second = "https://example.test/page";
const channel = "agentkib:shell:web-link-preview-changed";

beforeEach(() => {
  vi.clearAllMocks();
  native.views.length = 0;
  native.previewSession.removeAllListeners();
});

describe("isolated desktop link preview", () => {
  it("retries the verified page navigation, including redirects, without using the original URL", () => {
    vi.useFakeTimers();
    const f = fixture();
    try {
      const main = { sender: f.owner.webContents, senderFrame: f.owner.webContents.mainFrame };
      f.open(address);
      const first = native.views[0].webContents;
      first.emit("did-navigate", {}, address, 200);
      first.emit("did-start-navigation", {
        url: "https://example.test/redirect",
        isMainFrame: true,
      });
      first.emit("did-redirect-navigation", { url: second, isMainFrame: true });
      vi.advanceTimersByTime(15_000);

      expect(
        f.dispatch(main, { kind: "retry", previousRequestId: "1", requestId: "second-load" }),
      ).toMatchObject({ requestId: "second-load", loading: true });
      expect(first.loadURL).toHaveBeenCalledExactlyOnceWith(address);
      expect(native.views[1].webContents.loadURL).toHaveBeenCalledExactlyOnceWith(second);
      expect(
        f.dispatch(main, { kind: "retry", previousRequestId: "1", requestId: "stale-retry" }),
      ).toMatchObject({ requestId: "stale-retry", failure: "retry-unavailable" });
      expect(native.views).toHaveLength(2);
    } finally {
      f.preview.close(f.owner);
      vi.useRealTimers();
    }
  });

  it("does not reopen the original address when the latest navigation has no verified target", () => {
    const f = fixture();
    const main = { sender: f.owner.webContents, senderFrame: f.owner.webContents.mainFrame };
    f.open(address);
    const { webContents } = native.views[0];
    webContents.emit("did-navigate", {}, address, 200);
    webContents.emit("did-start-navigation", { url: "about:blank", isMainFrame: true });
    webContents.emit("did-navigate", {}, "about:blank", 200);
    expect(f.snapshot()).toMatchObject({ failure: "no-document", retryAvailable: false });
    expect(
      f.dispatch(main, { kind: "retry", previousRequestId: "1", requestId: "second-load" }),
    ).toMatchObject({ failure: "retry-unavailable" });
    expect(webContents.loadURL).toHaveBeenCalledExactlyOnceWith(address);
    expect(native.views).toHaveLength(1);
  });

  it("ends a stalled load without dispatching work and keeps late navigation events from restoring it", () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      f.open(address);
      const { webContents } = native.views[0];
      vi.advanceTimersByTime(15_000);
      expect(f.webContents.send).toHaveBeenLastCalledWith(
        channel,
        expect.objectContaining({ failure: "timed-out", loading: false }),
      );
      expect(webContents.loadURL).toHaveBeenCalledExactlyOnceWith(address);
      expect(webContents.reload).not.toHaveBeenCalled();
      expect(webContents.close).not.toHaveBeenCalled();
      f.webContents.send.mockClear();
      webContents.emit("did-start-navigation", { url: address, isMainFrame: true });
      webContents.emit("did-navigate", {}, address, 200);
      webContents.emit("did-stop-loading");
      expect(f.webContents.send).not.toHaveBeenCalled();
      f.preview.close(f.owner);
    } finally {
      vi.useRealTimers();
    }
  });

  it("isolates a second read of the same address and rejects geometry from the first", () => {
    const f = fixture();
    f.open(address);
    const discarded = native.views[0];
    f.open(address);
    const current = native.views[1];
    expect(discarded.webContents.close).toHaveBeenCalledOnce();
    f.webContents.send.mockClear();
    discarded.webContents.emit("did-fail-load", {}, -102, "ERR_CONNECTION_REFUSED", address, true);
    discarded.webContents.emit("did-navigate", {}, address, 200);
    discarded.webContents.emit("did-stop-loading");
    expect(f.webContents.send).not.toHaveBeenCalled();

    current.webContents.emit("did-navigate", {}, address, 200);
    const revision = f.snapshot().revision;
    const bounds = { x: 600, y: 110, width: 280, height: 350 };
    f.preview.request(f.owner, { kind: "bounds", requestId: "1", url: address, revision, bounds });
    f.request({ kind: "bounds", url: address, revision: revision - 1, bounds });
    f.preview.request(f.owner, { kind: "close", requestId: "1" });
    expect(current.setVisible).toHaveBeenLastCalledWith(false);
    expect(current.webContents.close).not.toHaveBeenCalled();
    f.request({ kind: "bounds", url: address, revision, bounds });
    expect(current.setVisible).toHaveBeenLastCalledWith(true);
  });

  it("keeps the main-frame network failure through later load events and permits a fresh read", () => {
    const f = fixture();
    f.open(address);
    const previous = native.views[0];
    const { webContents } = previous;
    webContents.emit("did-fail-load", {}, -102, "ERR_CONNECTION_REFUSED", address, false);
    expect(f.snapshot().loading).toBe(true);
    webContents.emit("did-fail-load", {}, -102, "ERR_CONNECTION_REFUSED", address, true);
    expect(f.snapshot()).toMatchObject({
      failure: "load-failed",
      retryAvailable: true,
      loading: false,
    });
    expect(webContents.close).not.toHaveBeenCalled();
    webContents.emit("did-stop-loading");
    expect(f.snapshot().failure).toBe("load-failed");
    f.open(address);
    expect(previous.webContents.close).toHaveBeenCalledOnce();
    expect(f.snapshot().failure).toBeUndefined();
    expect(native.views[1].webContents.loadURL).toHaveBeenCalledExactlyOnceWith(address);
  });

  it("reports authentication and process exit with separate reasons", () => {
    const f = fixture();
    f.open(address);
    native.views[0].webContents.emit("did-navigate", {}, address, 401);
    expect(f.snapshot()).toMatchObject({ failure: "authentication-required", loading: false });
    f.open(second);
    const view = native.views[1];
    const { webContents } = view;
    webContents.emit("did-navigate", {}, second, 200);
    f.request({
      kind: "bounds",
      bounds: { x: 600, y: 110, width: 280, height: 350 },
      url: second,
      revision: f.snapshot().revision,
    });
    expect(view.setVisible).toHaveBeenLastCalledWith(true);
    webContents.isDestroyed.mockReturnValue(true);
    webContents.emit("destroyed");
    expect(f.snapshot()).toMatchObject({
      failure: "process-exited",
      retryAvailable: true,
      loading: false,
    });
    expect(view.setVisible).toHaveBeenLastCalledWith(false);
  });

  it("requires the real main frame and validates geometry before opening a view", () => {
    const f = fixture();
    const main = {
      sender: f.webContents,
      senderFrame: f.frame,
    } as unknown as IpcMainInvokeEvent;
    expect(() =>
      f.dispatch({ ...main, senderFrame: null }, { kind: "open", url: address, requestId: "1" }),
    ).toThrow("Web preview requires the main renderer");
    expect(() =>
      f.dispatch(
        { ...main, sender: {} as typeof main.sender },
        { kind: "open", url: address, requestId: "1" },
      ),
    ).toThrow("Web preview requires the main renderer");
    expect(() =>
      f.dispatch(main, {
        kind: "bounds",
        requestId: "1",
        revision: 1,
        bounds: { x: 0, y: 0, width: Infinity, height: 100 },
      }),
    ).toThrow("Invalid preview bounds");
    expect(
      f.dispatch(main, { kind: "open", requestId: "1", url: "http://localhost:43219" }),
    ).toMatchObject({ requestId: "1", failure: "address-blocked", loading: false });
    expect(native.views).toHaveLength(0);
    expect(f.dispatch(main, { kind: "open", requestId: "2", url: address })).toMatchObject({
      loading: true,
    });
    expect(native.views[0].webContents.loadURL).toHaveBeenCalledWith(address);
  });

  it("rejects a child frame of the main window even when the sender is the main WebContents", () => {
    const f = fixture();
    const child = { parent: f.frame } as unknown as NonNullable<IpcMainInvokeEvent["senderFrame"]>;

    expect(() =>
      f.dispatch(
        { sender: f.owner.webContents, senderFrame: child },
        { kind: "open", url: address, requestId: "1" },
      ),
    ).toThrow("Web preview requires the main renderer");
    expect(native.views).toHaveLength(0);
  });

  it("uses a sandboxed in-memory session with no native popup", () => {
    fixture().open(address);
    expect(native.session.fromPartition).toHaveBeenCalledWith("agentkib-link-panel", {
      cache: false,
    });
    const view = native.views[0];
    expect(view.options).toMatchObject({
      webPreferences: {
        session: native.previewSession,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        webviewTag: false,
        allowRunningInsecureContent: false,
        webSecurity: true,
        disableDialogs: true,
        disableHtmlFullscreenWindowResize: true,
        navigateOnDragDrop: false,
      },
    });
    expect(view.options).not.toHaveProperty("webPreferences.preload");
    expect(view.webContents.setWindowOpenHandler.mock.lastCall?.[0]({ url: address })).toEqual({
      action: "deny",
    });
    const previewSession = native.previewSession;
    const answer = vi.fn();
    const headers = previewSession.webRequest.onHeadersReceived.mock.lastCall?.[0];
    headers(
      {
        resourceType: "mainFrame",
        responseHeaders: { "permissions-policy": ["camera=()"], "X-Frame-Options": ["DENY"] },
      },
      answer,
    );
    expect(answer).toHaveBeenLastCalledWith({
      responseHeaders: {
        "permissions-policy": ["camera=()", "fullscreen=()"],
        "X-Frame-Options": ["DENY"],
      },
    });
    const cancel = vi.fn();
    previewSession.emit("will-download", { preventDefault: cancel });
    expect(cancel).toHaveBeenCalledOnce();
    view.webContents.emit("dom-ready");
    expect(view.webContents.executeJavaScriptInIsolatedWorld).toHaveBeenCalledWith(1001, [
      { code: expect.stringContaining("event.isTrusted") },
    ]);
  });

  it("cancels the native Bluetooth selection before replying to the chooser", () => {
    fixture().open(address);
    const preventDefault = vi.fn();
    const select = vi.fn();

    native.views[0].webContents.emit("select-bluetooth-device", { preventDefault }, [], select);

    expect(preventDefault).toHaveBeenCalledOnce();
    expect(preventDefault).toHaveBeenCalledBefore(select);
    expect(select).toHaveBeenCalledExactlyOnceWith("");
  });

  it("checks navigations and redirects, preserving loopback developer HTTP and WS", () => {
    const f = fixture();
    f.open(address);
    const { webContents } = native.views[0];
    for (const url of [
      "file:///tmp/demo.html",
      "app://bundle/index.html",
      "data:text/plain,untrusted",
      "agentkib-artifact://piece",
      "mailto:fixtures@example.test",
      "https://name@example.test/",
      "http://127.0.0.1:6000/",
      "http://host.test:43219/",
    ]) {
      expect(allowedWebLink(url, [43219])).toBeUndefined();
      const preventDefault = vi.fn();
      webContents.emit("will-frame-navigate", { url, isMainFrame: true, preventDefault });
      webContents.emit("will-redirect", { url, isMainFrame: true, preventDefault });
      expect(preventDefault).toHaveBeenCalledTimes(2);
    }
    const allowed = vi.fn();
    webContents.emit("will-redirect", { url: address, isMainFrame: true, preventDefault: allowed });
    webContents.emit("will-frame-navigate", {
      url: "blob:https://example.test/fixture",
      isMainFrame: false,
      preventDefault: allowed,
    });
    expect(allowed).not.toHaveBeenCalled();
    const request = native.previewSession.webRequest.onBeforeRequest.mock.lastCall?.[0];
    const answer = vi.fn();
    request({ url: "ws://localhost:53440/socket" }, answer);
    request({ url: "ws://proxy.test:43219/socket" }, answer);
    expect(answer.mock.calls).toEqual([[{ cancel: false }], [{ cancel: true }]]);
    expect(allowedWebLink("https://bücher.example/path", [])?.origin).toBe(
      "https://xn--bcher-kva.example",
    );
  });

  it("shows only the acknowledged committed document and clips the view to content bounds", () => {
    const f = fixture();
    const bounds = { x: 600, y: 110, width: 600, height: 600 };
    f.open(address);
    const view = native.views[0];
    expect(f.webContents.send).toHaveBeenLastCalledWith(
      channel,
      expect.not.objectContaining({ url: address }),
    );
    view.webContents.emit("did-navigate", {}, address, 200);
    expect(f.webContents.send).toHaveBeenLastCalledWith(
      channel,
      expect.objectContaining({ url: address }),
    );
    expect(view.setVisible).toHaveBeenLastCalledWith(false);
    f.request({ kind: "bounds", bounds, url: address, revision: f.snapshot().revision });
    expect(view.setBounds).toHaveBeenLastCalledWith({ x: 750, y: 138, width: 150, height: 562 });
    expect(view.setVisible).toHaveBeenLastCalledWith(true);
    f.request({ kind: "focus" });
    expect(view.webContents.focus).toHaveBeenCalledOnce();
    view.webContents.emit("did-start-navigation", { url: second, isMainFrame: true });
    expect(view.setVisible).toHaveBeenLastCalledWith(false);
    expect(f.webContents.send).not.toHaveBeenLastCalledWith(
      channel,
      expect.objectContaining({ url: second }),
    );
    view.webContents.emit("did-navigate", {}, second, 200);
    expect(view.setVisible).toHaveBeenLastCalledWith(false);
    f.request({ kind: "bounds", bounds, url: second, revision: f.snapshot().revision });
    expect(view.setVisible).toHaveBeenLastCalledWith(true);
    f.request({ kind: "bounds", bounds: null });
    expect(view.setVisible).toHaveBeenLastCalledWith(false);
    expect(view.webContents.close).not.toHaveBeenCalled();
  });

  it("removes the view on Escape and does not reuse its destroyed contents", () => {
    const f = fixture();
    f.open(address);
    const [view] = native.views;
    view.webContents.emit("did-navigate", {}, address, 200);
    f.open(second);
    expect(native.views).toHaveLength(1);
    const preventDefault = vi.fn();
    view.webContents.emit(
      "before-input-event",
      { preventDefault },
      {
        type: "keyDown",
        key: "Escape",
      },
    );
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(f.contentView.removeChildView).toHaveBeenCalledExactlyOnceWith(view);
    expect(view.webContents.close).toHaveBeenCalledExactlyOnceWith({ waitForBeforeUnload: false });
    expect(f.webContents.send).toHaveBeenLastCalledWith(channel, { requestId: "2", closed: true });
    expect(f.webContents.focus).toHaveBeenCalledOnce();
    f.open(address);
    expect(native.views).toHaveLength(2);
    expect(native.session.fromPartition).toHaveBeenCalledOnce();
    f.webContents.send.mockClear();
    f.request({ kind: "close" });
    expect(f.webContents.send).not.toHaveBeenCalled();
  });

  it("reports an initial navigation that ends without a committed document", () => {
    const f = fixture();
    f.open(address);
    const view = native.views[0];
    view.webContents.emit("did-stop-loading");
    expect(f.webContents.send).toHaveBeenLastCalledWith(
      channel,
      expect.objectContaining({ failure: "no-document", loading: false }),
    );
    expect(view.setVisible).toHaveBeenLastCalledWith(false);
  });

  it("tethers the view to the current renderer document", () => {
    const f = fixture();
    f.open(address);
    const view = native.views[0];
    f.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
    f.webContents.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false });
    expect(view.webContents.close).not.toHaveBeenCalled();
    f.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
    expect(view.webContents.close).toHaveBeenCalledOnce();
    expect(f.webContents.listenerCount("did-start-navigation")).toBe(0);
    f.webContents.send.mockClear();
    view.webContents.emit("did-navigate", {}, address, 200);
    expect(f.webContents.send).not.toHaveBeenCalled();
  });
});
