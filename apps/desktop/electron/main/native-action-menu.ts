import {
  BrowserWindow,
  Menu,
  nativeImage,
  type IpcMainInvokeEvent,
  type MenuItemConstructorOptions,
  type NativeImage,
} from "electron";
import type {
  LiquidGlassSettings,
  NativeActionMenuItem,
  NativeActionMenuRequest,
  PopoverMaterial,
} from "../api";

const MAX_MENU_ITEMS = 64;
const MAX_MENU_DEPTH = 3;
const MAX_LABEL_LENGTH = 240;
const MAX_ID_LENGTH = 160;
const MAX_ACCELERATOR_LENGTH = 64;
const MAX_SYMBOL_LENGTH = 80;
const MAX_ICON_DATA_URL_LENGTH = 24_576;
const PNG_DATA_URL_PREFIX = "data:image/png;base64,";
const MAX_ICON_CACHE_ENTRIES = 128;

const iconCache = new Map<string, NativeImage>();

function rememberIcon(key: string, image: NativeImage): NativeImage {
  if (iconCache.size >= MAX_ICON_CACHE_ENTRIES) {
    const oldest = iconCache.keys().next().value;
    if (oldest !== undefined) iconCache.delete(oldest);
  }
  iconCache.set(key, image);
  return image;
}

export function resolveNativeMenuIcon(item: {
  iconDataUrl?: unknown;
  symbol?: unknown;
}): NativeImage | undefined {
  if (
    typeof item.iconDataUrl === "string" &&
    item.iconDataUrl.startsWith(PNG_DATA_URL_PREFIX) &&
    item.iconDataUrl.length <= MAX_ICON_DATA_URL_LENGTH
  ) {
    const cached = iconCache.get(item.iconDataUrl);
    if (cached) return cached;
    try {
      const image = nativeImage.createEmpty();
      image.addRepresentation({
        scaleFactor: 2,
        width: 32,
        height: 32,
        dataURL: item.iconDataUrl,
      });
      if (!image.isEmpty()) {
        image.setTemplateImage(true);
        return rememberIcon(item.iconDataUrl, image);
      }
    } catch {
      // Ignore malformed raster payloads and try named symbol if present.
    }
  }

  if (
    process.platform === "darwin" &&
    typeof item.symbol === "string" &&
    item.symbol.length > 0 &&
    item.symbol.length <= MAX_SYMBOL_LENGTH &&
    /^[a-z0-9.]+$/i.test(item.symbol)
  ) {
    const cacheKey = `sf:${item.symbol}`;
    const cached = iconCache.get(cacheKey);
    if (cached) return cached;
    try {
      const image =
        typeof nativeImage.createMenuSymbol === "function"
          ? nativeImage.createMenuSymbol(item.symbol)
          : nativeImage.createFromNamedImage(item.symbol);
      if (image && !image.isEmpty()) {
        image.setTemplateImage(true);
        return rememberIcon(cacheKey, image);
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function buildActionMenuTemplate(
  rawItems: unknown,
  onSelect: (id: string) => void,
  depth = 0,
): MenuItemConstructorOptions[] {
  if (!Array.isArray(rawItems) || depth > MAX_MENU_DEPTH) return [];
  const template: MenuItemConstructorOptions[] = [];
  for (const raw of rawItems.slice(0, MAX_MENU_ITEMS)) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as NativeActionMenuItem;
    if (entry.type === "separator") {
      if (template.length > 0 && template.at(-1)?.type !== "separator") {
        template.push({ type: "separator" });
      }
      continue;
    }
    if (typeof entry.label !== "string" || !entry.label.trim()) continue;
    const label = entry.label.slice(0, MAX_LABEL_LENGTH);
    const enabled = entry.enabled !== false;
    const icon = resolveNativeMenuIcon(entry);
    const accelerator =
      typeof entry.accelerator === "string" &&
      entry.accelerator.trim().length > 0 &&
      entry.accelerator.length <= MAX_ACCELERATOR_LENGTH
        ? entry.accelerator.trim()
        : undefined;

    if (entry.type === "submenu" || Array.isArray(entry.submenu)) {
      const submenu = buildActionMenuTemplate(entry.submenu, onSelect, depth + 1);
      template.push({
        type: "submenu",
        label,
        enabled: enabled && submenu.length > 0,
        ...(icon ? { icon } : {}),
        submenu,
      });
      continue;
    }

    const id =
      typeof entry.id === "string" && entry.id.length > 0
        ? entry.id.slice(0, MAX_ID_LENGTH)
        : undefined;

    template.push({
      type: entry.type === "checkbox" ? "checkbox" : "normal",
      label,
      enabled,
      ...(entry.type === "checkbox" ? { checked: Boolean(entry.checked) } : {}),
      ...(accelerator ? { accelerator } : {}),
      ...(icon ? { icon } : {}),
      ...(id
        ? {
            click: () => {
              onSelect(id);
            },
          }
        : {}),
    });
  }
  while (template.at(-1)?.type === "separator") {
    template.pop();
  }
  return template;
}

export function popupNativeActionMenu(
  window: BrowserWindow,
  rawRequest: unknown,
): Promise<string | null> {
  if (window.isDestroyed() || !rawRequest || typeof rawRequest !== "object") {
    return Promise.resolve(null);
  }
  const request = rawRequest as NativeActionMenuRequest;
  let selectedId: string | null = null;
  const template = buildActionMenuTemplate(request.items, (id) => {
    selectedId = id;
  });
  if (template.length === 0) return Promise.resolve(null);

  const menu = Menu.buildFromTemplate(template);
  const x =
    typeof request.x === "number" && Number.isFinite(request.x) ? Math.round(request.x) : undefined;
  const y =
    typeof request.y === "number" && Number.isFinite(request.y) ? Math.round(request.y) : undefined;
  const positioningItem =
    typeof request.positioningItem === "number" &&
    Number.isInteger(request.positioningItem) &&
    request.positioningItem >= 0
      ? request.positioningItem
      : undefined;

  return new Promise<string | null>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      // Defer one tick so MenuItem click handlers run before close resolution on all platforms.
      setImmediate(() => resolve(selectedId));
    };
    try {
      menu.popup({
        window,
        ...(x !== undefined && y !== undefined ? { x, y } : {}),
        ...(positioningItem !== undefined ? { positioningItem } : {}),
        callback: finish,
      });
    } catch {
      resolve(null);
    }
  });
}

export interface NativeShellIpcTarget {
  resizePopover(sender: Electron.WebContents, height: number): void;
  activePopoverMaterial(): PopoverMaterial;
  liquidGlassSettings(): LiquidGlassSettings;
  setLiquidGlassEnabled(enabled: boolean): LiquidGlassSettings;
}

export function registerNativeShellIpc(
  handle: (
    channel: string,
    listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown,
  ) => void,
  getNativeShell: () => NativeShellIpcTarget | undefined,
  getMainWindow: () => BrowserWindow | undefined,
): void {
  handle("agentkib:shell:popover-height", (event, height: unknown) => {
    if (typeof height !== "number") throw new TypeError("height must be a number");
    getNativeShell()?.resizePopover(event.sender, height);
  });
  handle(
    "agentkib:shell:popover-material",
    () => getNativeShell()?.activePopoverMaterial() ?? "solid",
  );
  handle(
    "agentkib:shell:liquid-glass",
    (): LiquidGlassSettings =>
      getNativeShell()?.liquidGlassSettings() ?? {
        supported: false,
        enabled: false,
        active: false,
      },
  );
  handle("agentkib:shell:set-liquid-glass", (event, enabled: unknown): LiquidGlassSettings => {
    if (typeof enabled !== "boolean") throw new TypeError("enabled must be a boolean");
    const main = getMainWindow();
    if (
      !main ||
      event.sender !== main.webContents ||
      event.senderFrame !== event.sender.mainFrame
    ) {
      throw new Error("Liquid Glass preference can only be changed from the main window");
    }
    return (
      getNativeShell()?.setLiquidGlassEnabled(enabled) ?? {
        supported: false,
        enabled: false,
        active: false,
      }
    );
  });
  handle("agentkib:shell:popup-action-menu", (event, request: unknown) => {
    if (event.senderFrame !== event.sender.mainFrame) return null;
    const owner = BrowserWindow.fromWebContents(event.sender) ?? getMainWindow();
    if (!owner || owner.isDestroyed()) return null;
    return popupNativeActionMenu(owner, request);
  });
}
