import {
  setUiDefaultNativeActionMenuSource,
  type UiNativeActionMenuRequest,
  type UiNativeActionMenuSource,
} from "@agentkib/ui/config";
import type { DesktopApi } from "../../electron/api";
import { getLiquidGlassSnapshot, subscribeLiquidGlass } from "./liquid-glass";

function currentDesktopApi(): DesktopApi | undefined {
  if (typeof window === "undefined") return undefined;
  return window.agentkibDesktop;
}

export async function popupDesktopActionMenu(
  request: UiNativeActionMenuRequest,
): Promise<string | null> {
  const popup = currentDesktopApi()?.shell?.popupActionMenu;
  if (!popup) return null;
  return popup(request);
}

export const desktopNativeActionMenuSource: UiNativeActionMenuSource = {
  subscribe: subscribeLiquidGlass,
  isActive: () =>
    Boolean(currentDesktopApi()?.shell?.popupActionMenu) && getLiquidGlassSnapshot().active,
  popup: popupDesktopActionMenu,
};

export function registerDesktopNativeActionMenus(): void {
  setUiDefaultNativeActionMenuSource(desktopNativeActionMenuSource);
}
