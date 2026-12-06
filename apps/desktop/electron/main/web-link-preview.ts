import {
  session,
  WebContentsView,
  type BrowserWindow,
  type IpcMainInvokeEvent,
  type NavigationHistory,
  type Rectangle,
  type Session,
} from "electron";
import type { WebLinkPreviewRequest, WebLinkPreviewState } from "../api";
import { optionalString, requireObject, requireString } from "./ipc/validation";
import type { IpcRegistrar } from "./ipc/registrar";
import { isBlockedPreviewPort } from "./web/live-preview";

const partition = "agentkib-link-panel";
const changed = "agentkib:shell:web-link-preview-changed";
const emptyState: WebLinkPreviewState = {
  loading: false,
  failed: false,
  canGoBack: false,
  canGoForward: false,
};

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
  target.setPermissionCheckHandler(() => false);
  target.setPermissionRequestHandler((_sender, _permission, answer) => answer(false));
  target.setDevicePermissionHandler(() => false);
  target.setDisplayMediaRequestHandler((_request, answer) => answer(null), {
    useSystemPicker: false,
  });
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
  if (kind === "open") return { kind, url: requireString(request.url, "url") };
  if (kind === "bounds")
    return {
      kind,
      bounds: request.bounds === null ? null : requireBounds(request.bounds),
      url: optionalString(request.url, "committed url"),
    };
  if (
    kind === "back" ||
    kind === "forward" ||
    kind === "reload" ||
    kind === "close" ||
    kind === "focus"
  )
    return { kind };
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
  bounds?: { rect: Rectangle; url?: string };
  requestedUrl?: string;
  committed: boolean;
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
    if (request.kind === "open") {
      const url = allowedWebLink(request.url, this.reservedPorts());
      if (!url) throw new Error("Invalid web preview address");
      if (this.#panel?.window !== window) {
        if (this.#panel) this.close(this.#panel.window);
        this.#panel = this.#create(window);
      }
      const panel = this.#panel;
      this.#load(panel, url.href);
      return panel.state;
    }

    const panel = this.#panel;
    if (!panel || panel.window !== window) return;
    const { view } = panel;
    if (request.kind === "close") {
      this.close(window);
      return;
    }
    if (request.kind === "bounds") {
      panel.bounds = request.bounds ? { rect: request.bounds, url: request.url } : undefined;
      this.#position();
      return;
    }
    if (request.kind === "focus") {
      if (view.getVisible()) view.webContents.focus();
      return;
    }
    const history = view.webContents.navigationHistory;
    if (request.kind === "reload") {
      const url = panel.requestedUrl && allowedWebLink(panel.requestedUrl, this.reservedPorts());
      if (url && panel.state.url === url.href && !panel.state.failed) {
        panel.committed = false;
        this.#publish(panel, { loading: true });
        view.webContents.reload();
      } else if (url) this.#load(panel, url.href);
    } else if (request.kind === "back" || request.kind === "forward") {
      const index = historyDestination(history, request.kind, this.reservedPorts());
      if (index !== undefined) history.goToIndex(index);
    }
    return panel.state;
  }

  close(window: BrowserWindow, notify = false): void {
    const panel = this.#panel;
    if (!panel || panel.window !== window) return;
    this.#panel = undefined;
    panel.unbindOwner();
    if (!window.isDestroyed()) window.contentView.removeChildView(panel.view);
    if (!panel.view.webContents.isDestroyed())
      panel.view.webContents.close({ waitForBeforeUnload: false });
    if (notify && !window.isDestroyed() && !window.webContents.isDestroyed())
      window.webContents.send(changed, undefined);
  }

  #load(panel: Panel, address: string): void {
    panel.requestedUrl = address;
    panel.committed = false;
    this.#publish(panel, { loading: true, failed: false });
    // Main-frame failure and loading end are observed below, including late or cancelled reads.
    void panel.view.webContents.loadURL(address).catch(() => undefined);
  }

  #create(window: BrowserWindow): Panel {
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
      state: emptyState,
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
      if (input.type !== "keyDown" || input.key !== "Escape") return;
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
      if (details.isMainFrame) this.#publish(panel, { loading: false, failed: true });
    };
    contents.on("will-frame-navigate", guardNavigation);
    contents.on("will-redirect", guardNavigation);
    contents.on("did-start-navigation", ({ url, isSameDocument, isMainFrame }) => {
      if (!isMainFrame || isSameDocument) return;
      panel.committed = false;
      const allowed = allowedWebLink(url, this.reservedPorts());
      if (allowed) panel.requestedUrl = allowed.href;
      this.#publish(panel, { loading: true, failed: false });
    });
    const committed = (url: string, sameDocument: boolean) => {
      const safe = allowedWebLink(url, this.reservedPorts())?.href;
      if (!safe && url !== "about:blank") {
        panel.committed = false;
        this.#publish(panel, { loading: false, failed: true });
        return;
      }
      panel.committed = true;
      if (safe) panel.requestedUrl = safe;
      this.#publish(panel, {
        url: safe,
        ...(!sameDocument && { loading: contents.isLoadingMainFrame(), failed: false }),
      });
    };
    contents.on("did-navigate", (_event, url, status) => {
      if (status === 401 || status === 407) {
        this.#publish(panel, { loading: false, failed: true });
        return;
      }
      committed(url, false);
    });
    contents.on("did-navigate-in-page", (_event, url, isMainFrame) => {
      if (isMainFrame && (panel.committed || !contents.isLoadingMainFrame())) committed(url, true);
    });
    contents.on("did-fail-load", (_event, code, _description, _url, isMainFrame) => {
      if (isMainFrame && code !== -3) this.#publish(panel, { loading: false, failed: true });
    });
    contents.on("did-stop-loading", () => {
      if (contents.isLoadingMainFrame()) return;
      // A cancelled download may end loading without committing a document.
      if (!panel.committed && !panel.state.failed)
        panel.committed = !!panel.state.url && contents.getURL() === panel.state.url;
      this.#publish(panel, {
        loading: false,
        failed: panel.state.failed || !panel.committed,
      });
    });
    contents.on("render-process-gone", () =>
      this.#publish(panel, { loading: false, failed: true }),
    );
    contents.on("dom-ready", () => {
      void contents
        .executeJavaScriptInIsolatedWorld(1001, [{ code: sameViewAnchorClicks }])
        .catch(() => undefined); // The popup denial still applies if the document went away.
    });
    contents.once("destroyed", () => {
      if (this.#panel === panel) this.close(window, true);
    });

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
    if (this.#panel !== panel || panel.window.isDestroyed() || panel.view.webContents.isDestroyed())
      return;
    const history = panel.view.webContents.navigationHistory;
    const reserved = this.reservedPorts();
    panel.state = {
      ...panel.state,
      ...patch,
      canGoBack: historyDestination(history, "back", reserved) !== undefined,
      canGoForward: historyDestination(history, "forward", reserved) !== undefined,
    };
    this.#position();
    panel.window.webContents.send(changed, panel.state);
  }

  #position = () => {
    const panel = this.#panel;
    if (!panel || panel.window.isDestroyed() || panel.view.webContents.isDestroyed()) return;
    const { state, view, bounds } = panel;
    const rect =
      panel.committed && !state.failed && state.url && bounds?.url === state.url
        ? clippedBounds(panel.window, bounds.rect)
        : undefined;
    if (rect) view.setBounds(rect);
    view.setVisible(!!rect);
  };
}
