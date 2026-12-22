import {
  session,
  WebContentsView,
  type BrowserWindow,
  type IpcMainInvokeEvent,
  type NavigationHistory,
  type Rectangle,
  type Session,
} from "electron";
import type { WebLinkPreviewFailure, WebLinkPreviewRequest, WebLinkPreviewState } from "../api";
import { optionalString, requireObject, requireString } from "./ipc/validation";
import type { IpcRegistrar } from "./ipc/registrar";
import { isBlockedPreviewPort } from "./web/live-preview";

const partition = "agentkib-link-panel";
const changed = "agentkib:shell:web-link-preview-changed";
const navigationTimeoutMs = 15_000;

function emptyState(requestId: string): WebLinkPreviewState {
  return { requestId, revision: 0, loading: false, canGoBack: false, canGoForward: false };
}

// Chromium does not expose a trusted-gesture bit to the window-open handler. Rewrite only
// trusted anchor clicks in the document's isolated world and keep every popup denied in main.
const sameViewAnchorClicks = `
  window.addEventListener("click", (event) => {
    if (!event.isTrusted || event.defaultPrevented || event.button !== 0) return;
    const link = event.composedPath().find((node) => node instanceof HTMLAnchorElement);
    if (!link || link.target.toLowerCase() !== "_blank" || link.hasAttribute("download")) return;
    const url = URL.parse(link.href);
    if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) return;
    link.target = "_self";
    setTimeout(() => {
      if (link.target === "_self") link.target = "_blank";
    }, 0);
  });
`;

type ReservedPorts = () => readonly number[];

function networkPort(url: URL): number {
  return Number(url.port || (url.protocol === "https:" || url.protocol === "wss:" ? 443 : 80));
}

export function allowedWebLink(value: string, reservedPorts: readonly number[]): URL | undefined {
  const url = value.length <= 8192 ? URL.parse(value) : null;
  if (
    !url ||
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username ||
    url.password
  )
    return;
  const port = networkPort(url);
  if (reservedPorts.includes(port) || isBlockedPreviewPort(port)) return;
  return url;
}

function allowedFrameNavigation(value: string, main: boolean, reservedPorts: readonly number[]) {
  return (
    value === "about:blank" ||
    !!allowedWebLink(value, reservedPorts) ||
    (!main && (value === "about:srcdoc" || value.startsWith("data:") || value.startsWith("blob:")))
  );
}

function configurePreviewSession(target: Session, reservedPorts: ReservedPorts): void {
  target.on("select-hid-device", (event, _details, select) => {
    event.preventDefault();
    select();
  });
  target.on("select-serial-port", (event, _ports, _sender, select) => {
    event.preventDefault();
    select("");
  });
  target.on("select-usb-device", (event, _details, select) => {
    event.preventDefault();
    select();
  });
  target.on("will-download", (event) => event.preventDefault());
  target.webRequest.onBeforeRequest(({ url: address }, answer) => {
    const url = URL.parse(address);
    // Deny our listening ports even when an alias is used, for frames, fetch and WebSockets.
    const cancel =
      !!url &&
      ["http:", "https:", "ws:", "wss:"].includes(url.protocol) &&
      reservedPorts().includes(networkPort(url));
    answer({ cancel });
  });
  target.webRequest.onHeadersReceived((details, answer) => {
    if (details.resourceType !== "mainFrame" && details.resourceType !== "subFrame") {
      answer({});
      return;
    }
    // A trusted gesture may grant HTML fullscreen without a permission request.
    const responseHeaders = { ...details.responseHeaders };
    const key =
      Object.keys(responseHeaders).find((name) => name.toLowerCase() === "permissions-policy") ??
      "Permissions-Policy";
    responseHeaders[key] = [...(responseHeaders[key] ?? []), "fullscreen=()"];
    answer({ responseHeaders });
  });
}

function requireBounds(value: unknown): Rectangle {
  const bounds = requireObject(value, "preview bounds");
  const { x, y, width, height } = bounds;
  if (
    typeof x !== "number" ||
    typeof y !== "number" ||
    typeof width !== "number" ||
    typeof height !== "number" ||
    ![x, y, width, height].every(Number.isFinite) ||
    width < 0 ||
    height < 0
  )
    throw new TypeError("Invalid preview bounds");
  return { x, y, width, height };
}

function requirePreviewRequest(input: unknown): WebLinkPreviewRequest {
  const request = requireObject(input, "preview request");
  const kind = request.kind;
  const requestId = requireString(request.requestId, "preview request id");
  if (kind === "open") return { kind, requestId, url: requireString(request.url, "url") };
  if (kind === "retry")
    return {
      kind,
      requestId,
      previousRequestId: requireString(request.previousRequestId, "previous preview request id"),
    };
  if (kind === "bounds") {
    const revision = request.revision;
    if (
      request.bounds !== null &&
      (typeof revision !== "number" || !Number.isSafeInteger(revision))
    )
      throw new TypeError("Invalid preview revision");
    return {
      kind,
      requestId,
      bounds: request.bounds === null ? null : requireBounds(request.bounds),
      url: optionalString(request.url, "committed url"),
      revision: typeof revision === "number" ? revision : undefined,
    };
  }
  if (
    kind === "back" ||
    kind === "forward" ||
    kind === "reload" ||
    kind === "close" ||
    kind === "focus"
  )
    return { kind, requestId };
  throw new TypeError("Invalid web preview request");
}

function clippedBounds(window: BrowserWindow, bounds: Rectangle): Rectangle | undefined {
  const [width, height] = window.getContentSize();
  const zoom = window.webContents.getZoomFactor();
  const x = Math.max(0, Math.min(width, Math.ceil(bounds.x * zoom)));
  const y = Math.max(0, Math.min(height, Math.ceil(bounds.y * zoom)));
  const right = Math.min(width, Math.floor((bounds.x + bounds.width) * zoom));
  const bottom = Math.min(height, Math.floor((bounds.y + bounds.height) * zoom));
  if (right > x && bottom > y) return { x, y, width: right - x, height: bottom - y };
}

function historyDestination(
  history: NavigationHistory,
  direction: "back" | "forward",
  reservedPorts: readonly number[],
): number | undefined {
  if (direction === "back" ? !history.canGoBack() : !history.canGoForward()) return;
  const index = history.getActiveIndex() + (direction === "back" ? -1 : 1);
  const entry = history.getEntryAtIndex(index);
  if (entry && allowedWebLink(entry.url, reservedPorts)) return index;
}

type Panel = {
  window: BrowserWindow;
  view: WebContentsView;
  state: WebLinkPreviewState;
  bounds?: { rect: Rectangle; url?: string; revision?: number };
  requestedUrl?: string;
  committed: boolean;
  deadline?: ReturnType<typeof setTimeout>;
  unbindOwner(): void;
};

export class DesktopWebLinkPreview {
  #session?: Session;
  #panel?: Panel;

  constructor(private readonly reservedPorts: ReservedPorts) {}

  register(handle: IpcRegistrar["handle"], getWindow: () => BrowserWindow | undefined): void {
    handle("agentkib:shell:web-link-preview", (event: IpcMainInvokeEvent, input: unknown) => {
      const window = getWindow();
      if (
        !window ||
        window.isDestroyed() ||
        event.sender !== window.webContents ||
        !event.senderFrame ||
        event.senderFrame !== window.webContents.mainFrame
      )
        throw new Error("Web preview requires the main renderer");
      return this.request(window, requirePreviewRequest(input));
    });
  }

  request(window: BrowserWindow, request: WebLinkPreviewRequest): WebLinkPreviewState | undefined {
    if (request.kind === "open") return this.#open(window, request.requestId, request.url);

    const panel = this.#panel;
    if (request.kind === "retry") {
      // A renderer timeout may precede the navigation's final state. Only the owning view
      // can identify the last requested address, including a redirect after the original open.
      if (panel?.window !== window || panel.state.requestId !== request.previousRequestId)
        return { ...emptyState(request.requestId), failure: "retry-unavailable" };
      if (panel.state.failure === "address-blocked" || !panel.requestedUrl) {
        const failure =
          panel.state.failure === "address-blocked" ? "address-blocked" : "retry-unavailable";
        this.close(window);
        return { ...emptyState(request.requestId), failure };
      }
      return this.#open(window, request.requestId, panel.requestedUrl, true);
    }
    if (!panel || panel.window !== window || panel.state.requestId !== request.requestId) return;
    const { view } = panel;
    if (request.kind === "close") {
      this.close(window);
      return;
    }
    if (request.kind === "bounds") {
      if (request.bounds && request.revision !== panel.state.revision) return;
      panel.bounds = request.bounds
        ? { rect: request.bounds, url: request.url, revision: request.revision }
        : undefined;
      this.#position();
      return;
    }
    if (panel.state.loading || panel.state.failure || view.webContents.isDestroyed()) return;
    if (request.kind === "focus") {
      if (view.getVisible()) view.webContents.focus();
      return;
    }
    const history = view.webContents.navigationHistory;
    if (request.kind === "reload") {
      const url = panel.requestedUrl && allowedWebLink(panel.requestedUrl, this.reservedPorts());
      if (url && panel.state.url === url.href) {
        this.#begin(panel);
        view.webContents.reload();
      }
    } else if (request.kind === "back" || request.kind === "forward") {
      const index = historyDestination(history, request.kind, this.reservedPorts());
      if (index !== undefined) history.goToIndex(index);
    }
    return panel.state;
  }

  #open(
    window: BrowserWindow,
    requestId: string,
    address: string,
    retry = false,
  ): WebLinkPreviewState {
    const url = allowedWebLink(address, this.reservedPorts());
    if (!url) {
      this.close(window);
      return { ...emptyState(requestId), failure: "address-blocked" };
    }
    const previous = this.#panel;
    // Chromium terminal events carry no app request ID. A superseded or failed load gets its
    // own view so a late event (including one for the same URL) cannot settle its replacement.
    if (
      previous &&
      (retry || previous.window !== window || previous.state.loading || previous.state.failure)
    )
      this.close(previous.window);
    const panel = (this.#panel ??= this.#create(window, requestId));
    panel.state = emptyState(requestId);
    this.#load(panel, url.href);
    return panel.state;
  }

  close(window: BrowserWindow, notify = false): void {
    const panel = this.#panel;
    if (!panel || panel.window !== window) return;
    this.#panel = undefined;
    clearTimeout(panel.deadline);
    panel.unbindOwner();
    if (!window.isDestroyed()) window.contentView.removeChildView(panel.view);
    if (!panel.view.webContents.isDestroyed())
      panel.view.webContents.close({ waitForBeforeUnload: false });
    if (notify && !window.isDestroyed() && !window.webContents.isDestroyed())
      window.webContents.send(changed, { requestId: panel.state.requestId, closed: true });
  }

  #load(panel: Panel, address: string): void {
    panel.requestedUrl = address;
    this.#begin(panel);
    const requestId = panel.state.requestId;
    void panel.view.webContents.loadURL(address).catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ERR_ABORTED") return;
      if (
        panel.state.requestId === requestId &&
        panel.requestedUrl === address &&
        panel.state.loading &&
        !panel.committed
      )
        this.#fail(panel, "load-failed");
    });
  }

  #begin(panel: Panel): void {
    if (panel.state.loading) return;
    panel.committed = false;
    panel.bounds = undefined;
    panel.deadline = setTimeout(() => this.#fail(panel, "timed-out"), navigationTimeoutMs);
    this.#publish(panel, { loading: true });
  }

  #fail(panel: Panel, failure: WebLinkPreviewFailure): void {
    if (panel.state.failure) return;
    this.#publish(panel, { loading: false, failure, retryAvailable: !!panel.requestedUrl });
  }

  #create(window: BrowserWindow, requestId: string): Panel {
    if (!this.#session) {
      this.#session = session.fromPartition(partition, { cache: false });
      configurePreviewSession(this.#session, this.reservedPorts);
    }
    const view = new WebContentsView({
      webPreferences: {
        session: this.#session,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        webviewTag: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        disableDialogs: true,
        disableHtmlFullscreenWindowResize: true,
        navigateOnDragDrop: false,
      },
    });
    view.setVisible(false);
    const panel: Panel = {
      window,
      view,
      state: emptyState(requestId),
      committed: false,
      unbindOwner: this.#bindOwner(window),
    };
    const contents = view.webContents;
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-attach-webview", (event) => event.preventDefault());
    contents.on("will-prevent-unload", (event) => event.preventDefault());
    contents.on("select-bluetooth-device", (event, _devices, select) => {
      event.preventDefault();
      select("");
    });
    contents.on("before-input-event", (event, input) => {
      if (this.#panel !== panel || input.type !== "keyDown" || input.key !== "Escape") return;
      event.preventDefault();
      this.close(window, true);
      if (!window.isDestroyed()) window.webContents.focus();
    });
    const guardNavigation = (details: {
      url: string;
      isMainFrame: boolean;
      preventDefault(): void;
    }) => {
      if (allowedFrameNavigation(details.url, details.isMainFrame, this.reservedPorts())) return;
      details.preventDefault();
      if (details.isMainFrame) this.#fail(panel, "address-blocked");
    };
    contents.on("will-frame-navigate", guardNavigation);
    contents.on("will-redirect", guardNavigation);
    const recordRequestedUrl = (url: string) => {
      panel.requestedUrl = allowedWebLink(url, this.reservedPorts())?.href;
    };
    contents.on("did-start-navigation", ({ url, isSameDocument, isMainFrame }) => {
      if (!isMainFrame || isSameDocument || panel.state.failure) return;
      recordRequestedUrl(url);
      panel.committed = false;
      this.#begin(panel);
    });
    contents.on("did-redirect-navigation", ({ url, isMainFrame }) => {
      if (isMainFrame && panel.state.loading) recordRequestedUrl(url);
    });
    const committed = (url: string, sameDocument: boolean) => {
      if (panel.state.failure) return;
      const safe = allowedWebLink(url, this.reservedPorts())?.href;
      if (!safe)
        return this.#fail(panel, url === "about:blank" ? "no-document" : "address-blocked");
      panel.committed = true;
      panel.requestedUrl = safe;
      this.#publish(panel, {
        url: safe,
        ...(!sameDocument && { loading: contents.isLoadingMainFrame() }),
      });
    };
    contents.on("did-navigate", (_event, url, status) => {
      if (status === 401 || status === 407) {
        this.#fail(panel, "authentication-required");
        return;
      }
      committed(url, false);
    });
    contents.on("did-navigate-in-page", (_event, url, isMainFrame) => {
      if (isMainFrame && (panel.committed || !contents.isLoadingMainFrame())) committed(url, true);
    });
    contents.on("did-fail-load", (_event, code, _description, url, isMainFrame) => {
      if (isMainFrame && code !== -3 && panel.state.loading && url === panel.requestedUrl)
        this.#fail(panel, "load-failed");
    });
    contents.on("did-stop-loading", () => {
      if (!panel.state.loading || contents.isLoadingMainFrame()) return;
      if (!panel.committed) this.#fail(panel, "no-document");
      else this.#publish(panel, { loading: false });
    });
    contents.on("render-process-gone", () => this.#fail(panel, "process-exited"));
    contents.on("dom-ready", () => {
      if (this.#panel !== panel || panel.state.failure) return;
      void contents
        .executeJavaScriptInIsolatedWorld(1001, [{ code: sameViewAnchorClicks }])
        .catch(() => undefined); // The popup denial still applies if the document went away.
    });
    contents.once("destroyed", () => this.#fail(panel, "process-exited"));

    window.contentView.addChildView(view);
    return panel;
  }

  #bindOwner(window: BrowserWindow): () => void {
    const renderer = window.webContents;
    const close = () => this.close(window);
    const onNavigation = ({
      isSameDocument,
      isMainFrame,
    }: {
      isSameDocument: boolean;
      isMainFrame: boolean;
    }) => {
      if (isMainFrame && !isSameDocument) close();
    };
    window.on("resize", this.#position);
    window.once("closed", close);
    renderer.once("render-process-gone", close);
    renderer.once("destroyed", close);
    renderer.on("did-start-navigation", onNavigation);
    return () => {
      window.off("resize", this.#position);
      window.off("closed", close);
      renderer.off("render-process-gone", close);
      renderer.off("destroyed", close);
      renderer.off("did-start-navigation", onNavigation);
    };
  }

  #publish(panel: Panel, patch: Partial<WebLinkPreviewState>): void {
    if (
      this.#panel !== panel ||
      panel.window.isDestroyed() ||
      panel.window.webContents.isDestroyed()
    )
      return;
    const destroyed = panel.view.webContents.isDestroyed();
    const history = destroyed ? undefined : panel.view.webContents.navigationHistory;
    const reserved = this.reservedPorts();
    panel.state = {
      ...panel.state,
      ...patch,
      revision: panel.state.revision + 1,
      canGoBack: !!history && historyDestination(history, "back", reserved) !== undefined,
      canGoForward: !!history && historyDestination(history, "forward", reserved) !== undefined,
    };
    if (!panel.state.loading) {
      clearTimeout(panel.deadline);
      panel.deadline = undefined;
    }
    this.#position();
    panel.window.webContents.send(changed, panel.state);
  }

  #position = () => {
    const panel = this.#panel;
    if (!panel || panel.window.isDestroyed()) return;
    const { state, view, bounds } = panel;
    const rect =
      panel.committed &&
      !view.webContents.isDestroyed() &&
      !state.loading &&
      !state.failure &&
      state.url &&
      bounds?.url === state.url &&
      bounds.revision === state.revision
        ? clippedBounds(panel.window, bounds.rect)
        : undefined;
    if (rect) view.setBounds(rect);
    view.setVisible(!!rect);
  };
}
