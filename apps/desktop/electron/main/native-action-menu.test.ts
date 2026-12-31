import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserWindow, IpcMainInvokeEvent, MenuItemConstructorOptions } from "electron";
import { createLiquidGlassPreferencesStore } from "./floating-glass-window";
import {
  NATIVE_MENU_MAX_ACCELERATOR_LENGTH,
  NATIVE_MENU_MAX_DEPTH,
  NATIVE_MENU_MAX_ID_LENGTH,
  NATIVE_MENU_MAX_ITEMS,
  NATIVE_MENU_MAX_LABEL_LENGTH,
} from "@agentkib/ui/native-menu-bounds";
import {
  MAX_ACCELERATOR_LENGTH,
  MAX_ID_LENGTH,
  MAX_LABEL_LENGTH,
  MAX_MENU_DEPTH,
  MAX_MENU_ITEMS,
  buildActionMenuTemplate,
  popupNativeActionMenu,
  registerNativeShellIpc,
  resolveNativeMenuIcon,
} from "./native-action-menu";

const electronState = vi.hoisted(() => {
  const createImage = (initialTag = "") => {
    const img = {
      tag: initialTag,
      template: false,
      isEmpty: () => img.tag.length === 0,
      addRepresentation: ({ dataURL }: { dataURL?: string }) => {
        if (dataURL) img.tag = dataURL;
      },
      setTemplateImage: (value: boolean) => {
        img.template = value;
      },
    };
    return img;
  };
  return {
    createImage,
    getPathImpl: (() => undefined) as (name: string) => string | undefined,
    windowsBySender: new Map<object, BrowserWindow>(),
    lastTemplate: [] as MenuItemConstructorOptions[],
    popupHandler: undefined as
      | ((
          template: MenuItemConstructorOptions[],
          options: { callback?: () => void; x?: number; y?: number },
        ) => void)
      | undefined,
  };
});

vi.mock("electron", () => ({
  app: {
    getPath: (name: string) => electronState.getPathImpl(name),
    getVersion: () => "0.38.0",
  },
  BrowserWindow: {
    fromWebContents: (sender: object) => electronState.windowsBySender.get(sender),
  },
  Menu: {
    buildFromTemplate: vi.fn((template: MenuItemConstructorOptions[]) => {
      electronState.lastTemplate = template;
      return {
        items: template,
        popup: vi.fn((options: { callback?: () => void; x?: number; y?: number }) => {
          if (electronState.popupHandler) {
            electronState.popupHandler(template, options);
          } else {
            options.callback?.();
          }
        }),
      };
    }),
  },
  nativeImage: {
    createEmpty: () => electronState.createImage(""),
    createMenuSymbol: vi.fn((symbol: string) => electronState.createImage(`sf:${symbol}`)),
  },
}));

describe("LiquidGlassPreferencesStore", () => {
  let userDataDir: string;

  beforeEach(() => {
    userDataDir = mkdtempSync(path.join(os.tmpdir(), "agentkib-liquid-glass-prefs-"));
  });

  afterEach(() => {
    rmSync(userDataDir, { recursive: true, force: true });
  });

  it("defaults to enabled on macOS 26+, persists user toggles across reloads, and stays unchecked/inactive on unsupported hosts", () => {
    const store = createLiquidGlassPreferencesStore({ userDataDir: () => userDataDir });
    expect(
      store.resolve({
        supported: true,
        reducedTransparency: false,
        highContrast: false,
        forcedColors: false,
        gpuCrashed: false,
      }),
    ).toEqual({ supported: true, enabled: true, active: true });

    expect(
      store.resolve({
        supported: false,
        reducedTransparency: false,
        highContrast: false,
        forcedColors: false,
        gpuCrashed: false,
      }),
    ).toEqual({ supported: false, enabled: false, active: false });

    store.setEnabled(false);
    const reloaded = createLiquidGlassPreferencesStore({ userDataDir: () => userDataDir });
    expect(reloaded.isEnabled()).toBe(false);
    expect(
      reloaded.resolve({
        supported: true,
        reducedTransparency: false,
        highContrast: false,
        forcedColors: false,
        gpuCrashed: false,
      }),
    ).toEqual({ supported: true, enabled: false, active: false });

    reloaded.setEnabled(true);
    expect(
      reloaded.resolve({
        supported: true,
        reducedTransparency: true,
        highContrast: false,
        forcedColors: false,
        gpuCrashed: false,
      }),
    ).toEqual({ supported: true, enabled: true, active: false });

    // S4: When userDataDir is occupied by a regular file, setEnabled throws without mutating stored state.
    const blockedFile = path.join(userDataDir, "occupied-file");
    writeFileSync(blockedFile, "occupied", "utf8");
    const unpersisted = createLiquidGlassPreferencesStore({ userDataDir: () => blockedFile });
    expect(() => unpersisted.setEnabled(false)).toThrow();
    expect(unpersisted.isEnabled()).toBe(true);

    // S4: If app.getPath("userData") itself throws during write, setEnabled propagates the error rather than mutating memory only.
    electronState.getPathImpl = () => {
      throw new Error("userData path unavailable");
    };
    try {
      const defaultPathStore = createLiquidGlassPreferencesStore();
      expect(() => defaultPathStore.setEnabled(false)).toThrow(/userData path unavailable/);
      expect(defaultPathStore.isEnabled()).toBe(true);
    } finally {
      electronState.getPathImpl = () => undefined;
    }
  });
});

describe("native-action-menu", () => {
  beforeEach(() => {
    electronState.windowsBySender.clear();
    electronState.lastTemplate = [];
    electronState.popupHandler = undefined;
  });

  it("sanitizes items, trims redundant separators, attaches template PNG icons, and resolves selected IDs", async () => {
    const pngUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ";
    const selected: string[] = [];
    const template = buildActionMenuTemplate(
      [
        { type: "separator" },
        {
          id: "rename",
          label: "重命名",
          accelerator: "R",
          iconDataUrl: pngUrl,
        },
        { type: "separator" },
        { type: "separator" },
        {
          id: "pin",
          type: "checkbox",
          label: "固定到顶部",
          checked: true,
        },
        {
          type: "submenu",
          label: "在终端中继续",
          submenu: [{ id: "term-copy", label: "复制恢复命令" }, { type: "separator" }],
        },
        { type: "separator" },
      ],
      (id) => selected.push(id),
    );

    expect(template.map((entry) => entry.label ?? entry.type)).toEqual([
      "重命名",
      "separator",
      "固定到顶部",
      "在终端中继续",
    ]);
    expect(template[0].accelerator).toBe("R");
    expect((template[0].icon as unknown as { template: boolean }).template).toBe(true);
    expect(template[2]).toMatchObject({ type: "checkbox", checked: true });
    expect(template[3].submenu as MenuItemConstructorOptions[]).toHaveLength(1);

    const fakeWin = { isDestroyed: () => false } as BrowserWindow;
    electronState.popupHandler = (items, options) => {
      Reflect.apply(items[0].click!, undefined, []);
      options.callback?.();
    };
    await expect(
      popupNativeActionMenu(fakeWin, {
        x: 120.4,
        y: 88.7,
        items: [{ id: "copy-link", label: "复制链接地址" }],
      }),
    ).resolves.toBe("copy-link");

    electronState.popupHandler = (_items, options) => {
      options.callback?.();
    };
    await expect(
      popupNativeActionMenu(fakeWin, {
        items: [{ id: "copy-link", label: "复制链接地址" }],
      }),
    ).resolves.toBeNull();
  });

  it("restricts agentkib:shell:set-liquid-glass mutations to the main window mainFrame", () => {
    const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
    const setLiquidGlassEnabled = vi.fn((enabled: boolean) => ({
      supported: true,
      enabled,
      active: enabled,
    }));
    const mainFrame = {};
    const mainSender = { mainFrame };
    const mainWin = {
      isDestroyed: () => false,
      webContents: mainSender,
    } as unknown as BrowserWindow;
    registerNativeShellIpc(
      (channel, listener) => handlers.set(channel, listener),
      () => ({
        resizePopover: vi.fn(),
        activePopoverMaterial: () => "glass",
        liquidGlassSettings: () => ({ supported: true, enabled: true, active: true }),
        setLiquidGlassEnabled,
      }),
      () => mainWin,
    );

    const setHandler = handlers.get("agentkib:shell:set-liquid-glass")!;
    expect(() =>
      setHandler(
        { sender: { mainFrame: {} }, senderFrame: {} } as unknown as IpcMainInvokeEvent,
        false,
      ),
    ).toThrow(/main window/);

    expect(
      setHandler(
        { sender: mainSender, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent,
        false,
      ),
    ).toEqual({ supported: true, enabled: false, active: false });
    expect(setLiquidGlassEnabled).toHaveBeenCalledExactlyOnceWith(false);

    // Rejects mutation when nativeShell has not been created yet rather than reporting false success.
    const unreadyHandlers = new Map<
      string,
      (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown
    >();
    registerNativeShellIpc(
      (channel, listener) => unreadyHandlers.set(channel, listener),
      () => undefined,
      () => mainWin,
    );
    expect(() =>
      unreadyHandlers.get("agentkib:shell:set-liquid-glass")!(
        { sender: mainSender, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent,
        false,
      ),
    ).toThrow(/not ready/);
  });

  it("keeps renderer staging bounds and main-process native template bounds identical", () => {
    expect(MAX_MENU_ITEMS).toBe(NATIVE_MENU_MAX_ITEMS);
    expect(MAX_MENU_DEPTH).toBe(NATIVE_MENU_MAX_DEPTH);
    expect(MAX_LABEL_LENGTH).toBe(NATIVE_MENU_MAX_LABEL_LENGTH);
    expect(MAX_ID_LENGTH).toBe(NATIVE_MENU_MAX_ID_LENGTH);
    expect(MAX_ACCELERATOR_LENGTH).toBe(NATIVE_MENU_MAX_ACCELERATOR_LENGTH);
  });

  it("resolves SF Symbol template icons on simulated darwin while skipping them on linux and win32 (S8)", () => {
    const darwinIcon = resolveNativeMenuIcon({ symbol: "doc.on.doc" }, "darwin") as unknown as {
      tag: string;
      template: boolean;
    };
    expect(darwinIcon.tag).toBe("sf:doc.on.doc");
    expect(darwinIcon.template).toBe(true);

    expect(resolveNativeMenuIcon({ symbol: "doc.on.doc" }, "linux")).toBeUndefined();
    expect(resolveNativeMenuIcon({ symbol: "doc.on.doc" }, "win32")).toBeUndefined();
  });

  it.runIf(process.platform === "darwin")(
    "resolves SF Symbol template icons using default process.platform on macOS CI (S8)",
    () => {
      const symbolIcon = resolveNativeMenuIcon({ symbol: "folder" }) as unknown as {
        tag: string;
        template: boolean;
      };
      expect(symbolIcon.tag).toBe("sf:folder");
      expect(symbolIcon.template).toBe(true);
    },
  );
});
