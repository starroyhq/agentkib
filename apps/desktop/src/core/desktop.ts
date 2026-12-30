import type { DesktopApi } from "../../electron/api";

export function maybeDesktopApi(): DesktopApi | undefined {
  return globalThis.window?.agentkibDesktop;
}

export function desktopApi(): DesktopApi {
  const desktop = maybeDesktopApi();
  if (!desktop) {
    throw new Error("Electron preload bridge is unavailable");
  }
  return desktop;
}
