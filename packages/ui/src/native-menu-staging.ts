import type { UiNativeActionMenuEntry } from "./config";
import {
  NATIVE_MENU_MAX_ACCELERATOR_LENGTH,
  NATIVE_MENU_MAX_DEPTH,
  NATIVE_MENU_MAX_ID_LENGTH,
  NATIVE_MENU_MAX_ITEMS,
  NATIVE_MENU_MAX_LABEL_LENGTH,
} from "./native-menu-bounds";

export {
  NATIVE_MENU_MAX_ACCELERATOR_LENGTH,
  NATIVE_MENU_MAX_DEPTH,
  NATIVE_MENU_MAX_ID_LENGTH,
  NATIVE_MENU_MAX_ITEMS,
  NATIVE_MENU_MAX_LABEL_LENGTH,
};

const MAX_CACHED_ICONS = 128;
const ICON_RASTER_TIMEOUT_MS = 45;
const iconDataUrlCache = new Map<string, Promise<string | undefined>>();

function canRasterizeSvgInBrowser(): boolean {
  if (typeof document === "undefined" || typeof HTMLCanvasElement === "undefined") return false;
  if (typeof XMLSerializer === "undefined" || typeof Image === "undefined") return false;
  const ua = globalThis.navigator?.userAgent ?? "";
  if (/jsdom/i.test(ua)) return false;
  return true;
}

export function svgToTemplateDataUrl(svg: SVGSVGElement): Promise<string | undefined> {
  if (!canRasterizeSvgInBrowser()) return Promise.resolve(undefined);
  const signature = `${svg.getAttribute("viewBox") ?? "0 0 24 24"}|${svg.innerHTML}`;
  const cached = iconDataUrlCache.get(signature);
  if (cached) return cached;

  const task = new Promise<string | undefined>((resolve) => {
    try {
      const clone = svg.cloneNode(true) as SVGSVGElement;
      clone.removeAttribute("class");
      clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
      clone.setAttribute("width", "28");
      clone.setAttribute("height", "28");
      clone.style.color = "#000000";
      const serialized = new XMLSerializer()
        .serializeToString(clone)
        .replace(/currentColor/g, "#000000");
      const url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(serialized)}`;
      const img = new Image();
      let done = false;
      const finish = (result: string | undefined) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => finish(undefined), ICON_RASTER_TIMEOUT_MS);
      img.onload = () => {
        try {
          const canvas = document.createElement("canvas");
          canvas.width = 32;
          canvas.height = 32;
          const ctx = canvas.getContext("2d");
          if (!ctx) {
            finish(undefined);
            return;
          }
          ctx.clearRect(0, 0, 32, 32);
          ctx.drawImage(img, 2, 2, 28, 28);
          finish(canvas.toDataURL("image/png"));
        } catch {
          finish(undefined);
        }
      };
      img.onerror = () => finish(undefined);
      img.src = url;
    } catch {
      resolve(undefined);
    }
  });

  if (iconDataUrlCache.size >= MAX_CACHED_ICONS) {
    const oldest = iconDataUrlCache.keys().next().value;
    if (oldest !== undefined) iconDataUrlCache.delete(oldest);
  }
  iconDataUrlCache.set(signature, task);
  return task;
}

function extractItemText(node: HTMLElement): { label: string; unfaithful: boolean } {
  const explicit = node.getAttribute("aria-label") ?? node.getAttribute("title");
  if (explicit !== null && explicit.trim().length > 0) {
    if (/[\r\n\t\0]/.test(explicit) || explicit !== explicit.trim()) {
      return { label: explicit.trim(), unfaithful: true };
    }
    return { label: explicit, unfaithful: false };
  }
  const clone = node.cloneNode(true) as HTMLElement;
  for (const ignored of clone.querySelectorAll(
    'svg, [aria-hidden="true"], [data-slot="dropdown-menu-shortcut"], [data-native-menu-ignore]',
  )) {
    ignored.remove();
  }
  const raw = clone.textContent ?? "";
  if (/[\t\0]/.test(raw)) {
    return { label: raw.replace(/\s+/g, " ").trim(), unfaithful: true };
  }
  return {
    label: raw.replace(/\s*[\r\n]+\s*/g, " ").trim(),
    unfaithful: false,
  };
}

function extractLeadingSvg(node: HTMLElement): SVGSVGElement | undefined {
  for (const svg of node.querySelectorAll("svg")) {
    if (svg.closest('[data-slot="dropdown-menu-shortcut"], [data-native-menu-ignore]')) continue;
    return svg;
  }
  return undefined;
}

function trimSeparators(items: UiNativeActionMenuEntry[]): UiNativeActionMenuEntry[] {
  const result: UiNativeActionMenuEntry[] = [];
  for (const item of items) {
    if (item.type === "separator") {
      if (result.length === 0 || result.at(-1)?.type === "separator") continue;
    }
    result.push(item);
  }
  while (result.at(-1)?.type === "separator") {
    result.pop();
  }
  return result;
}

export async function collectStagedNativeMenuItems(container: HTMLElement): Promise<{
  items: UiNativeActionMenuEntry[];
  hasBusy: boolean;
  exceedsBounds: boolean;
}> {
  let hasBusy = false;
  let exceedsBounds = false;

  async function walkChildren(parent: Element, depth: number): Promise<UiNativeActionMenuEntry[]> {
    if (depth > NATIVE_MENU_MAX_DEPTH) {
      exceedsBounds = true;
      return [];
    }
    const collected: UiNativeActionMenuEntry[] = [];
    for (const child of Array.from(parent.children)) {
      if (!(child instanceof HTMLElement)) continue;
      const role = child.dataset.nativeMenu;
      if (!role) {
        collected.push(...(await walkChildren(child, depth)));
        continue;
      }
      if (role === "separator") {
        collected.push({ type: "separator" });
        continue;
      }
      if (role === "label") {
        const { label, unfaithful } = extractItemText(child);
        if (label) {
          if (unfaithful || label.length > NATIVE_MENU_MAX_LABEL_LENGTH) exceedsBounds = true;
          collected.push({ type: "normal", label, enabled: false });
        }
        continue;
      }
      if (role === "submenu") {
        const triggerNode = child.querySelector<HTMLElement>('[data-native-menu="sub-trigger"]');
        const contentNode = child.querySelector<HTMLElement>('[data-native-menu="sub-content"]');
        if (!triggerNode || !contentNode) continue;
        const { label, unfaithful } = extractItemText(triggerNode);
        if (!label) continue;
        if (unfaithful || label.length > NATIVE_MENU_MAX_LABEL_LENGTH) exceedsBounds = true;
        const svg = extractLeadingSvg(triggerNode);
        const iconDataUrl = svg ? await svgToTemplateDataUrl(svg) : undefined;
        const submenu = trimSeparators(await walkChildren(contentNode, depth + 1));
        if (submenu.length > NATIVE_MENU_MAX_ITEMS) exceedsBounds = true;
        collected.push({
          type: "submenu",
          label,
          enabled: triggerNode.dataset.disabled !== "true" && submenu.length > 0,
          ...(iconDataUrl ? { iconDataUrl } : {}),
          submenu,
        });
        continue;
      }
      if (role === "item" || role === "checkbox") {
        const { label, unfaithful } = extractItemText(child);
        if (!label) continue;
        if (unfaithful || label.length > NATIVE_MENU_MAX_LABEL_LENGTH) exceedsBounds = true;
        const busy = child.dataset.busy === "true";
        const capabilityError = child.dataset.capabilityError === "true";
        if (busy) hasBusy = true;
        const disabled = child.dataset.disabled === "true" || busy || capabilityError;
        const id = child.dataset.itemId;
        if (id && id.length > NATIVE_MENU_MAX_ID_LENGTH) exceedsBounds = true;
        const shortcutAttr = child.dataset.shortcut?.trim();
        const shortcutSlot = child
          .querySelector('[data-slot="dropdown-menu-shortcut"]')
          ?.textContent?.trim();
        const accelerator = shortcutAttr
          ? shortcutAttr.length === 1
            ? shortcutAttr.toUpperCase()
            : shortcutAttr
          : shortcutSlot || undefined;
        if (accelerator && accelerator.length > NATIVE_MENU_MAX_ACCELERATOR_LENGTH) {
          exceedsBounds = true;
        }
        const svg = extractLeadingSvg(child);
        const iconDataUrl = svg ? await svgToTemplateDataUrl(svg) : undefined;
        collected.push({
          type: role === "checkbox" ? "checkbox" : "normal",
          ...(id ? { id } : {}),
          label,
          enabled: !disabled,
          ...(role === "checkbox" ? { checked: child.dataset.checked === "true" } : {}),
          ...(accelerator ? { accelerator } : {}),
          ...(iconDataUrl ? { iconDataUrl } : {}),
        });
      }
    }
    return collected;
  }

  const rawItems = await walkChildren(container, 0);
  const items = trimSeparators(rawItems);
  if (items.length > NATIVE_MENU_MAX_ITEMS) {
    exceedsBounds = true;
  }
  return { items, hasBusy, exceedsBounds };
}
