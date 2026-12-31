import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserWindow, type MenuItemConstructorOptions } from "electron";
import { createMacMenubarGlassBridge, type MacMenubarGlassBridge } from "./menubar-glass-platform";
import {
  ElectronNativeShell,
  isWindows11AcrylicSupported,
  resolvePopoverMaterial,
  WINDOWS_ACRYLIC_ENABLED,
} from "./native-shell";
import type { SupportedLocale } from "../../src/core/types";

interface FakeImage {
  tag: string;
  size: number;
  template?: boolean;
  isEmpty(): boolean;
  resize(options: { width: number }): FakeImage;
  toBitmap(): Uint8Array;
  toPNG(): Buffer;
  addRepresentation(options: { buffer?: Buffer }): void;
  setTemplateImage(value: boolean): void;
}

const electron = vi.hoisted(() => {
  // Images carry a tag through resizing and encoding, so a test can tell which state is shown.
  const image = (tag: string, size = 44): FakeImage => {
    const value: FakeImage = {
      tag,
      size,
      isEmpty: () => tag === "",
      resize: ({ width }) => image(value.tag, width),
      toBitmap: () => new Uint8Array(size * size * 4),
      toPNG: () => Buffer.from(value.tag),
      addRepresentation: ({ buffer }) => {
        if (buffer) value.tag = buffer.toString();
      },
      setTemplateImage: (template) => {
        value.template = template;
      },
    };
    return value;
  };
  const themeListeners = new Set<() => void>();
  const childProcessGoneListeners = new Set<
    (event: unknown, details: { type: string; reason: string }) => void
  >();
  return {
    image,
    osRelease: "24.5.0",
    systemVersion: "15.5",
    trayIcon: "",
    reducedMotion: false,
    dark: false,
    reducedTransparency: false,
    highContrast: false,
    forcedColors: false,
    themeListeners,
    childProcessGoneListeners,
    emitThemeUpdate: () => {
      for (const listener of [...themeListeners]) listener();
    },
    emitChildProcessGone: (details: { type: string; reason?: string }) => {
      for (const listener of [...childProcessGoneListeners]) {
        listener({}, { reason: "crashed", ...details });
      }
    },
    workArea: { x: 0, y: 25, width: 1440, height: 875 },
    trays: [] as FakeTray[],
    windows: [] as FakeWindow[],
    liveWebContents: new Set<object>(),
    nextWindowNumber: 1000,
    loadURLHook: undefined as ((window: FakeWindow, url: string) => Promise<void>) | undefined,
    showWaiters: [] as ((window: FakeWindow) => void)[],
    waitForNextShow: () =>
      new Promise<FakeWindow>((resolve) => {
        electron.showWaiters.push(resolve);
      }),
    popup: vi.fn(),
    buildFromTemplate: vi.fn((items: MenuItemConstructorOptions[]) => ({
      items,
      popup: electron.popup,
    })),
    setApplicationMenu: vi.fn(),
    send: vi.fn(),
  };
});

interface FakeTray {
  handlers: Map<string, (...args: unknown[]) => void>;
  image: FakeImage;
  title?: string;
  tooltip?: string;
  contextMenu?: { items: MenuItemConstructorOptions[] };
  popped: { items: MenuItemConstructorOptions[] }[];
  getBounds(): { x: number; y: number; width: number; height: number };
}
interface FakeWindow {
  options: Record<string, unknown>;
  url?: string;
  visible: boolean;
  destroyed: boolean;
  windowNumber: number;
  showCount: number;
  bounds?: { x: number; y: number; width: number; height: number };
  vibrancy?: string | null;
  backgroundMaterial?: string;
  backgroundColor?: string;
  setVibrancy: ReturnType<typeof vi.fn>;
  setBackgroundMaterial: ReturnType<typeof vi.fn>;
  setBackgroundColor: ReturnType<typeof vi.fn>;
  invalidateShadow: ReturnType<typeof vi.fn>;
  show: () => void;
  hide: () => void;
  destroy: () => void;
  webContents: { send: ReturnType<typeof vi.fn>; isDestroyed: () => boolean };
}

vi.mock("node:os", () => ({
  default: { release: () => electron.osRelease },
  release: () => electron.osRelease,
}));

vi.mock("electron", () => ({
  app: {
    getName: () => "AgentKib",
    on: (
      event: string,
      listener: (event: unknown, details: { type: string; reason: string }) => void,
    ) => {
      if (event === "child-process-gone") electron.childProcessGoneListeners.add(listener);
    },
    off: (
      event: string,
      listener: (event: unknown, details: { type: string; reason: string }) => void,
    ) => {
      if (event === "child-process-gone") electron.childProcessGoneListeners.delete(listener);
    },
  },
  BrowserWindow: class {
    options: Record<string, unknown>;
    url?: string;
    visible = false;
    destroyed = false;
    windowNumber: number;
    showCount = 0;
    bounds?: FakeWindow["bounds"];
    vibrancy?: string | null;
    backgroundMaterial?: string;
    backgroundColor?: string;
    handlers = new Map<string, () => void>();
    webContents = {
      send: vi.fn((...args: unknown[]) => electron.send(...args)),
      setWindowOpenHandler: vi.fn(),
      on: vi.fn(),
      mainFrame: {},
      isDestroyed: () => this.destroyed,
    };
    setVibrancy = vi.fn((value: string | null) => {
      this.vibrancy = value;
    });
    setBackgroundMaterial = vi.fn((value: string) => {
      this.backgroundMaterial = value;
    });
    setBackgroundColor = vi.fn((value: string) => {
      this.backgroundColor = value;
    });
    invalidateShadow = vi.fn();
    constructor(options: Record<string, unknown> = {}) {
      this.options = options;
      this.windowNumber = ++electron.nextWindowNumber;
      this.vibrancy = options.vibrancy as string | undefined;
      this.backgroundMaterial = options.backgroundMaterial as string | undefined;
      this.backgroundColor = options.backgroundColor as string | undefined;
      electron.windows.push(this as unknown as FakeWindow);
      electron.liveWebContents.add(this.webContents);
    }
    setVisibleOnAllWorkspaces() {}
    getNativeWindowHandle() {
      const buf = Buffer.alloc(8);
      buf.writeBigUInt64LE(BigInt(0x10000 + this.windowNumber), 0);
      return buf;
    }
    getMediaSourceId() {
      return `window:${this.windowNumber}:0`;
    }
    on(event: string, handler: () => void) {
      this.handlers.set(event, handler);
    }
    once(event: string, handler: () => void) {
      this.handlers.set(event, handler);
    }
    async loadURL(url: string) {
      this.url = url;
      if (electron.loadURLHook) await electron.loadURLHook(this as unknown as FakeWindow, url);
    }
    isVisible() {
      return this.visible && !this.destroyed;
    }
    isDestroyed() {
      return this.destroyed;
    }
    show() {
      if (this.destroyed) return;
      this.visible = true;
      this.showCount += 1;
      const waiters = electron.showWaiters.splice(0);
      for (const resolve of waiters) resolve(this as unknown as FakeWindow);
    }
    hide() {
      this.visible = false;
      this.handlers.get("hide")?.();
    }
    focus() {}
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.visible = false;
      electron.liveWebContents.delete(this.webContents);
      this.handlers.get("closed")?.();
    }
    setBounds(bounds: FakeWindow["bounds"]) {
      this.bounds = bounds;
    }
  },
  Menu: {
    buildFromTemplate: electron.buildFromTemplate,
    setApplicationMenu: electron.setApplicationMenu,
  },
  nativeImage: {
    createFromPath: () => electron.image(electron.trayIcon),
    createFromBitmap: (buffer: Buffer) => electron.image(buffer.toString()),
    createEmpty: () => electron.image("empty"),
  },
  nativeTheme: {
    get shouldUseDarkColors() {
      return electron.dark;
    },
    get prefersReducedTransparency() {
      return electron.reducedTransparency;
    },
    get shouldUseHighContrastColors() {
      return electron.highContrast;
    },
    get inForcedColorsMode() {
      return electron.forcedColors;
    },
    on: (event: string, listener: () => void) => {
      if (event === "updated") electron.themeListeners.add(listener);
    },
    off: (event: string, listener: () => void) => {
      if (event === "updated") electron.themeListeners.delete(listener);
    },
  },
  screen: { getDisplayNearestPoint: () => ({ workArea: electron.workArea }) },
  shell: {},
  systemPreferences: {
    getAnimationSettings: () => ({ prefersReducedMotion: electron.reducedMotion }),
  },
  Tray: class {
    handlers = new Map<string, (...args: unknown[]) => void>();
    image: FakeImage;
    title?: string;
    tooltip?: string;
    contextMenu?: FakeTray["contextMenu"];
    popped: FakeTray["popped"] = [];
    constructor(image: FakeImage) {
      this.image = image;
      electron.trays.push(this as unknown as FakeTray);
    }
    on(event: string, handler: (...args: unknown[]) => void) {
      this.handlers.set(event, handler);
    }
    setImage(image: FakeImage) {
      this.image = image;
    }
    setTitle(title: string) {
      this.title = title;
    }
    setToolTip(tooltip: string) {
      this.tooltip = tooltip;
    }
    setContextMenu(menu: FakeTray["contextMenu"]) {
      this.contextMenu = menu;
    }
    popUpContextMenu(menu: FakeTray["popped"][number]) {
      this.popped.push(menu);
    }
    getBounds() {
      return { x: 1000, y: 0, width: 24, height: 24 };
    }
    isDestroyed() {
      return false;
    }
    destroy() {}
  },
}));
// The drawings themselves are tested in tray-icon-images.test.ts; here each state is a tag.
vi.mock("./tray-icon-images", async (original) => ({
  ...(await original<typeof import("./tray-icon-images")>()),
  runningFrame: (_mark: unknown, frame: number) => ({
    width: 44,
    height: 44,
    data: Buffer.from(`running-${frame}`),
  }),
  waitingImage: () => ({ width: 44, height: 44, data: Buffer.from("waiting") }),
}));

const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
function platform(value: string) {
  Object.defineProperty(process, "platform", { ...platformDescriptor, value });
}

function start(
  locale: SupportedLocale = "en-US",
  extra: {
    windowsAcrylicEnabled?: boolean;
    menubarGlass?: MacMenubarGlassBridge;
    systemVersion?: () => string;
  } = {},
) {
  const mainWindow = new BrowserWindow({ show: false });
  const showMainWindow = vi.fn();
  const shell = new ElectronNativeShell({
    mainWindow: () => mainWindow,
    preloadPath: "/test/preload",
    rendererUrl: (surface?: string) =>
      surface ? `http://localhost/test?surface=${surface}` : "http://localhost/test",
    trayIconPath: "/test/tray.png",
    locale,
    showMainWindow,
    requestQuit: vi.fn(),
    systemVersion: extra.systemVersion ?? (() => electron.systemVersion),
    ...extra,
  });
  shell.create();
  return { shell, showMainWindow, mainWindow };
}

function selection(window: BrowserWindow): Parameters<ElectronNativeShell["showSelectionMenu"]>[1] {
  return {
    frame: window.webContents.mainFrame,
    isEditable: false,
    selectionText: "selected message text",
    editFlags: {
      canUndo: false,
      canRedo: false,
      canCut: false,
      canCopy: true,
      canPaste: false,
      canDelete: false,
      canSelectAll: true,
      canEditRichly: false,
    },
    menuSourceType: "mouse",
  };
}

function submenu(label: string) {
  const template = electron.buildFromTemplate.mock.calls[0][0];
  const menu = template.find((item) => item.label === label)?.submenu;
  if (!Array.isArray(menu)) throw new Error(`Missing submenu: ${label}`);
  return menu;
}

beforeEach(() => {
  platform("darwin");
  vi.clearAllMocks();
  electron.osRelease = "24.5.0";
  electron.systemVersion = "15.5";
  electron.trayIcon = "";
  electron.reducedMotion = false;
  electron.dark = false;
  electron.reducedTransparency = false;
  electron.highContrast = false;
  electron.forcedColors = false;
  electron.themeListeners.clear();
  electron.childProcessGoneListeners.clear();
  electron.workArea = { x: 0, y: 25, width: 1440, height: 875 };
  electron.trays.length = 0;
  electron.windows.length = 0;
  electron.liveWebContents.clear();
  electron.nextWindowNumber = 1000;
  electron.loadURLHook = undefined;
  electron.showWaiters.length = 0;
});
afterEach(() => {
  Object.defineProperty(process, "platform", platformDescriptor);
});

describe("popover native material resolution", () => {
  it("picks vibrancy on macOS, gates Windows acrylic off until verified, and falls back to solid on GPU crash or a11y", () => {
    expect(WINDOWS_ACRYLIC_ENABLED).toBe(false);
    expect(isWindows11AcrylicSupported("10.0.22621")).toBe(true);
    expect(isWindows11AcrylicSupported("10.0.26100")).toBe(true);
    expect(isWindows11AcrylicSupported("10.0.22000")).toBe(false);
    expect(isWindows11AcrylicSupported("10.0.19045")).toBe(false);

    expect(
      resolvePopoverMaterial({
        platform: "darwin",
        osRelease: "25.0.0",
        systemVersion: "26.0",
        glassAvailable: true,
        reducedTransparency: false,
        highContrast: false,
        forcedColors: false,
      }),
    ).toBe("glass");
    expect(
      resolvePopoverMaterial({
        platform: "darwin",
        osRelease: "25.0.0",
        systemVersion: "26.0",
        glassAvailable: false,
        reducedTransparency: false,
        highContrast: false,
        forcedColors: false,
      }),
    ).toBe("vibrancy");
    expect(
      resolvePopoverMaterial({
        platform: "darwin",
        osRelease: "24.5.0",
        systemVersion: "15.5",
        glassAvailable: true,
        reducedTransparency: false,
        highContrast: false,
        forcedColors: false,
      }),
    ).toBe("vibrancy");
    expect(
      resolvePopoverMaterial({
        platform: "darwin",
        osRelease: "25.0.0",
        systemVersion: "26.0",
        glassAvailable: true,
        reducedTransparency: false,
        highContrast: false,
        forcedColors: false,
        gpuCrashed: true,
      }),
    ).toBe("solid");
    // Windows defaults to solid while WINDOWS_ACRYLIC_ENABLED is false.
    expect(
      resolvePopoverMaterial({
        platform: "win32",
        osRelease: "10.0.22621",
        reducedTransparency: false,
        highContrast: false,
        forcedColors: false,
      }),
    ).toBe("solid");
    // Preserved Windows 11 22H2+ Acrylic path when the feature switch is enabled.
    expect(
      resolvePopoverMaterial({
        platform: "win32",
        osRelease: "10.0.22621",
        reducedTransparency: false,
        highContrast: false,
        forcedColors: false,
        windowsAcrylicEnabled: true,
      }),
    ).toBe("acrylic");
    expect(
      resolvePopoverMaterial({
        platform: "win32",
        osRelease: "10.0.19045",
        reducedTransparency: false,
        highContrast: false,
        forcedColors: false,
        windowsAcrylicEnabled: true,
      }),
    ).toBe("solid");
    expect(
      resolvePopoverMaterial({
        platform: "darwin",
        osRelease: "24.5.0",
        reducedTransparency: true,
        highContrast: false,
        forcedColors: false,
      }),
    ).toBe("solid");
    expect(
      resolvePopoverMaterial({
        platform: "darwin",
        osRelease: "24.5.0",
        reducedTransparency: false,
        highContrast: false,
        forcedColors: false,
        gpuCrashed: true,
      }),
    ).toBe("solid");
    expect(
      resolvePopoverMaterial({
        platform: "win32",
        osRelease: "10.0.22621",
        reducedTransparency: false,
        highContrast: true,
        forcedColors: false,
        windowsAcrylicEnabled: true,
      }),
    ).toBe("solid");
    expect(
      resolvePopoverMaterial({
        platform: "win32",
        osRelease: "10.0.22621",
        reducedTransparency: false,
        highContrast: false,
        forcedColors: true,
        windowsAcrylicEnabled: true,
      }),
    ).toBe("solid");
  });
});

describe("native text selection menu", () => {
  it("opens the localized native Copy action for a main-window selection", () => {
    const { shell, mainWindow } = start();
    shell.setLocale("zh-CN");
    shell.showSelectionMenu(mainWindow, selection(mainWindow));

    expect(electron.buildFromTemplate).toHaveBeenLastCalledWith([{ role: "copy", label: "复制" }]);
    expect(electron.popup).toHaveBeenCalledExactlyOnceWith({
      window: mainWindow,
      frame: mainWindow.webContents.mainFrame,
      sourceType: "mouse",
    });
  });

  it("leaves empty, non-copyable, editable and embedded selections alone", () => {
    const { shell, mainWindow } = start();
    const params = selection(mainWindow);
    shell.showSelectionMenu(mainWindow, { ...params, selectionText: "  " });
    shell.showSelectionMenu(mainWindow, {
      ...params,
      editFlags: { ...params.editFlags, canCopy: false },
    });
    shell.showSelectionMenu(mainWindow, { ...params, isEditable: true });
    shell.showSelectionMenu(mainWindow, { ...params, frame: null });
    const other = new BrowserWindow({ show: false });
    shell.showSelectionMenu(mainWindow, { ...params, frame: other.webContents.mainFrame });
    shell.showSelectionMenu(other, selection(other));

    expect(electron.popup).not.toHaveBeenCalled();
  });
});

describe("native navigation shortcuts", () => {
  it.each(["zh-CN", "zh-Hant", "en-US", "ja-JP"] as const)(
    "dispatches the four primary destinations and retires 5 and 6 in %s",
    (locale) => {
      const { shell, showMainWindow } = start(locale);
      const items = submenu(shell.translate("menu.view")).filter((item) =>
        /^CmdOrCtrl\+[1-9]$/.test(item.accelerator ?? ""),
      );
      const entries = [
        { id: "home", label: "nav.workbench", restore_workbench: true },
        { id: "catalog", label: "nav.catalog" },
        { id: "insights", label: "nav.insights" },
        { id: "quota", label: "nav.quota" },
      ] as const;
      expect(items.map((item) => item.label)).toEqual(
        entries.map((entry) => shell.translate(entry.label)),
      );
      expect(items.map((item) => item.accelerator)).toEqual([
        "CmdOrCtrl+1",
        "CmdOrCtrl+2",
        "CmdOrCtrl+3",
        "CmdOrCtrl+4",
      ]);
      for (const item of items) Reflect.apply(item.click!, undefined, []);
      expect(electron.send.mock.calls).toEqual(
        entries.map((entry) => [
          "agentkib:navigate",
          {
            page: entry.id,
            settings_section: undefined,
            configure_popover: false,
            ...("restore_workbench" in entry ? { restore_workbench: true } : {}),
          },
        ]),
      );
      expect(showMainWindow).toHaveBeenCalledTimes(4);
    },
  );

  it.each(["win32", "linux"])("leaves keyboard navigation to the frontend on %s", (value) => {
    platform(value);
    start();
    expect(electron.setApplicationMenu).toHaveBeenCalledExactlyOnceWith(null);
    expect(electron.buildFromTemplate).not.toHaveBeenCalled();
    expect(electron.send).not.toHaveBeenCalled();
  });

  it("retains native refresh and workspace action commands", () => {
    const { shell } = start();
    for (const [section, accelerator] of [
      ["menu.file", "CmdOrCtrl+O"],
      ["menu.file", "CmdOrCtrl+Shift+O"],
      ["menu.view", "CmdOrCtrl+R"],
    ]) {
      const item = submenu(shell.translate(section)).find(
        (entry) => entry.accelerator === accelerator,
      );
      expect(item).toBeDefined();
      Reflect.apply(item!.click!, undefined, []);
    }
    expect(electron.send.mock.calls).toEqual([
      ["agentkib:app-command", { command: "add-workspace" }],
      ["agentkib:app-command", { command: "add-scan-root" }],
      ["agentkib:app-command", { command: "refresh-current" }],
    ]);
  });
});

describe("menu bar icon and popover", () => {
  const appName = "AgentKib";
  function startTray(
    value: string,
    extra: {
      windowsAcrylicEnabled?: boolean;
      menubarGlass?: MacMenubarGlassBridge;
      systemVersion?: () => string;
    } = {},
  ) {
    platform(value);
    electron.trayIcon = "idle";
    const started = start("en-US", extra);
    return { ...started, tray: electron.trays.at(-1)!, popover: () => electron.windows.at(-1)! };
  }
  const labels = (items: MenuItemConstructorOptions[]) =>
    items.map((item) => item.label ?? item.type);

  it("opens the popover on click with macOS vibrancy and keeps only open and quit for right click", async () => {
    const { shell, tray, popover, showMainWindow } = startTray("darwin");
    expect(tray.contextMenu).toBeUndefined();
    tray.handlers.get("right-click")!();
    expect(labels(tray.popped[0].items)).toEqual([
      shell.translate("tray.open", { appName }),
      "separator",
      shell.translate("tray.quit", { appName }),
    ]);
    Reflect.apply(tray.popped[0].items[0].click!, undefined, []);
    expect(showMainWindow).toHaveBeenCalledTimes(1);

    tray.handlers.get("click")!({}, tray.getBounds());
    await vi.waitFor(() => expect(popover().visible).toBe(true));
    expect(popover().url).toBe("http://localhost/test?surface=menubar");
    expect(popover().options).toMatchObject({
      vibrancy: "popover",
      visualEffectState: "active",
      backgroundColor: "#00000000",
      roundedCorners: true,
    });
    // Centred under the icon, 6 px below the macOS menu bar.
    expect(popover().bounds).toEqual({ x: 832, y: 30, width: 360, height: 320 });
    tray.handlers.get("click")!({}, tray.getBounds());
    await vi.waitFor(() => expect(popover().visible).toBe(false));
  });

  it("switches live between macOS vibrancy and solid D22 background when reduced transparency changes", async () => {
    const { shell, tray, popover } = startTray("darwin");
    tray.handlers.get("click")!({}, tray.getBounds());
    await vi.waitFor(() => expect(popover().visible).toBe(true));
    expect(popover().vibrancy).toBe("popover");

    electron.reducedTransparency = true;
    electron.emitThemeUpdate();
    expect(popover().setVibrancy).toHaveBeenLastCalledWith(null);
    expect(popover().setBackgroundColor).toHaveBeenLastCalledWith("#ffffff");
    expect(electron.send).toHaveBeenLastCalledWith("agentkib:popover-material-changed", "solid");

    electron.dark = true;
    electron.emitThemeUpdate();
    expect(popover().setBackgroundColor).toHaveBeenLastCalledWith("#16181d");

    electron.reducedTransparency = false;
    electron.emitThemeUpdate();
    expect(popover().setVibrancy).toHaveBeenLastCalledWith("popover");
    expect(popover().setBackgroundColor).toHaveBeenLastCalledWith("#00000000");
    expect(electron.send).toHaveBeenLastCalledWith("agentkib:popover-material-changed", "vibrancy");

    shell.destroy();
    expect(electron.themeListeners.size).toBe(0);
    expect(electron.childProcessGoneListeners.size).toBe(0);
  });

  it("switches live to solid after a GPU process crash while ignoring other child processes", async () => {
    const { shell, tray, popover } = startTray("darwin");
    tray.handlers.get("click")!({}, tray.getBounds());
    await vi.waitFor(() => expect(popover().visible).toBe(true));
    expect(popover().vibrancy).toBe("popover");
    electron.send.mockClear();

    // Non-GPU process crash leaves native vibrancy untouched.
    electron.emitChildProcessGone({ type: "Utility", reason: "crashed" });
    expect(popover().vibrancy).toBe("popover");
    expect(popover().setVibrancy).not.toHaveBeenCalled();
    expect(electron.send).not.toHaveBeenCalled();

    // GPU process crash switches popover live to solid and keeps it solid until restart.
    electron.emitChildProcessGone({ type: "GPU", reason: "crashed" });
    expect(popover().setVibrancy).toHaveBeenLastCalledWith(null);
    expect(popover().setBackgroundColor).toHaveBeenLastCalledWith("#ffffff");
    expect(electron.send).toHaveBeenLastCalledWith("agentkib:popover-material-changed", "solid");
    expect(shell.popoverMaterial()).toBe("solid");

    electron.dark = true;
    electron.emitThemeUpdate();
    expect(popover().setBackgroundColor).toHaveBeenLastCalledWith("#16181d");
    expect(shell.popoverMaterial()).toBe("solid");

    shell.destroy();
    expect(electron.childProcessGoneListeners.size).toBe(0);
  });

  it("follows the content's height within the 180–480 px bounds", async () => {
    const { shell, tray, popover } = startTray("darwin");
    tray.handlers.get("click")!({}, tray.getBounds());
    await vi.waitFor(() => expect(popover().visible).toBe(true));
    const sender = popover().webContents as never;
    shell.resizePopover(sender, 900);
    expect(popover().bounds?.height).toBe(480);
    shell.resizePopover(sender, 120);
    expect(popover().bounds?.height).toBe(180);
    // Only the popover's own page sizes it.
    shell.resizePopover({} as never, 400);
    expect(popover().bounds?.height).toBe(180);
  });

  it("shows a dot and the count while something waits", () => {
    const { shell, tray } = startTray("darwin");
    expect(tray.image.tag).toBe("idle");
    expect(tray.image.template).toBe(true);
    shell.setSessionStatus({ needsYou: 2, running: 1 });
    expect(tray.image.tag).toBe("waiting");
    expect(tray.title).toBe("2");
    expect(tray.tooltip).toBe(shell.translate("tray.tooltipNeedsYou", { appName, count: 2 }));
    shell.setSessionStatus({ needsYou: 0, running: 0 });
    expect(tray.image.tag).toBe("idle");
    expect(tray.title).toBe("");
    expect(tray.tooltip).toBe(shell.translate("tray.tooltip", { appName }));
  });

  it("turns the arc while a session runs, and holds it still when motion is reduced", () => {
    vi.useFakeTimers();
    try {
      const { shell, tray } = startTray("darwin");
      shell.setSessionStatus({ needsYou: 0, running: 1 });
      expect(tray.image.tag).toBe("running-0");
      expect(tray.tooltip).toBe(shell.translate("tray.tooltipRunning", { appName, count: 1 }));
      vi.advanceTimersByTime(125);
      expect(tray.image.tag).toBe("running-1");
      vi.advanceTimersByTime(125 * 11);
      expect(tray.image.tag).toBe("running-0");
      shell.setSessionStatus({ needsYou: 0, running: 0 });
      vi.advanceTimersByTime(1_000);
      expect(tray.image.tag).toBe("idle");
      electron.reducedMotion = true;
      shell.setSessionStatus({ needsYou: 0, running: 2 });
      expect(tray.image.tag).toBe("running-1");
      vi.advanceTimersByTime(1_000);
      expect(tray.image.tag).toBe("running-1");
      shell.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("lists what waits in Linux's native menu, which opens the home", () => {
    const { shell, tray, showMainWindow } = startTray("linux");
    shell.setSessionStatus({ needsYou: 3, running: 0 });
    const items = tray.contextMenu!.items;
    expect(labels(items)).toEqual([
      shell.translate("tray.open", { appName }),
      shell.translate("tray.needsYou", { count: 3 }),
      "separator",
      shell.translate("tray.quit", { appName }),
    ]);
    Reflect.apply(items[1].click!, undefined, []);
    expect(electron.send).toHaveBeenCalledWith("agentkib:navigate", {
      page: "home",
      configure_popover: false,
    });
    expect(tray.title).toBeUndefined();
    tray.handlers.get("click")!();
    expect(showMainWindow).toHaveBeenCalledTimes(2);
    shell.setSessionStatus({ needsYou: 0, running: 0 });
    expect(labels(tray.contextMenu!.items)).toEqual([
      shell.translate("tray.open", { appName }),
      "separator",
      shell.translate("tray.quit", { appName }),
    ]);
  });

  it("uses solid D22 background by default on Windows 11 with 8 px taskbar gap while acrylic is gated off", async () => {
    electron.osRelease = "10.0.22621";
    const { shell, tray, popover } = startTray("win32");
    electron.workArea = { x: 0, y: 0, width: 1920, height: 1040 };
    shell.setSessionStatus({ needsYou: 1, running: 0 });
    expect(tray.title).toBeUndefined();
    expect(tray.image.tag).toBe("waiting");
    expect(tray.tooltip).toBe(shell.translate("tray.tooltipNeedsYou", { appName, count: 1 }));
    tray.handlers.get("click")!({}, { x: 1800, y: 1045, width: 24, height: 30 });
    await vi.waitFor(() => expect(popover().visible).toBe(true));
    expect(popover().options.backgroundMaterial).toBeUndefined();
    expect(popover().options.backgroundColor).toBe("#ffffff");
    expect(popover().bounds).toEqual({ x: 1552, y: 717, width: 360, height: 320 });
  });

  it("opens the popover above a Windows 11 taskbar with acrylic material when the switch is enabled", async () => {
    electron.osRelease = "10.0.22621";
    const { tray, popover } = startTray("win32", { windowsAcrylicEnabled: true });
    electron.workArea = { x: 0, y: 0, width: 1920, height: 1040 };
    tray.handlers.get("click")!({}, { x: 1800, y: 1045, width: 24, height: 30 });
    await vi.waitFor(() => expect(popover().visible).toBe(true));
    expect(popover().options).toMatchObject({
      backgroundMaterial: "acrylic",
      backgroundColor: "#00000000",
    });
    expect(popover().bounds).toEqual({ x: 1552, y: 717, width: 360, height: 320 });

    electron.highContrast = true;
    electron.emitThemeUpdate();
    expect(popover().setBackgroundMaterial).toHaveBeenLastCalledWith("none");
    expect(popover().setBackgroundColor).toHaveBeenLastCalledWith("#ffffff");
    expect(electron.send).toHaveBeenLastCalledWith("agentkib:popover-material-changed", "solid");
  });

  it("falls back to solid D22 background on Windows 10 even when the acrylic switch is enabled", async () => {
    electron.osRelease = "10.0.19045";
    electron.dark = true;
    const { tray, popover } = startTray("win32", { windowsAcrylicEnabled: true });
    electron.workArea = { x: 0, y: 0, width: 1920, height: 1040 };
    tray.handlers.get("click")!({}, { x: 1800, y: 1045, width: 24, height: 30 });
    await vi.waitFor(() => expect(popover().visible).toBe(true));
    expect(popover().options.backgroundMaterial).toBeUndefined();
    expect(popover().options.backgroundColor).toBe("#16181d");
  });

  it("opens the main window at the page the popover asks for", async () => {
    const { shell, tray, popover, showMainWindow } = startTray("darwin");
    tray.handlers.get("click")!({}, tray.getBounds());
    await vi.waitFor(() => expect(popover().visible).toBe(true));
    shell.openMainWindow({ page: "sessions", session_id: "s1", configure_popover: false });
    expect(popover().visible).toBe(false);
    expect(showMainWindow).toHaveBeenCalledTimes(1);
    expect(electron.send).toHaveBeenCalledWith("agentkib:navigate", {
      page: "sessions",
      session_id: "s1",
      configure_popover: false,
    });
  });

  it("keeps macOS 15 (Darwin 24) on vibrancy without ever loading the native glass bridge", async () => {
    electron.osRelease = "24.5.0";
    electron.systemVersion = "15.5";
    const glassBridge: MacMenubarGlassBridge = {
      isEligible: vi.fn(() => true),
      attach: vi.fn(() => true),
      detach: vi.fn(() => true),
    };
    const { shell, tray } = startTray("darwin", { menubarGlass: glassBridge });
    const shown = electron.waitForNextShow();
    tray.handlers.get("click")!({}, tray.getBounds());
    const win = await shown;

    expect(shell.popoverMaterial()).toBe("vibrancy");
    expect(win.options).toMatchObject({ vibrancy: "popover", roundedCorners: true });
    expect(win.options.transparent).toBeUndefined();
    expect(glassBridge.isEligible).not.toHaveBeenCalled();
    expect(glassBridge.attach).not.toHaveBeenCalled();
    shell.destroy();
  });

  it("creates a transparent glass popover on macOS 26, attaches before show, and refreshes shadow on resize", async () => {
    electron.osRelease = "25.0.0";
    electron.systemVersion = "26.1";
    const events: string[] = [];
    const glassBridge: MacMenubarGlassBridge = {
      isEligible: vi.fn(() => true),
      attach: vi.fn((win) => {
        events.push(`attach:visible=${win.isVisible()}`);
        return true;
      }),
      detach: vi.fn(() => true),
    };
    const { shell, tray } = startTray("darwin", { menubarGlass: glassBridge });
    const shown = electron.waitForNextShow();
    tray.handlers.get("click")!({}, tray.getBounds());
    const win = await shown;

    expect(win.options).toMatchObject({
      transparent: true,
      roundedCorners: false,
      hasShadow: true,
      backgroundColor: "#00000000",
    });
    expect(win.options.vibrancy).toBeUndefined();
    expect(events).toEqual(["attach:visible=false"]);
    expect(glassBridge.attach).toHaveBeenCalledWith(win, 24);
    expect(win.invalidateShadow).toHaveBeenCalled();

    win.invalidateShadow.mockClear();
    shell.resizePopover(win.webContents as never, 410);
    expect(win.bounds?.height).toBe(410);
    expect(win.invalidateShadow).toHaveBeenCalledTimes(1);
    shell.destroy();
    expect(glassBridge.detach).toHaveBeenCalledWith(win);
  });

  it("replaces an unbacked transparent glass window with vibrancy before show when attach returns false", async () => {
    electron.osRelease = "25.0.0";
    electron.systemVersion = "26.1";
    const glassBridge: MacMenubarGlassBridge = {
      isEligible: vi.fn(() => true),
      attach: vi.fn(() => false),
      detach: vi.fn(() => false),
    };
    const { shell, tray } = startTray("darwin", { menubarGlass: glassBridge });
    const shown = electron.waitForNextShow();
    tray.handlers.get("click")!({}, tray.getBounds());
    const win = await shown;

    // First window was transparent glass, destroyed before ever being shown.
    const discardedGlassWin = electron.windows[1];
    expect(discardedGlassWin.options.transparent).toBe(true);
    expect(discardedGlassWin.destroyed).toBe(true);
    expect(discardedGlassWin.showCount).toBe(0);

    // Shown window is standard vibrancy and subsequent opens never retry glass.
    expect(win.options).toMatchObject({ vibrancy: "popover", roundedCorners: true });
    expect(win.options.transparent).toBeUndefined();
    expect(shell.popoverMaterial()).toBe("vibrancy");
    expect(glassBridge.attach).toHaveBeenCalledTimes(1);

    win.hide();
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 1_000);
    try {
      const shownAgain = electron.waitForNextShow();
      tray.handlers.get("click")!({}, tray.getBounds());
      const secondOpen = await shownAgain;
      expect(secondOpen).toBe(win);
      expect(glassBridge.attach).toHaveBeenCalledTimes(1);
    } finally {
      vi.restoreAllMocks();
      shell.destroy();
    }
  });

  it("immediately detaches native glass and swaps to a solid window when reduced transparency or increased contrast turns on while visible, while coalescing burst updates and deferring solid->glass", async () => {
    electron.osRelease = "25.0.0";
    electron.systemVersion = "26.1";
    const glassBridge: MacMenubarGlassBridge = {
      isEligible: vi.fn(() => true),
      attach: vi.fn(() => true),
      detach: vi.fn(() => true),
    };
    const { shell, tray } = startTray("darwin", { menubarGlass: glassBridge });
    const firstShow = electron.waitForNextShow();
    tray.handlers.get("click")!({}, tray.getBounds());
    const glassWin = await firstShow;
    const countAfterGlassOpen = electron.windows.length;
    electron.send.mockClear();

    // Hold the replacement solid window's loadURL so burst theme updates arrive during rebuild.
    let releaseSolidLoad!: () => void;
    electron.loadURLHook = () =>
      new Promise<void>((resolve) => {
        releaseSolidLoad = resolve;
      });

    // While visible, enabling reduced transparency immediately detaches NSGlassEffectView and tears
    // down the transparent window without ever calling setVibrancy or setBackgroundColor on it.
    const solidShow = electron.waitForNextShow();
    electron.reducedTransparency = true;
    electron.emitThemeUpdate();
    expect(glassWin.destroyed).toBe(true);
    expect(glassWin.setVibrancy).not.toHaveBeenCalled();
    expect(glassWin.setBackgroundColor).not.toHaveBeenCalled();
    expect(glassBridge.detach).toHaveBeenCalledTimes(1);
    expect(glassBridge.detach).toHaveBeenCalledWith(glassWin);
    expect(electron.windows.length).toBe(countAfterGlassOpen + 1);

    // Burst dark/light/contrast updates while loading update the replacement in place without rebuilding again.
    electron.dark = true;
    electron.emitThemeUpdate();
    electron.dark = false;
    electron.emitThemeUpdate();
    expect(electron.windows.length).toBe(countAfterGlassOpen + 1);

    releaseSolidLoad();
    const solidWin = await solidShow;
    expect(solidWin.visible).toBe(true);
    expect(solidWin.options.transparent).toBeUndefined();
    expect(solidWin.options).toMatchObject({
      roundedCorners: true,
      backgroundColor: "#ffffff",
    });

    // Turning reduced transparency off while standard solid window is visible never leaks "glass" to it;
    // the solid->glass upgrade stays deferred until the next hidden open while main window updates live.
    electron.send.mockClear();
    solidWin.webContents.send.mockClear();
    electron.reducedTransparency = false;
    electron.emitThemeUpdate();
    expect(solidWin.destroyed).toBe(false);
    expect(solidWin.webContents.send).not.toHaveBeenCalled();
    expect(electron.send).toHaveBeenCalledExactlyOnceWith("agentkib:liquid-glass-changed", {
      supported: true,
      enabled: true,
      active: true,
    });
    expect(shell.activePopoverMaterial()).toBe("solid");

    // Reopen as glass, then verify enabling increased contrast while visible also immediately detaches and swaps to solid.
    solidWin.hide();
    electron.loadURLHook = undefined;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 1_000);
    try {
      const glassAgainShow = electron.waitForNextShow();
      tray.handlers.get("click")!({}, tray.getBounds());
      const glassWin2 = await glassAgainShow;
      expect(glassWin2.options.transparent).toBe(true);

      const contrastSolidShow = electron.waitForNextShow();
      electron.highContrast = true;
      electron.emitThemeUpdate();
      expect(glassWin2.destroyed).toBe(true);
      expect(glassBridge.detach).toHaveBeenCalledWith(glassWin2);
      const contrastSolidWin = await contrastSolidShow;
      expect(contrastSolidWin.visible).toBe(true);
      expect(contrastSolidWin.options.transparent).toBeUndefined();
      expect(contrastSolidWin.options).toMatchObject({
        roundedCorners: true,
        backgroundColor: "#ffffff",
      });

      // Hidden glass window detaches immediately when reduced transparency turns on without eagerly creating a window.
      contrastSolidWin.hide();
      electron.highContrast = false;
      nowSpy.mockReturnValue(Date.now() + 2_000);
      const glassThirdShow = electron.waitForNextShow();
      tray.handlers.get("click")!({}, tray.getBounds());
      const glassWin3 = await glassThirdShow;
      glassWin3.hide();
      const countBeforeHiddenSwitch = electron.windows.length;
      electron.reducedTransparency = true;
      electron.emitThemeUpdate();
      electron.dark = true;
      electron.emitThemeUpdate();
      electron.dark = false;
      electron.emitThemeUpdate();
      expect(glassWin3.destroyed).toBe(true);
      expect(glassBridge.detach).toHaveBeenCalledWith(glassWin3);
      expect(electron.windows.length).toBe(countBeforeHiddenSwitch);
    } finally {
      nowSpy.mockRestore();
      shell.destroy();
    }
  });

  it("serializes concurrent popover creation and guards against destruction during loadURL", async () => {
    electron.osRelease = "25.0.0";
    electron.systemVersion = "26.1";
    const glassBridge: MacMenubarGlassBridge = {
      isEligible: vi.fn(() => true),
      attach: vi.fn(() => true),
      detach: vi.fn(() => true),
    };
    const { shell, tray } = startTray("darwin", { menubarGlass: glassBridge });

    let releaseLoad!: () => void;
    electron.loadURLHook = () =>
      new Promise<void>((resolve) => {
        releaseLoad = resolve;
      });

    const shown = electron.waitForNextShow();
    tray.handlers.get("click")!({}, tray.getBounds());
    tray.handlers.get("click")!({}, tray.getBounds());
    // Only 1 popover window created (plus 1 main window).
    expect(electron.windows.length).toBe(2);
    releaseLoad();
    const win = await shown;
    expect(win.visible).toBe(true);
    expect(electron.windows.length).toBe(2);

    // Now test GPU crash while loadURL is in flight on a new glass window.
    shell.destroy();
    const { shell: shell2, tray: tray2 } = startTray("darwin", { menubarGlass: glassBridge });
    let releaseStaleLoad!: () => void;
    electron.loadURLHook = () =>
      new Promise<void>((resolve) => {
        releaseStaleLoad = resolve;
      });
    tray2.handlers.get("click")!({}, tray2.getBounds());
    const inFlightWin = electron.windows.at(-1)!;
    electron.emitChildProcessGone({ type: "GPU", reason: "crashed" });
    expect(inFlightWin.destroyed).toBe(true);
    releaseStaleLoad();
    await Promise.resolve();
    expect(inFlightWin.showCount).toBe(0);

    // Also confirm a rejected loadURL cleans up cleanly without showing the window.
    electron.loadURLHook = () => Promise.reject(new Error("ERR_FAILED"));
    const countBeforeReject = electron.windows.length;
    tray2.handlers.get("click")!({}, tray2.getBounds());
    await Promise.resolve();
    await Promise.resolve();
    const rejectedWin = electron.windows[countBeforeReject];
    expect(rejectedWin.destroyed).toBe(true);
    expect(rejectedWin.showCount).toBe(0);
    shell2.destroy();
  });

  it("keeps the in-flight creation serialized across glass attach failure rebuild so a second click joins without showing early", async () => {
    electron.osRelease = "25.0.0";
    electron.systemVersion = "26.1";
    const glassBridge: MacMenubarGlassBridge = {
      isEligible: vi.fn(() => true),
      attach: vi.fn(() => false),
      detach: vi.fn(() => false),
    };
    const { shell, tray } = startTray("darwin", { menubarGlass: glassBridge });

    let loadCalls = 0;
    let releaseVibrancyLoad!: () => void;
    electron.loadURLHook = () => {
      loadCalls += 1;
      if (loadCalls === 1) return Promise.resolve();
      return new Promise<void>((resolve) => {
        releaseVibrancyLoad = resolve;
      });
    };

    const shown = electron.waitForNextShow();
    // First click creates glass window, attach fails, and rebuilds a vibrancy window whose loadURL stays pending.
    tray.handlers.get("click")!({}, tray.getBounds());
    await vi.waitFor(() => expect(loadCalls).toBe(2));

    const vibrancyWin = electron.windows.at(-1)!;
    expect(vibrancyWin.options.vibrancy).toBe("popover");
    expect(vibrancyWin.showCount).toBe(0);

    // Second click during the vibrancy rebuild must join the same in-flight creation and not show early.
    tray.handlers.get("click")!({}, tray.getBounds());
    await Promise.resolve();
    expect(vibrancyWin.showCount).toBe(0);
    expect(vibrancyWin.visible).toBe(false);

    releaseVibrancyLoad();
    const win = await shown;
    await Promise.resolve();
    await Promise.resolve();
    expect(win).toBe(vibrancyWin);
    expect(win.visible).toBe(true);
    expect(win.showCount).toBe(1);
    shell.destroy();
  });

  it("immediately destroys a glass popover on GPU crash and opens a solid window next time", async () => {
    electron.osRelease = "25.0.0";
    electron.systemVersion = "26.1";
    const glassBridge: MacMenubarGlassBridge = {
      isEligible: vi.fn(() => true),
      attach: vi.fn(() => true),
      detach: vi.fn(() => true),
    };
    const { shell, tray } = startTray("darwin", { menubarGlass: glassBridge });
    const firstShow = electron.waitForNextShow();
    tray.handlers.get("click")!({}, tray.getBounds());
    const glassWin = await firstShow;

    electron.emitChildProcessGone({ type: "GPU", reason: "crashed" });
    expect(glassWin.destroyed).toBe(true);
    expect(glassBridge.detach).toHaveBeenCalledWith(glassWin);
    expect(shell.popoverMaterial()).toBe("solid");

    const secondShow = electron.waitForNextShow();
    tray.handlers.get("click")!({}, tray.getBounds());
    const solidWin = await secondShow;
    expect(solidWin.options.transparent).toBeUndefined();
    expect(solidWin.options).toMatchObject({
      roundedCorners: true,
      backgroundColor: "#ffffff",
    });
    expect(glassBridge.attach).toHaveBeenCalledTimes(1);
    shell.destroy();
  });

  it("keeps live BrowserWindow and webContents counts constant across 20 glass<->solid rebuild cycles", async () => {
    electron.osRelease = "25.0.0";
    electron.systemVersion = "26.1";
    const glassBridge: MacMenubarGlassBridge = {
      isEligible: vi.fn(() => true),
      attach: vi.fn(() => true),
      detach: vi.fn(() => true),
    };
    const { shell, tray } = startTray("darwin", { menubarGlass: glassBridge });
    let clock = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    try {
      for (let cycle = 0; cycle < 20; cycle += 1) {
        electron.reducedTransparency = cycle % 2 === 1;
        electron.emitThemeUpdate();
        const shown = electron.waitForNextShow();
        tray.handlers.get("click")!({}, tray.getBounds());
        const active = await shown;

        const liveWindows = electron.windows.filter((win) => !win.destroyed);
        expect(liveWindows).toHaveLength(2);
        expect(electron.liveWebContents.size).toBe(2);
        if (cycle % 2 === 0) expect(active.options.transparent).toBe(true);
        else expect(active.options.transparent).toBeUndefined();

        active.hide();
        clock += 500;
      }
      expect(glassBridge.attach).toHaveBeenCalledTimes(10);
      expect(glassBridge.detach).toHaveBeenCalledTimes(10);
    } finally {
      nowSpy.mockRestore();
      shell.destroy();
    }
    expect(electron.windows.filter((win) => !win.destroyed)).toHaveLength(1);
    expect(electron.liveWebContents.size).toBe(1);
  });

  it("re-checks material after loadURL before attach when reduced transparency turns on mid-load, without poisoning glass recovery", async () => {
    electron.osRelease = "25.0.0";
    electron.systemVersion = "26.1";
    let shouldFailAttach = true;
    const glassBridge: MacMenubarGlassBridge = {
      isEligible: vi.fn(() => true),
      attach: vi.fn(() => !shouldFailAttach),
      detach: vi.fn(() => true),
    };
    const { shell, tray } = startTray("darwin", { menubarGlass: glassBridge });

    let loadCalls = 0;
    let releaseFirstGlassLoad!: () => void;
    let releaseSolidLoad!: () => void;
    electron.loadURLHook = () => {
      loadCalls += 1;
      if (loadCalls === 1) {
        return new Promise<void>((resolve) => {
          releaseFirstGlassLoad = resolve;
        });
      }
      if (loadCalls === 2) {
        return new Promise<void>((resolve) => {
          releaseSolidLoad = resolve;
        });
      }
      return Promise.resolve();
    };

    const firstShow = electron.waitForNextShow();
    tray.handlers.get("click")!({}, tray.getBounds());
    await vi.waitFor(() => expect(loadCalls).toBe(1));
    const discardedGlassWin = electron.windows.at(-1)!;
    expect(discardedGlassWin.options.transparent).toBe(true);

    // Enable Reduced Transparency before the initial glass window finishes loading.
    electron.reducedTransparency = true;
    electron.emitThemeUpdate();
    releaseFirstGlassLoad();
    await vi.waitFor(() => expect(loadCalls).toBe(2));

    // Native attach/detach must never have been invoked on the abandoned unattached glass window.
    expect(glassBridge.attach).not.toHaveBeenCalled();
    expect(glassBridge.detach).not.toHaveBeenCalled();
    expect(discardedGlassWin.destroyed).toBe(true);
    expect(discardedGlassWin.showCount).toBe(0);

    // A second click while the replacement solid window is loading stays serialized.
    const solidWin = electron.windows.at(-1)!;
    tray.handlers.get("click")!({}, tray.getBounds());
    await Promise.resolve();
    expect(solidWin.showCount).toBe(0);

    releaseSolidLoad();
    const shownSolid = await firstShow;
    expect(shownSolid).toBe(solidWin);
    expect(shownSolid.options.transparent).toBeUndefined();
    expect(shownSolid.options.backgroundColor).toBe("#ffffff");
    expect(shownSolid.showCount).toBe(1);

    // Turning Reduced Transparency back off recovers native glass on the next open.
    shownSolid.hide();
    shouldFailAttach = false;
    electron.reducedTransparency = false;
    electron.emitThemeUpdate();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 1_000);
    try {
      const glassShow = electron.waitForNextShow();
      tray.handlers.get("click")!({}, tray.getBounds());
      const recoveredGlass = await glassShow;
      expect(recoveredGlass.options.transparent).toBe(true);
      expect(glassBridge.attach).toHaveBeenCalledTimes(1);
      expect(glassBridge.attach).toHaveBeenCalledWith(recoveredGlass, 24);
    } finally {
      nowSpy.mockRestore();
      shell.destroy();
    }
  });

  it("rebuilds a loading standard solid window into native glass before first show when reduced transparency turns off mid-load", async () => {
    electron.osRelease = "25.0.0";
    electron.systemVersion = "26.1";
    electron.reducedTransparency = true;
    const glassBridge: MacMenubarGlassBridge = {
      isEligible: vi.fn(() => true),
      attach: vi.fn(() => true),
      detach: vi.fn(() => true),
    };
    const { shell, tray } = startTray("darwin", { menubarGlass: glassBridge });

    let loadCalls = 0;
    let releaseSolidLoad!: () => void;
    let releaseGlassLoad!: () => void;
    electron.loadURLHook = () => {
      loadCalls += 1;
      if (loadCalls === 1) {
        return new Promise<void>((resolve) => {
          releaseSolidLoad = resolve;
        });
      }
      return new Promise<void>((resolve) => {
        releaseGlassLoad = resolve;
      });
    };

    const firstShow = electron.waitForNextShow();
    tray.handlers.get("click")!({}, tray.getBounds());
    await vi.waitFor(() => expect(loadCalls).toBe(1));
    const discardedSolidWin = electron.windows.at(-1)!;
    expect(discardedSolidWin.options.transparent).toBeUndefined();

    // Disable Reduced Transparency while the initial solid window is still loading.
    electron.reducedTransparency = false;
    electron.emitThemeUpdate();
    releaseSolidLoad();
    await vi.waitFor(() => expect(loadCalls).toBe(2));

    expect(discardedSolidWin.destroyed).toBe(true);
    expect(discardedSolidWin.showCount).toBe(0);
    expect(glassBridge.detach).not.toHaveBeenCalled();

    // Second click during the replacement glass window load stays serialized.
    const glassWin = electron.windows.at(-1)!;
    expect(glassWin.options.transparent).toBe(true);
    tray.handlers.get("click")!({}, tray.getBounds());
    await Promise.resolve();
    expect(glassWin.showCount).toBe(0);

    releaseGlassLoad();
    const shownGlass = await firstShow;
    expect(shownGlass).toBe(glassWin);
    expect(shownGlass.options.transparent).toBe(true);
    expect(shownGlass.showCount).toBe(1);
    expect(glassBridge.attach).toHaveBeenCalledTimes(1);
    expect(glassBridge.attach).toHaveBeenCalledWith(glassWin, 24);
    shell.destroy();
    expect(glassBridge.detach).toHaveBeenCalledTimes(1);
    expect(glassBridge.detach).toHaveBeenCalledWith(glassWin);
  });

  it("never calls detach or cold-loads the native glass dylib when a GPU crash destroys an unattached glass window during loadURL", async () => {
    electron.osRelease = "25.0.0";
    electron.systemVersion = "26.1";
    const loadLibrary = vi.fn(() => ({
      attach: vi.fn(() => 1),
      detach: vi.fn(() => 1),
    }));
    const realBridge = createMacMenubarGlassBridge({
      platform: "darwin",
      systemVersion: () => "26.1",
      env: {},
      appVersion: () => "0.37.9",
      userDataDir: () => undefined,
      loadLibrary,
    });
    const detachSpy = vi.spyOn(realBridge, "detach");
    const { shell, tray } = startTray("darwin", { menubarGlass: realBridge });

    let releaseLoad!: () => void;
    electron.loadURLHook = () =>
      new Promise<void>((resolve) => {
        releaseLoad = resolve;
      });

    tray.handlers.get("click")!({}, tray.getBounds());
    const inFlightGlassWin = electron.windows.at(-1)!;
    expect(inFlightGlassWin.options.transparent).toBe(true);

    electron.emitChildProcessGone({ type: "GPU", reason: "crashed" });
    expect(inFlightGlassWin.destroyed).toBe(true);
    expect(detachSpy).not.toHaveBeenCalled();
    expect(loadLibrary).not.toHaveBeenCalled();

    releaseLoad();
    await Promise.resolve();
    await Promise.resolve();
    expect(inFlightGlassWin.showCount).toBe(0);
    expect(loadLibrary).not.toHaveBeenCalled();
    shell.destroy();
  });

  it("steps down from glass to vibrancy and broadcasts to the main window when Liquid Glass is toggled off on macOS 26+", async () => {
    electron.osRelease = "25.0.0";
    electron.systemVersion = "26.1";
    const glassBridge: MacMenubarGlassBridge = {
      isEligible: vi.fn(() => true),
      attach: vi.fn(() => true),
      detach: vi.fn(() => true),
    };
    const { shell, tray, mainWindow } = startTray("darwin", { menubarGlass: glassBridge });
    const mainSend = (mainWindow as unknown as FakeWindow).webContents.send;
    expect(mainSend).toHaveBeenCalledExactlyOnceWith("agentkib:liquid-glass-changed", {
      supported: true,
      enabled: true,
      active: true,
    });
    expect(shell.liquidGlassSettings()).toEqual({
      supported: true,
      enabled: true,
      active: true,
    });
    expect(shell.popoverMaterial()).toBe("glass");

    const firstShow = electron.waitForNextShow();
    tray.handlers.get("click")!({}, tray.getBounds());
    const glassWin = await firstShow;
    glassWin.hide();
    mainSend.mockClear();

    const off = shell.setLiquidGlassEnabled(false);
    expect(off).toEqual({
      supported: true,
      enabled: false,
      active: false,
    });
    expect(shell.popoverMaterial()).toBe("vibrancy");
    expect(glassBridge.detach).toHaveBeenCalledWith(glassWin);
    expect(glassWin.destroyed).toBe(true);
    expect(mainSend).toHaveBeenCalledExactlyOnceWith("agentkib:liquid-glass-changed", off);
    shell.destroy();
  });
});
