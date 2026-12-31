import {
  setUiDefaultNativeActionMenuSource,
  type UiNativeActionMenuRequest,
  type UiNativeActionMenuSource,
} from "@agentkib/ui/config";
import { getLiquidGlassSnapshot, optionalDesktopApi, subscribeLiquidGlass } from "./liquid-glass";

export async function popupDesktopActionMenu(
  request: UiNativeActionMenuRequest,
): Promise<string | null> {
  const popup = optionalDesktopApi()?.shell?.popupActionMenu;
  if (!popup) return null;
  return popup(request);
}

export const desktopNativeActionMenuSource: UiNativeActionMenuSource = {
  subscribe: subscribeLiquidGlass,
  isActive: () =>
    Boolean(optionalDesktopApi()?.shell?.popupActionMenu) && getLiquidGlassSnapshot().active,
  popup: popupDesktopActionMenu,
};

export function registerDesktopNativeActionMenus(): void {
  setUiDefaultNativeActionMenuSource(desktopNativeActionMenuSource);
}
